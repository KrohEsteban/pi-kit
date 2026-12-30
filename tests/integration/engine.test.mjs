import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";
import { catalogs } from "../../dist/i18n/catalogs.js";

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
      FAKE_PI_ARGS: context.args,
      ...(context.env ?? {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  context.stderr = "";
  child.stderr.on("data", (chunk) => { context.stderr += chunk.toString("utf8"); });
  await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/healthz`);
    return response.ok;
  }, "engine health");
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

test("streams a prompt and restores the chat after an engine restart", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-integration-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 18_000 + Math.floor(Math.random() * 1_000),
    token: "a".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();

  const eventResponse = await fetch(`${context.baseUrl}/v1/events`, { headers });
  assert.equal(eventResponse.status, 200);
  const reader = eventResponse.body.getReader();
  const delta = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      text += decoder.decode(value, { stream: true });
      if (text.includes('"type":"delta"')) return true;
    }
  })();

  const promptResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Hello fake Pi" }),
  });
  assert.equal(promptResponse.status, 202);
  assert.deepEqual(await promptResponse.json(), { accepted: true, disposition: "started" });
  assert.equal(await delta, true);
  await reader.cancel();

  const first = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers });
    const snapshot = await response.json();
    return snapshot.messages.some((message) => message.role === "assistant") ? snapshot : null;
  }, "assistant message");
  assert.equal(first.summary.title, "Hello fake Pi");

  const args = JSON.parse(readFileSync(context.args, "utf8"));
  assert.ok(args.includes("--append-system-prompt"));
  assert.ok(args.some((arg) => arg.endsWith("memory/context.md")));
  const toolsArg = args.findIndex((arg) => arg === "--tools");
  assert.equal(
    args[toolsArg + 1],
    "read,bash,edit,write,grep,find,ls,memory_search,memory_propose,web_search,web_fetch,git_read,gh_read,run_checks,developer,reviewer,notifications_list,notify,cron,write_artifact,list_artifacts,task_create,task_list,task_get,task_update,task_delete",
  );

  const contextFile = join(context.home, "memory", "context.md");
  assert.ok(existsSync(contextFile));
  assert.match(readFileSync(contextFile, "utf8"), /<memory_context>/);
  const historyFile = join(context.home, "memory", "history.jsonl");
  const historyLines = () => readFileSync(historyFile, "utf8").trim().split("\n");
  assert.equal(historyLines().length, 2);
  assert.deepEqual(historyLines().map((line) => JSON.parse(line).role), ["user", "assistant"]);

  const firstEngine = context.children[0];
  await stopEngine(firstEngine);
  await startEngine(context);
  const restoredResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers });
  const restored = await restoredResponse.json();
  assert.equal(restored.summary.title, "Hello fake Pi");
  assert.ok(restored.messages.some((message) => message.text.includes("Fake response")));
  assert.equal(historyLines().length, 2);
});

test("engine startup purges notifications older than 30 days even with retention disabled", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-notification-purge-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 18_000 + Math.floor(Math.random() * 1_000),
    token: "e".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  mkdirSync(context.home, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify({
    delegated_session_retention_days: 0,
    agent_run_retention_days: 0,
  }));
  const nowMs = Date.now();
  const oldCreatedAt = new Date(nowMs - 31 * 86_400_000).toISOString();
  const recentCreatedAt = new Date(nowMs - 29 * 86_400_000).toISOString();
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    const insert = database.prepare(
      "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("old-unread", oldCreatedAt, "info", "test", "Old unread", "Body", null, null);
    insert.run("old-read", oldCreatedAt, "warning", "test", "Old read", "Body", null, oldCreatedAt);
    insert.run("recent", recentCreatedAt, "info", "test", "Recent", "Body", null, null);
  } finally {
    database.close();
  }

  await startEngine(context);
  let stdout = "";
  context.children[0].stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  await waitFor(() => stdout.includes('"event":"notifications_purged"'), "notification purge log");
  assert.match(stdout, /"event":"notifications_purged","deleted":2,"retention_days":30/);

  const remaining = await waitFor(() => {
    const check = openSqliteDatabase(paths.databaseFile);
    try {
      const rows = check.prepare("SELECT id, read_at FROM notifications ORDER BY id").all();
      return rows.length === 1 ? [{ id: rows[0].id, read_at: rows[0].read_at }] : null;
    } finally {
      check.close();
    }
  }, "notification purge");
  assert.deepEqual(remaining, [{ id: "recent", read_at: null }]);
});

test("engine janitor failure publishes one retention warning with a stack log", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-retention-failure-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 18_000 + Math.floor(Math.random() * 1_000),
    token: "r".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  mkdirSync(context.home, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify({
    delegated_session_retention_days: -1,
    agent_run_retention_days: 0,
  }));

  await startEngine(context);
  const logEntry = await waitFor(() => {
    const line = context.stderr
      .split("\n")
      .find((entry) => entry.includes('"event":"retention_failed"'));
    if (line === undefined) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }, "retention failure log");
  assert.equal(logEntry.level, "error");
  assert.equal(logEntry.event, "retention_failed");
  assert.match(logEntry.stack, /delegated_session_retention_days/);

  const headers = { authorization: `Bearer ${context.token}` };
  const page = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    if (!response.ok) return null;
    const body = await response.json();
    return body.notifications?.length === 1 ? body : null;
  }, "retention warning notification");
  const [warning] = page.notifications;
  assert.equal(warning.level, "warning");
  assert.equal(warning.source, "retention");
  assert.equal(warning.title, "Retention janitor failed");
  assert.equal(warning.ref, "/operations");
  assert.match(warning.body, /delegated_session_retention_days must be a finite non-negative number/);
  assert.equal(page.unreadCount, 1);

  const database = openSqliteDatabase(paths.databaseFile);
  try {
    const rows = database.prepare("SELECT dedupe_key FROM notifications").all();
    assert.equal(rows.length, 1);
    assert.match(rows[0].dedupe_key, /^background:retention_failed:\d{4}-\d{2}-\d{2}$/);
  } finally {
    database.close();
  }
});

test("history append failures log with stack and stay best-effort without notifications", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-history-append-failure-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 18_000 + Math.floor(Math.random() * 1_000),
    token: "h".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  mkdirSync(paths.memoryDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(join(paths.memoryDirectory, "history.jsonl"));

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const created = await (await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: "{}",
  })).json();
  const prompt = await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Trigger history append failure" }),
  });
  assert.equal(prompt.status, 202);
  await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}`, { headers });
    const snapshot = await response.json();
    return snapshot.messages.some((message) => message.role === "assistant");
  }, "assistant reply");

  const logEntry = await waitFor(() => {
    const line = context.stderr
      .split("\n")
      .find((entry) => entry.includes('"code":"history_append_failed"'));
    if (line === undefined) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }, "history append failure log");
  assert.equal(logEntry.level, "error");
  assert.equal(logEntry.code, "history_append_failed");
  assert.match(logEntry.stack, /EISDIR/);

  const page = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
  assert.equal(page.notifications.length, 0);
  assert.equal(page.unreadCount, 0);
});

test("returns the backend prompt disposition in the accepted response", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-integration-queued-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 18_000 + Math.floor(Math.random() * 1_000),
    token: "c".repeat(64),
    children: [],
    env: { FAKE_PROMPT_DISPOSITION: "queued" },
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();

  const promptResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Queued prompt" }),
  });
  assert.equal(promptResponse.status, 202);
  assert.deepEqual(await promptResponse.json(), { accepted: true, disposition: "queued" });
});

test("streams context usage and compaction events and persists compaction history", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-context-compaction-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    commandLog: join(directory, "commands.jsonl"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "d".repeat(64),
    children: [],
    env: { FAKE_PI_COMMAND_LOG: join(directory, "commands.jsonl") },
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  mkdirSync(context.home, { recursive: true });
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();

  const coldCompact = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/compact`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(coldCompact.status, 409);
  assert.equal((await coldCompact.json()).code, "chat_not_running");

  const unknownCompact = await fetch(`${context.baseUrl}/v1/sessions/00000000-0000-0000-0000-000000000000/compact`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(unknownCompact.status, 404);
  assert.equal((await unknownCompact.json()).code, "chat_not_found");

  const eventResponse = await fetch(`${context.baseUrl}/v1/events`, { headers });
  assert.equal(eventResponse.status, 200);
  const reader = eventResponse.body.getReader();
  const decoder = new TextDecoder();
  let eventsText = "";
  const reading = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        eventsText += decoder.decode(value, { stream: true });
      }
    } catch {
      // The reader is cancelled at the end of the test.
    }
  })();

  const prompt = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Hello context" }),
  });
  assert.equal(prompt.status, 202);
  await waitFor(
    () => eventsText.includes('"type":"context"') && eventsText.includes('"percent":34'),
    "context SSE event",
  );
  const snapshot = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers })).json();
  assert.deepEqual(snapshot.context, { tokens: 68000, contextWindow: 200000, percent: 34 });

  await waitFor(() => existsSync(context.commandLog), "command log");
  const logged = readFileSync(context.commandLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(logged.some((command) => command.type === "get_state"), "command log records process commands");
  assert.equal(
    logged.some((command) => command.type === "set_auto_compaction"),
    false,
    "pi-kit must not send compaction-setting RPCs at chat process start",
  );

  const invalidCompact = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/compact`, {
    method: "POST",
    headers,
    body: JSON.stringify({ customInstructions: 42 }),
  });
  assert.equal(invalidCompact.status, 400);
  assert.equal((await invalidCompact.json()).code, "invalid_compact_instructions");

  const compact = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/compact`, {
    method: "POST",
    headers,
    body: JSON.stringify({ customInstructions: "  focus on decisions  " }),
  });
  assert.equal(compact.status, 202);
  assert.deepEqual(await compact.json(), { accepted: true });
  await waitFor(
    () => eventsText.includes('"type":"compaction"')
      && eventsText.includes('"phase":"start"')
      && eventsText.includes('"phase":"end"')
      && eventsText.includes('"percent":null'),
    "compaction and null-percent context SSE events",
  );
  const compactCommands = readFileSync(context.commandLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    compactCommands.some((command) =>
      command.type === "compact" && command.customInstructions === "focus on decisions"),
    "compact route sends the RPC with optional customInstructions",
  );
  const afterCompact = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers })).json();
  assert.deepEqual(afterCompact.context, { tokens: null, contextWindow: 200000, percent: null });

  const history = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}?limit=30`, { headers })).json();
  assert.ok(
    history.history.entries.some((entry) => entry.type === "compaction" && entry.summary === "Fake compaction summary"),
    "persisted compaction entry is served in structured history",
  );
  const contextInHistorySnapshot = history.context;
  assert.deepEqual(contextInHistorySnapshot, { tokens: null, contextWindow: 200000, percent: null });

  const nextPrompt = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "After compact" }),
  });
  assert.equal(nextPrompt.status, 202);
  await waitFor(async () => {
    const current = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers })).json();
    return current.context?.percent === 34;
  }, "context usage after the next assistant response");

  await reader.cancel();
  await reading;
});

test("compact route propagates typed RPC errors immediately", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-compact-rpc-error-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "f".repeat(64),
    children: [],
    env: { FAKE_PI_COMPACT_FAILURE: "Already compacted" },
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  mkdirSync(context.home, { recursive: true });
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();
  const promptResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Warm the child" }),
  });
  assert.equal(promptResponse.status, 202);
  await waitFor(async () => {
    const snapshot = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers })).json();
    return snapshot.summary.busy === false ? snapshot : null;
  }, "warm chat idle");

  const compact = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/compact`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(compact.status, 502);
  const error = await compact.json();
  assert.equal(error.code, "pi_rpc_error");
  assert.equal(error.message, "Already compacted");
});

test("compact route allows RPC responses longer than the generic 30s timeout", { timeout: 60_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-compact-long-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "f".repeat(64),
    children: [],
    env: { FAKE_PI_COMPACT_DELAY_MS: "30500" },
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  mkdirSync(context.home, { recursive: true });
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();
  const promptResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Warm the child" }),
  });
  assert.equal(promptResponse.status, 202);
  await waitFor(async () => {
    const snapshot = await (await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers })).json();
    return snapshot.summary.busy === false ? snapshot : null;
  }, "warm chat idle");

  const startedAt = Date.now();
  const compact = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/compact`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(compact.status, 202);
  assert.deepEqual(await compact.json(), { accepted: true });
  assert.ok(Date.now() - startedAt >= 30_000, "compact RPC waited for the delayed response");
});

test("disconnected SSE clients are cleaned up without crashing the engine", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-sse-disconnect-"));
  const uiScript = join(directory, "ui-script.json");
  const responseLog = join(directory, "ui-responses.jsonl");
  writeFileSync(uiScript, JSON.stringify([
    { id: "sse-cut", method: "editor", title: "Write", prefill: "x" },
  ]));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "b".repeat(64),
    children: [],
    env: {
      FAKE_PI_UI_SCRIPT: uiScript,
      FAKE_PI_UI_RESPONSE_LOG: responseLog,
      FAKE_PI_UI_WAIT_MS: "20000",
    },
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });
  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const created = await (await fetch(`${context.baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: "{}",
  })).json();

  const openEventStream = async (path) => {
    const controller = new AbortController();
    const response = await fetch(`${context.baseUrl}${path}`, { headers, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    const waiters = [];
    let buffer = "";
    const done = (async () => {
      try {
        while (true) {
          const { done: finished, value } = await reader.read();
          if (finished) return;
          buffer += decoder.decode(value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = block
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .map((line) => line.slice(6))
              .join("\n");
            if (data.length === 0) continue;
            const event = JSON.parse(data);
            events.push(event);
            for (const waiter of [...waiters]) {
              if (waiter.predicate(event)) {
                waiters.splice(waiters.indexOf(waiter), 1);
                waiter.resolve(event);
              }
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      }
    })();
    done.catch(() => undefined);
    return {
      events,
      waitFor(predicate, description) {
        const existing = events.find(predicate);
        if (existing !== undefined) return Promise.resolve(existing);
        return new Promise((resolvePromise, rejectPromise) => {
          const waiter = {
            predicate,
            resolve: (event) => {
              clearTimeout(timer);
              resolvePromise(event);
            },
          };
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            rejectPromise(new Error(`Timed out waiting for ${description}; events=${JSON.stringify(events)}`));
          }, 15_000);
          waiters.push(waiter);
        });
      },
      async close() {
        controller.abort();
        await done;
      },
    };
  };

  const globalStream = await openEventStream("/v1/events");
  const uiStream = await openEventStream(`/v1/sessions/${created.session.id}/ui-events`);
  await Promise.all([
    globalStream.waitFor((event) => event.type === "ready", "global SSE ready"),
    uiStream.waitFor((event) => event.type === "ready", "UI SSE ready"),
  ]);

  const prompt = await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "stream after disconnect" }),
  });
  assert.equal(prompt.status, 202);
  await uiStream.waitFor(
    (event) => event.type === "ui_request" && event.request?.id === "sse-cut",
    "pending UI request",
  );
  await uiStream.close();
  const notice = await globalStream.waitFor(
    (event) => event.type === "notice" && event.message === catalogs.es["chat.extension_ui_disconnected"],
    "UI disconnect cleanup warning",
  );
  assert.equal(notice.level, "warning");
  await waitFor(() => {
    if (!existsSync(responseLog)) return false;
    const lines = readFileSync(responseLog, "utf8").trim().split("\n").filter(Boolean);
    return lines.length === 1;
  }, "cancelled UI response logged after disconnect");
  assert.deepEqual(JSON.parse(readFileSync(responseLog, "utf8").trim()), {
    type: "extension_ui_response",
    id: "sse-cut",
    cancelled: true,
  });
  await waitFor(async () => {
    const snapshot = await (await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}`, { headers })).json();
    return snapshot.messages.some((message) => message.role === "assistant");
  }, "assistant reply after UI SSE disconnect");

  await globalStream.close();
  const secondPrompt = await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "stream after global disconnect" }),
  });
  assert.equal(secondPrompt.status, 202);
  await waitFor(async () => {
    const snapshot = await (await fetch(`${context.baseUrl}/v1/sessions/${created.session.id}`, { headers })).json();
    return snapshot.messages.filter((message) => message.role === "assistant").length >= 2;
  }, "assistant reply after global SSE disconnect");
  assert.equal(context.children[0].exitCode, null, "engine must stay alive after SSE clients disconnect");
  assert.equal((await fetch(`${context.baseUrl}/healthz`)).status, 200);
  assert.doesNotMatch(context.stderr, /uncaught_exception|unhandled_rejection/);
  const healthyStream = await fetch(`${context.baseUrl}/v1/events`, { headers });
  assert.equal(healthyStream.status, 200);
  await healthyStream.body.cancel();
});
