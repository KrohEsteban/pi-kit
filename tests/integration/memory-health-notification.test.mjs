import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
        "SELECT dedupe_key, level FROM notifications WHERE source = ? ORDER BY created_at ASC, rowid ASC",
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

function validMemory(topicCount) {
  const topics = Array.from({ length: topicCount }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  return `# Long-term memory\n\nCore.\n\n## Preferences\n\n- preference\n\n## Topics\n\n${topics.join("\n")}\n`;
}

test("engine auto-compacts valid over-cap MEMORY.md at startup without warning", { timeout: 60_000 }, async (t) => {
  const { context, paths, notifications, memoryFile } = setup(t);
  writeFileSync(memoryFile, validMemory(120));

  await startEngine(context);
  await waitFor(() => readFileSync(memoryFile, "utf8").length <= 3800, "startup compaction");
  const compacted = readFileSync(memoryFile, "utf8");
  assert.match(compacted, /- History: \[archive-index-\d{4}-\d{2}-\d{2}\]\(wiki\/archive-index-\d{4}-\d{2}-\d{2}\.md\)/);
  const archiveMatches = await waitFor(() => {
    const entry = readdirSync(join(paths.home, "memory", "wiki")).find((name) => name.startsWith("archive-index-"));
    return entry ? join(paths.home, "memory", "wiki", entry) : null;
  }, "archive file");
  assert.equal(statSync(archiveMatches).mode & 0o777, 0o600);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  assert.equal((await notifications()).length, 0, "successful compaction publishes no warning");
});

test("engine dedupes cause-class drift across restarts and publishes resolution on recovery", { timeout: 60_000 }, async (t) => {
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
  assert.match(startup[0].body, /Compaction skipped for memory\/MEMORY\.md/);
  await stopEngine(firstChild);

  writeFileSync(memoryFile, "m".repeat(4_100));
  const secondChild = await restartEngine(context);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
  assert.equal((await notifications()).length, 1, "size drift across restart does not re-notify");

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
  const resolved = await waitFor(async () => {
    const records = await notifications();
    return records.length === 2 ? records : null;
  }, "memory-health resolution notification");
  const resolution = resolved.find((record) => record.source === "memory" && record.title === "Memory context healthy");
  assert.ok(resolution, "recovery publishes a resolution notification");
  assert.equal(resolution.level, "info");
  assert.equal(resolution.ref, "/operations");
  assert.match(resolution.body, /Resolution:/);

  const rows = memoryRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].level, "warning");
  assert.equal(rows[1].level, "info");
  assert.match(rows[0].dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  assert.match(rows[1].dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  assert.notEqual(rows[0].dedupe_key, rows[1].dedupe_key);
  const state = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(state.version, 2);
  assert.equal(state.state, "healthy");
  await stopEngine(secondChild);
});

test("engine fails safe and rewrites missing or corrupt persisted memory-health state", { timeout: 60_000 }, async (t) => {
  const { context, paths, notifications, memoryFile, memoryRows } = setup(t);
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstChild = await startEngine(context);
  await waitFor(async () => (await notifications()).length === 1, "initial unhealthy notification");
  assert.ok(existsSync(paths.memoryHealthStateFile), "state file is written after a check");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const initialState = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(initialState.version, 2);
  assert.match(initialState.state, /^unhealthy:/);
  await stopEngine(firstChild);

  writeFileSync(paths.memoryHealthStateFile, "{corrupt", { mode: 0o600 });
  const secondChild = await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 2, "corrupt state fail-safe notification");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const rewritten = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(rewritten.version, 2);
  assert.match(rewritten.state, /^unhealthy:/);
  assert.notEqual(rewritten.epoch, initialState.epoch);
  await stopEngine(secondChild);

  rmSync(paths.memoryHealthStateFile);
  await restartEngine(context);
  await waitFor(async () => (await notifications()).length === 3, "missing state fail-safe notification");
  assert.equal(statSync(paths.memoryHealthStateFile).mode & 0o777, 0o600);
  const recreated = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(recreated.version, 2);
  assert.match(recreated.state, /^unhealthy:/);

  const rows = memoryRows();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.dedupe_key)).size, 3);
  for (const row of rows) {
    assert.match(row.dedupe_key, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-\d+$/);
  }
});
