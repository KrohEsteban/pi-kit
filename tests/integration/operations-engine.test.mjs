import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryService } from "../../dist/application/memory-service.js";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function createContext(t, env = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-operations-engine-"));
  const home = join(directory, "home");
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  writeExecutable(join(directory, "docker"), [
    "#!/bin/sh",
    "case \"$1\" in",
    "  --version) echo 'Docker 29'; ;;",
    "  info) echo '29'; ;;",
    "  compose) echo 'Docker Compose v5'; ;;",
    "  *) exit 0; ;;",
    "esac",
    "",
  ].join("\n"));
  writeExecutable(join(directory, "git"), "#!/bin/sh\necho 'git version 2.47'\n");
  writeExecutable(join(directory, "gh"), "#!/bin/sh\necho 'gh version 2.97'\n");
  const context = {
    directory,
    home,
    env,
    port: 21_000 + Math.floor(Math.random() * 2_000),
    token: "e".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });
  return context;
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...context.env,
      PATH: `${context.directory}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => (await fetch(`${context.baseUrl}/healthz`)).ok, "engine health");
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

function parseSseEvents(text) {
  return text.split("\n\n").flatMap((block) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (data.length === 0) return [];
    try {
      return [JSON.parse(data)];
    } catch {
      return [];
    }
  });
}

async function openEvents(context, headers) {
  const response = await fetch(`${context.baseUrl}/v1/events`, { headers });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = { text: "" };
  const reading = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        state.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // The reader is cancelled at the end of the test.
    }
  })();
  return {
    state,
    findOperation(id, status) {
      return parseSseEvents(state.text).find((event) => (
        event?.type === "operation"
        && event.operation?.id === id
        && (status === undefined || event.operation.status === status)
      )) ?? null;
    },
    async close() {
      await reader.cancel();
      await reading;
    },
  };
}

function seedMemory(context, appendHistory = true) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8_000 });
  memory.seed();
  if (appendHistory) {
    memory.appendHistory("chat-1", "user", "first");
    memory.appendHistory("chat-1", "assistant", "second");
  }
  return { paths, store, memory };
}

test("operations engine routes require auth and expose memory status, cached doctor, and operation lookups", { timeout: 45_000 }, async (t) => {
  const context = createContext(t);
  const { paths, store, memory } = seedMemory(context);
  memory.propose("stage-note.md", "staged body\n");
  store.writeDreamCursor(paths, 1);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };

  for (const [path, method] of [
    ["/v1/memory/status", "GET"],
    ["/v1/memory/dream", "POST"],
    ["/v1/doctor", "GET"],
    ["/v1/backup", "POST"],
    ["/v1/operations", "GET"],
    ["/v1/operations/missing", "GET"],
  ]) {
    for (const authHeaders of [{}, { authorization: `Bearer ${"b".repeat(64)}` }]) {
      const response = await fetch(`${context.baseUrl}${path}`, { method, headers: authHeaders });
      assert.equal(response.status, 401, `${method} ${path} must require the engine token`);
    }
  }

  const statusResponse = await fetch(`${context.baseUrl}/v1/memory/status`, { headers });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.home, context.home);
  assert.equal(status.profileFiles.length, 5);
  assert.ok(status.profileFiles.every((file) => typeof file.path === "string" && typeof file.exists === "boolean"));
  assert.ok(status.wikiFiles.includes("memory/wiki/index.md"));
  assert.equal(status.historyLines, 2);
  assert.deepEqual(status.stagingFiles, ["memory/staging/stage-note.md"]);
  assert.equal(status.dreamCursor, 1);
  assert.equal(status.pendingCount, 2);
  assert.equal(status.context.path, "memory/context.md");
  assert.equal(status.context.budget, 8000);
  assert.ok(status.context.chars <= status.context.budget);
  assert.equal(status.context.sections.length, 5);
  assert.equal(status.indexes.length, 2);
  assert.ok(status.indexes.every((index) => (
    typeof index.path === "string"
    && typeof index.rawChars === "number"
    && typeof index.maxChars === "number"
    && typeof index.withinCap === "boolean"
  )));
  assert.ok(status.context.sections.every((section) => (
    typeof section.key === "string"
    && typeof section.rawBytes === "number"
    && typeof section.rawChars === "number"
    && typeof section.budget === "number"
    && typeof section.includedChars === "number"
    && typeof section.truncated === "boolean"
    && typeof section.omitted === "boolean"
  )));

  const firstDoctor = await (await fetch(`${context.baseUrl}/v1/doctor`, { headers })).json();
  assert.equal(firstDoctor.cached, false);
  assert.equal(typeof firstDoctor.checkedAt, "string");
  assert.equal(typeof firstDoctor.ok, "boolean");
  assert.ok(Array.isArray(firstDoctor.checks));
  for (const check of firstDoctor.checks) {
    assert.equal(typeof check.name, "string");
    assert.equal(typeof check.required, "boolean");
    assert.equal(typeof check.ok, "boolean");
    assert.equal(typeof check.detail, "string");
  }
  const requiredChecks = firstDoctor.checks.filter((check) => check.required);
  assert.ok(requiredChecks.length >= 6);
  assert.equal(firstDoctor.ok, requiredChecks.every((check) => check.ok));
  const secondDoctor = await (await fetch(`${context.baseUrl}/v1/doctor`, { headers })).json();
  assert.equal(secondDoctor.cached, true);
  assert.equal(secondDoctor.checkedAt, firstDoctor.checkedAt);
  const refreshedDoctor = await (await fetch(`${context.baseUrl}/v1/doctor?refresh=1`, { headers })).json();
  assert.equal(refreshedDoctor.cached, false);
  assert.equal(refreshedDoctor.ok, refreshedDoctor.checks.filter((check) => check.required).every((check) => check.ok));

  const operations = await (await fetch(`${context.baseUrl}/v1/operations`, { headers })).json();
  assert.deepEqual(operations, { operations: [] });
  const missing = await fetch(`${context.baseUrl}/v1/operations/does-not-exist`, { headers });
  assert.equal(missing.status, 404);
  const missingBody = await missing.json();
  assert.equal(missingBody.code, "operation_not_found");
  assert.equal(typeof missingBody.request_id, "string");
});

test("engine Dream runs asynchronously with SSE, notifications, context refresh, and a no-op result", { timeout: 60_000 }, async (t) => {
  const history = join(tmpdir(), `pi-kit-dream-history-${process.pid}-${Date.now()}.json`);
  const argsLog = join(tmpdir(), `pi-kit-dream-args-${process.pid}-${Date.now()}.jsonl`);
  t.after(() => {
    rmSync(history, { force: true });
    rmSync(argsLog, { force: true });
  });
  const context = createContext(t, {
    FAKE_PI_HISTORY: history,
    FAKE_PI_ARGS_APPEND: argsLog,
    FAKE_ROLE_DELAY_MS: "1500",
  });
  context.env.FAKE_DREAM_WRITE_PATH = join(context.home, "memory", "MEMORY.md");
  context.env.FAKE_DREAM_WRITE_CONTENT = "# Long-term memory\n\ndream-marker\n";
  seedMemory(context, false);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const events = await openEvents(context, headers);
  t.after(() => events.close());

  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers: jsonHeaders,
    body: "{}",
  });
  assert.equal(createdResponse.status, 201);
  const chatId = (await createdResponse.json()).session.id;
  const snapshot = async () => (await fetch(`${context.baseUrl}/v1/sessions/${chatId}`, { headers })).json();
  const promptAndWait = async (text, expectedAssistants) => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${chatId}/prompt`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 202);
    return waitFor(async () => {
      const body = await snapshot();
      return body.messages.filter((message) => message.role === "assistant").length >= expectedAssistants ? body : null;
    }, `assistant message ${expectedAssistants}`);
  };
  const argsLines = () => {
    try {
      return readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const chatArgsLines = () => argsLines().filter((args) => !args.some((arg) => arg.endsWith("roles/dream.md")));

  await promptAndWait("before", 1);
  assert.equal(chatArgsLines().length, 1);
  const beforeStatus = await (await fetch(`${context.baseUrl}/v1/memory/status`, { headers })).json();
  assert.equal(beforeStatus.pendingCount, 2);
  assert.equal(beforeStatus.dreamCursor, 0);

  const startedAt = Date.now();
  const dreamResponse = await fetch(`${context.baseUrl}/v1/memory/dream`, { method: "POST", headers });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(dreamResponse.status, 202);
  const accepted = await dreamResponse.json();
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.operation.kind, "dream");
  assert.equal(accepted.operation.status, "running");
  assert.ok(elapsedMs < 1_000, `Dream trigger must return promptly, took ${elapsedMs}ms`);

  const concurrent = await fetch(`${context.baseUrl}/v1/memory/dream`, { method: "POST", headers });
  assert.equal(concurrent.status, 409);
  assert.equal((await concurrent.json()).code, "dream_running");

  await waitFor(
    () => events.findOperation(accepted.operation.id, "completed"),
    "SSE Dream completion",
  );
  const completedEvent = events.findOperation(accepted.operation.id, "completed");
  assert.deepEqual(completedEvent.operation.result, { ran: true, processed: 2, cursor: 2 });

  const completedNotifications = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    const body = await response.json();
    const found = body.notifications.find((notification) => (
      notification.source === "dream" && notification.title === "Dream completed"
    ));
    return found ? body : null;
  }, "Dream completion notification");
  const completedNotification = completedNotifications.notifications.find((notification) => (
    notification.source === "dream" && notification.title === "Dream completed"
  ));
  assert.equal(completedNotification.level, "info");
  assert.equal(completedNotification.ref, "/operations");
  assert.match(completedNotification.body, /Processed: 2/);
  assert.match(completedNotification.body, /Cursor: 2/);

  const afterStatus = await (await fetch(`${context.baseUrl}/v1/memory/status`, { headers })).json();
  assert.equal(afterStatus.dreamCursor, 2);
  assert.equal(afterStatus.pendingCount, 0);
  const contextFile = join(context.home, "memory", "context.md");
  assert.match(readFileSync(contextFile, "utf8"), /dream-marker/);

  const noopResponse = await fetch(`${context.baseUrl}/v1/memory/dream`, { method: "POST", headers });
  assert.equal(noopResponse.status, 202);
  const noopAccepted = await noopResponse.json();
  await waitFor(
    () => events.findOperation(noopAccepted.operation.id, "completed"),
    "SSE no-op Dream completion",
  );
  const noopEvent = events.findOperation(noopAccepted.operation.id, "completed");
  assert.deepEqual(noopEvent.operation.result, { ran: false, processed: 0, cursor: 2 });
  const noopNotifications = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    const body = await response.json();
    return body.notifications.some((notification) => (
      notification.source === "dream" && notification.title === "Dream did not run"
    )) ? body : null;
  }, "Dream no-op notification");
  assert.equal(noopNotifications.notifications.filter((notification) => notification.title === "Dream did not run").length, 1);

  await promptAndWait("after", 2);
  const chatSpawns = chatArgsLines();
  assert.equal(chatSpawns.length, 2, "Dream context refresh restarts the idle chat process");
  assert.ok(chatSpawns.at(-1).some((arg) => arg.endsWith("memory/context.md")));
  assert.match(readFileSync(contextFile, "utf8"), /dream-marker/);
});

test("engine Dream failures produce a failed operation and exactly one error notification", { timeout: 45_000 }, async (t) => {
  const context = createContext(t, {
    FAKE_ROLE_EXIT_CODE: "1",
    FAKE_ROLE_STDERR: "fake dream failure",
  });
  seedMemory(context, true);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const events = await openEvents(context, headers);
  t.after(() => events.close());

  const response = await fetch(`${context.baseUrl}/v1/memory/dream`, { method: "POST", headers });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  await waitFor(
    () => events.findOperation(accepted.operation.id, "failed"),
    "SSE Dream failure",
  );
  const failedEvent = events.findOperation(accepted.operation.id, "failed");
  assert.equal(failedEvent.operation.error.code, "dream_failed");
  assert.match(failedEvent.operation.error.message, /fake dream failure/);

  const operation = await (await fetch(`${context.baseUrl}/v1/operations/${accepted.operation.id}`, { headers })).json();
  assert.equal(operation.operation.status, "failed");
  assert.equal(operation.operation.error.code, "dream_failed");

  const page = await waitFor(async () => {
    const list = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
    return list.notifications.length > 0 ? list : null;
  }, "Dream failure notification");
  assert.equal(page.notifications.length, 1, "Dream failure must not publish duplicate notifications");
  const [notification] = page.notifications;
  assert.equal(notification.source, "dream");
  assert.equal(notification.level, "error");
  assert.equal(notification.title, "Dream run failed");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /fake dream failure/);
  assert.match(notification.body, /agent-runs\//);

  const status = await (await fetch(`${context.baseUrl}/v1/memory/status`, { headers })).json();
  assert.equal(status.dreamCursor, 0);
  assert.equal(status.pendingCount, 2);
});

test("engine backup validates destinations, runs asynchronously, and notifies with path and size", { timeout: 45_000 }, async (t) => {
  const realTar = ["/bin/tar", "/usr/bin/tar"].find((candidate) => existsSync(candidate));
  assert.ok(realTar, "tar must be available for backup integration tests");
  const context = createContext(t);
  writeExecutable(join(context.directory, "tar"), `#!/bin/sh\nsleep 1\nexec ${JSON.stringify(realTar)} "$@"\n`);
  seedMemory(context, true);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const events = await openEvents(context, headers);
  t.after(() => events.close());

  const destination = join(context.directory, "backups", "state.tar.gz");
  const response = await fetch(`${context.baseUrl}/v1/backup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ destination: `  ${destination}\t` }),
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.operation.kind, "backup");
  assert.equal(accepted.operation.status, "running");

  const concurrent = await fetch(`${context.baseUrl}/v1/backup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ destination: join(context.directory, "backups", "other.tar.gz") }),
  });
  assert.equal(concurrent.status, 409);
  assert.equal((await concurrent.json()).code, "backup_running");

  await waitFor(
    () => events.findOperation(accepted.operation.id, "completed"),
    "SSE backup completion",
  );
  const completed = events.findOperation(accepted.operation.id, "completed").operation;
  assert.equal(completed.result.path, destination);
  assert.ok(completed.result.bytes > 0);
  assert.ok(existsSync(destination));
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.equal(statSync(destination).size, completed.result.bytes);
  assert.deepEqual(readdirSync(join(context.directory, "backups")), ["state.tar.gz"]);

  const page = await waitFor(async () => {
    const list = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
    return list.notifications.some((notification) => notification.source === "backup") ? list : null;
  }, "backup notification");
  assert.equal(page.notifications.length, 1);
  const [notification] = page.notifications;
  assert.equal(notification.source, "backup");
  assert.equal(notification.level, "info");
  assert.equal(notification.title, "Backup completed");
  assert.equal(notification.ref, "/operations");
  assert.ok(notification.body.includes(`Path: ${destination}`));
  assert.match(notification.body, /credentials and runtime secrets/);

  const operations = await (await fetch(`${context.baseUrl}/v1/operations`, { headers })).json();
  assert.equal(operations.operations.length, 1);
  assert.equal(operations.operations[0].id, accepted.operation.id);
  const one = await (await fetch(`${context.baseUrl}/v1/operations/${accepted.operation.id}`, { headers })).json();
  assert.equal(one.operation.status, "completed");

  const invalidCases = [
    [JSON.stringify({ destination: join(context.home, "backup.tar.gz") }), "invalid_backup_path"],
    [JSON.stringify({ destination: "" }), "invalid_backup_path"],
    [JSON.stringify({ destination: "   " }), "invalid_backup_path"],
    [JSON.stringify({ destination: 42 }), "invalid_backup_path"],
    ["{", "invalid_json"],
  ];
  for (const [body, code] of invalidCases) {
    const invalid = await fetch(`${context.baseUrl}/v1/backup`, {
      method: "POST",
      headers: jsonHeaders,
      body,
    });
    assert.equal(invalid.status, 400, body);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.code, code, body);
  }
  const afterInvalid = await (await fetch(`${context.baseUrl}/v1/operations`, { headers })).json();
  assert.equal(afterInvalid.operations.length, 1, "rejected backup requests create no operations");
  assert.equal(existsSync(join(context.home, "backup.tar.gz")), false);
});

test("engine backup restores a consistent SQLite snapshot while chats are written during tar", { timeout: 45_000 }, async (t) => {
  const realTar = ["/bin/tar", "/usr/bin/tar"].find((candidate) => existsSync(candidate));
  assert.ok(realTar, "tar must be available for backup integration tests");
  const context = createContext(t);
  writeExecutable(join(context.directory, "tar"), `#!/bin/sh\nsleep 2\nexec ${JSON.stringify(realTar)} "$@"\n`);
  seedMemory(context, true);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const createChat = async (title) => {
    const response = await fetch(`${context.baseUrl}/v1/sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ title }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).session;
  };

  const beforeChats = [await createChat("Before one"), await createChat("Before two")];
  writeFileSync(join(context.home, "memory", "transient.tmp"), "temp\n");
  const destination = join(context.directory, "backups", "consistent.tar.gz");
  const response = await fetch(`${context.baseUrl}/v1/backup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ destination }),
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();

  const duringChat = await createChat("During backup");
  const liveSessions = await (await fetch(`${context.baseUrl}/v1/sessions`, { headers })).json();
  assert.ok(liveSessions.sessions.some((session) => session.id === duringChat.id));
  await waitFor(async () => {
    const body = await (await fetch(`${context.baseUrl}/v1/operations/${accepted.operation.id}`, { headers })).json();
    return body.operation.status === "completed" ? body.operation : null;
  }, "backup completion");
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(context.directory, "backups")), ["consistent.tar.gz"]);
  await stopEngine(context.children[0]);

  const restoreDirectory = join(context.directory, "restore");
  mkdirSync(restoreDirectory, { mode: 0o700 });
  execFileSync("tar", ["-xzf", destination, "-C", restoreDirectory], { stdio: "pipe" });
  const restoredHome = join(restoreDirectory, basename(context.home));
  const restoredState = join(restoredHome, "state");
  assert.deepEqual(readdirSync(restoredState), ["pi-kit.sqlite"]);
  const restoredDatabasePath = join(restoredState, "pi-kit.sqlite");
  assert.equal(statSync(restoredDatabasePath).mode & 0o777, 0o600);
  const tempFiles = readdirSync(restoredHome, { recursive: true })
    .map((entry) => String(entry))
    .filter((entry) => entry.endsWith(".tmp"));
  assert.deepEqual(tempFiles, []);

  const restoredDatabase = new DatabaseSync(restoredDatabasePath);
  let restoredRows;
  try {
    assert.equal(restoredDatabase.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    restoredRows = restoredDatabase.prepare("SELECT id, title FROM chats ORDER BY id").all()
      .map((row) => ({ ...row }));
  } finally {
    restoredDatabase.close();
  }
  const expectedRows = beforeChats
    .map((chat) => ({ id: chat.id, title: chat.title }))
    .sort((left, right) => left.id.localeCompare(right.id));
  assert.deepEqual(restoredRows, expectedRows);
  assert.equal(restoredRows.some((row) => row.id === duringChat.id), false);

  const restoredContext = { ...context, home: restoredHome };
  await startEngine(restoredContext);
  const restoredSessions = await (await fetch(`${context.baseUrl}/v1/sessions`, { headers })).json();
  assert.deepEqual(
    restoredSessions.sessions
      .map((session) => ({ id: session.id, title: session.title }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    expectedRows,
  );
  assert.equal(restoredSessions.sessions.some((session) => session.id === duringChat.id), false);
});

test("engine backup failures produce exactly one error notification", { timeout: 45_000 }, async (t) => {
  const context = createContext(t);
  writeExecutable(
    join(context.directory, "tar"),
    "#!/bin/sh\nprintf 'partial archive bytes' > \"$2\"\necho 'tar disk full TOKEN=secret-value' >&2\nexit 2\n",
  );
  seedMemory(context, true);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const events = await openEvents(context, headers);
  t.after(() => events.close());

  const destination = join(context.directory, "backups", "failed.tar.gz");
  const response = await fetch(`${context.baseUrl}/v1/backup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ destination }),
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  await waitFor(
    () => events.findOperation(accepted.operation.id, "failed"),
    "SSE backup failure",
  );
  const failed = events.findOperation(accepted.operation.id, "failed").operation;
  assert.equal(failed.error.code, "backup_failed");
  assert.equal(existsSync(destination), false);
  assert.deepEqual(readdirSync(join(context.directory, "backups")), []);

  const page = await waitFor(async () => {
    const list = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
    return list.notifications.length === 1 ? list : null;
  }, "backup failure notification");
  const [notification] = page.notifications;
  assert.equal(notification.source, "backup");
  assert.equal(notification.level, "error");
  assert.equal(notification.title, "Backup failed");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /tar disk full/);
  assert.match(notification.body, /credentials and runtime secrets/);
  assert.ok(!notification.body.includes("secret-value"));

  const repeated = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
  assert.equal(repeated.notifications.length, 1, "backup failure must publish exactly one row");
});

test("engine backup failure preserves an existing destination and publishes one error notification", { timeout: 45_000 }, async (t) => {
  const context = createContext(t);
  writeExecutable(
    join(context.directory, "tar"),
    "#!/bin/sh\nprintf 'partial archive bytes' > \"$2\"\necho 'tar disk full TOKEN=secret-value' >&2\nexit 2\n",
  );
  seedMemory(context, true);
  const backupDirectory = join(context.directory, "backups");
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const destination = join(backupDirectory, "sentinel.tar.gz");
  const sentinel = "previous archive\n";
  writeFileSync(destination, sentinel, { mode: 0o640 });
  chmodSync(destination, 0o640);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const events = await openEvents(context, headers);
  t.after(() => events.close());

  const response = await fetch(`${context.baseUrl}/v1/backup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ destination }),
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  await waitFor(
    () => events.findOperation(accepted.operation.id, "failed"),
    "SSE backup failure with existing destination",
  );
  const failed = events.findOperation(accepted.operation.id, "failed").operation;
  assert.equal(failed.error.code, "backup_failed");

  assert.equal(readFileSync(destination, "utf8"), sentinel);
  assert.equal(statSync(destination).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(backupDirectory), ["sentinel.tar.gz"]);

  const page = await waitFor(async () => {
    const list = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
    return list.notifications.length === 1 ? list : null;
  }, "backup failure notification with existing destination");
  const [notification] = page.notifications;
  assert.equal(notification.source, "backup");
  assert.equal(notification.level, "error");
  assert.equal(notification.title, "Backup failed");
  assert.match(notification.body, /tar disk full/);
  assert.ok(!notification.body.includes("secret-value"));

  const repeated = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
  assert.equal(repeated.notifications.length, 1, "backup failure must publish exactly one row");
});

test("restoring a legacy-layout backup migrates tasks/pi-kit.sqlite into state on engine start", { timeout: 60_000 }, async (t) => {
  const realTar = ["/bin/tar", "/usr/bin/tar"].find((candidate) => existsSync(candidate));
  assert.ok(realTar, "tar must be available for backup integration tests");
  const context = createContext(t);
  seedMemory(context, true);
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const created = await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Legacy backup chat" }),
  });
  assert.equal(created.status, 201);
  const chat = (await created.json()).session;
  await stopEngine(context.children[0]);

  const stateDatabasePath = join(context.home, "state", "pi-kit.sqlite");
  const stagingRoot = join(context.directory, "legacy-staging");
  const stagedHome = join(stagingRoot, basename(context.home), "tasks");
  mkdirSync(stagedHome, { recursive: true, mode: 0o700 });
  copyFileSync(stateDatabasePath, join(stagedHome, "pi-kit.sqlite"));
  for (const suffix of ["-wal", "-shm"]) {
    rmSync(`${stateDatabasePath}${suffix}`, { force: true });
  }
  const legacyDatabase = new DatabaseSync(join(stagedHome, "pi-kit.sqlite"));
  try {
    legacyDatabase.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL)");
    legacyDatabase.exec("INSERT INTO tasks (id, title) VALUES ('legacy-task', 'Archived task')");
    legacyDatabase.exec("PRAGMA user_version = 8");
  } finally {
    legacyDatabase.close();
  }
  const archive = join(context.directory, "legacy-backup.tar.gz");
  execFileSync(realTar, ["-czf", archive, "-C", stagingRoot, basename(context.home)], { stdio: "pipe" });

  const restoreDirectory = join(context.directory, "legacy-restore");
  mkdirSync(restoreDirectory, { mode: 0o700 });
  execFileSync(realTar, ["-xzf", archive, "-C", restoreDirectory], { stdio: "pipe" });
  const restoredHome = join(restoreDirectory, basename(context.home));
  assert.equal(existsSync(join(restoredHome, "tasks", "pi-kit.sqlite")), true);
  assert.equal(existsSync(join(restoredHome, "state", "pi-kit.sqlite")), false);

  const restoredContext = { ...context, home: restoredHome };
  await startEngine(restoredContext);
  assert.equal(existsSync(join(restoredHome, "tasks", "pi-kit.sqlite")), false);
  assert.equal(existsSync(join(restoredHome, "state", "pi-kit.sqlite")), true);
  assert.deepEqual(
    JSON.parse(readFileSync(
      join(restoredHome, "archive", "legacy-tasks", "tasks-table.json"),
      "utf8",
    )),
    [{ id: "legacy-task", title: "Archived task" }],
  );
  const sessions = await (await fetch(`${context.baseUrl}/v1/sessions`, { headers })).json();
  assert.ok(sessions.sessions.some((session) => session.id === chat.id && session.title === "Legacy backup chat"));
});
