import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 20_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.directory}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
      FAKE_PI_HISTORY: context.history,
      FAKE_PI_ARGS: context.argsLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => (await fetch(`${context.baseUrl}/healthz`)).ok, "engine health");
  return child;
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-memory-health-engine-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    argsLog: join(directory, "args.jsonl"),
    port: 22_000 + Math.floor(Math.random() * 2_000),
    token: "f".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  const store = new MemoryStore();
  store.ensureSeed(paths);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const notifications = async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).notifications;
  };
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const memoryRows = () => {
    const database = new DatabaseSync(paths.databaseFile, { readOnly: true });
    try {
      return database.prepare(
        "SELECT dedupe_key FROM notifications WHERE source = ? ORDER BY created_at ASC, rowid ASC",
      ).all("memory");
    } finally {
      database.close();
    }
  };
  return { context, paths, headers, notifications, memoryFile, memoryRows };
}

async function restartEngine(context) {
  context.port += 1;
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  return startEngine(context);
}

test("engine detects unhealthy memory at startup, dedupes restarts (case C), and notifies after recovery", { timeout: 60_000 }, async (t) => {
  const { context, paths, headers, notifications, memoryFile, memoryRows } = setup(t);
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstChild = await startEngine(context);
  const startup = await waitFor(async () => {
    const records = await notifications();
    return records.length === 1 ? records : null;
  }, "startup memory-health notification");
  assert.equal(startup[0].level, "warning");
  assert.equal(startup[0].source, "memory");
  assert.equal(startup[0].ref, "/operations");
  assert.match(startup[0].title, /Memory context unhealthy/);
  assert.match(startup[0].body, /Section memory: truncated 3800\/4000 chars \(budget 3800\)/);

  await stopEngine(firstChild);
  const secondChild = await restartEngine(context);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  assert.equal((await notifications()).length, 1, "restart while unhealthy does not duplicate");

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 5_200));
  const created = await (await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: "{}",
  })).json();
  const chatId = created.session.id;
  const promptAndWait = async (text, expectedAssistantMessages) => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${chatId}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 202);
    return waitFor(async () => {
      const body = await (await fetch(`${context.baseUrl}/v1/sessions/${chatId}`, { headers })).json();
      return body.messages.filter((message) => message.role === "assistant").length >= expectedAssistantMessages
        ? body
        : null;
    }, `assistant message ${expectedAssistantMessages}`);
  };

  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  await promptAndWait("healthy", 1);
  assert.equal((await notifications()).length, 1, "healthy refresh publishes no notification");

  writeFileSync(memoryFile, "m".repeat(4_000));
  await promptAndWait("unhealthy-again", 2);
  const recovered = await waitFor(async () => {
    const records = await notifications();
    return records.length === 2 ? records : null;
  }, "recurring memory-health notification");
  assert.ok(recovered.every((record) => record.source === "memory" && record.level === "warning" && record.ref === "/operations"));
  assert.match(recovered[0].body, /Section memory: truncated 3800\/4000 chars \(budget 3800\)/);

  const rows = memoryRows();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(row.dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  }
  assert.notEqual(rows[0].dedupe_key, rows[1].dedupe_key);
  await stopEngine(secondChild);
  assert.ok(existsSync(paths.memoryHealthStateFile));
});

test("engine notifies again after memory stays fixed across a restart (case A)", { timeout: 60_000 }, async (t) => {
  const { context, paths, notifications, memoryFile, memoryRows } = setup(t);
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstChild = await startEngine(context);
  await waitFor(async () => (await notifications()).length === 1, "initial unhealthy notification");
  await stopEngine(firstChild);

  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  const secondChild = await restartEngine(context);
  await waitFor(() => {
    const state = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
    return state.state === "healthy" ? state : null;
  }, "healthy state persisted after restart");
  assert.equal((await notifications()).length, 1, "healthy memory publishes no notification");
  await stopEngine(secondChild);

  writeFileSync(memoryFile, "m".repeat(4_000));
  await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 2, "unhealthy recurrence after restart");

  const rows = memoryRows();
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].dedupe_key, rows[1].dedupe_key);
});

test("engine notifies changed signatures and returning signatures across restarts (case B)", { timeout: 60_000 }, async (t) => {
  const { context, notifications, memoryFile, memoryRows } = setup(t);
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstChild = await startEngine(context);
  await waitFor(async () => (await notifications()).length === 1, "first signature notification");
  await stopEngine(firstChild);

  writeFileSync(memoryFile, "m".repeat(4_100));
  const secondChild = await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 2, "changed signature notification");
  await stopEngine(secondChild);

  writeFileSync(memoryFile, "m".repeat(4_000));
  await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 3, "returning signature notification");

  const rows = memoryRows();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.dedupe_key)).size, 3);
  assert.equal(rows[0].dedupe_key.split(":r")[0], rows[2].dedupe_key.split(":r")[0]);
  assert.notEqual(rows[0].dedupe_key, rows[2].dedupe_key);
  for (const row of rows) {
    assert.match(row.dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  }
});

test("engine fails safe and rewrites missing or corrupt persisted memory-health state (case D)", { timeout: 60_000 }, async (t) => {
  const { context, paths, notifications, memoryFile, memoryRows } = setup(t);
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstChild = await startEngine(context);
  await waitFor(async () => (await notifications()).length === 1, "initial unhealthy notification");
  assert.ok(existsSync(paths.memoryHealthStateFile), "state file is written after a check");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const initialState = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(initialState.version, 1);
  assert.match(initialState.state, /^unhealthy:/);
  await stopEngine(firstChild);

  writeFileSync(paths.memoryHealthStateFile, "{corrupt", { mode: 0o600 });
  const secondChild = await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 2, "corrupt state fail-safe notification");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const rewritten = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(rewritten.version, 1);
  assert.match(rewritten.state, /^unhealthy:/);
  assert.notEqual(rewritten.epoch, initialState.epoch);
  await stopEngine(secondChild);

  rmSync(paths.memoryHealthStateFile);
  await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 3, "missing state fail-safe notification");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const recreated = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(recreated.version, 1);
  assert.match(recreated.state, /^unhealthy:/);

  const rows = memoryRows();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.dedupe_key)).size, 3);
  for (const row of rows) {
    assert.match(row.dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  }
});
