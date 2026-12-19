import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiRpcBackend } from "../../dist/infrastructure/pi-rpc-backend.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function readLines(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function readHistory(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (raw === "") return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

const HOLD_PI = `
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
function holdPrompt(command) {
  const release = process.env.FAKE_RELEASE_FILE;
  const tick = () => {
    if (release && !existsSync(release)) {
      setTimeout(tick, 25);
      return;
    }
    write({ type: "message_end", message: { role: "user", content: [{ type: "text", text: command.message ?? "" }] } });
    write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "held reply" }] } });
    write({ type: "agent_settled", aborted: false });
  };
  setTimeout(tick, 25);
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    if (command.type === "get_state") response(command, { sessionId: "held", isStreaming: false });
    else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      holdPrompt(command);
    } else if (command.type === "abort") {
      response(command);
      write({ type: "agent_settled", aborted: true });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const DELAYED_PI = `
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else response(command);
  }
});
process.stdin.on("end", () => { setTimeout(() => process.exit(0), 200); });
`;

function makePi(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-chat-lifecycle-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const pidLog = join(root, "recorded.log");
  const argsLog = join(root, "args.log");
  const cwdLog = join(root, "cwd.log");
  const history = join(root, "history.json");
  const releaseFile = join(root, "release");
  writeFileSync(pidLog, "");
  writeFileSync(argsLog, "");

  let script;
  if (options.useFakePi === true) {
    script = resolve("tests/integration/fake-pi.mjs");
  } else {
    script = join(bin, "hold-pi.mjs");
    writeFileSync(script, options.scriptSource ?? HOLD_PI);
  }
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> "$FAKE_PI_PID_LOG"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);

  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_PI_PID_LOG", pidLog);
  setEnv(t, "FAKE_PI_ARGS_APPEND", argsLog);
  setEnv(t, "FAKE_PI_CWD", cwdLog);
  setEnv(t, "FAKE_PI_HISTORY", history);
  setEnv(t, "FAKE_RELEASE_FILE", releaseFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => {
    for (const line of readLines(pidLog)) killPid(Number(line));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, bin, paths, pidLog, argsLog, cwdLog, history, releaseFile };
}

function backendFor(context, options = {}) {
  const logs = [];
  const backend = new PiRpcBackend(context.paths, resolve("."), () => {}, {
    idleTimeoutMs: 120,
    maxResidentChats: 4,
    log: (entry) => logs.push(entry),
    ...options,
  });
  return { backend, logs };
}

test("reaps an idle chat process, respawns with the same session, and restores history without duplicates", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { useFakePi: true });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 120 });
  await backend.prompt("chat-idle", "first");
  await waitFor(() => !backend.isBusy("chat-idle"), "first prompt settle");

  assert.equal(readHistory(context.history).length, 2);
  assert.equal(readLines(context.pidLog).length, 1);
  assert.equal(readLines(context.argsLog).length, 1);
  assert.equal(readFileSync(context.cwdLog, "utf8"), context.paths.userHome);
  assert.ok(logs.some((entry) => entry.event === "chat_process_start" && entry.chat_id === "chat-idle"));
  const firstPid = Number(readLines(context.pidLog)[0]);

  await waitFor(() => logs.some((entry) => entry.event === "chat_process_reap" && entry.reason === "idle"), "idle reap");
  await waitFor(() => !isAlive(firstPid), "reaped child exit");
  assert.ok(logs.some((entry) => entry.event === "chat_process_stop" && entry.reason === "idle" && entry.chat_id === "chat-idle"));

  await backend.prompt("chat-idle", "second");
  await waitFor(() => !backend.isBusy("chat-idle"), "second prompt settle");
  assert.ok(logs.some((entry) => entry.event === "chat_process_respawn" && entry.chat_id === "chat-idle"));
  const argsLines = readLines(context.argsLog).map((line) => JSON.parse(line));
  assert.equal(argsLines.length, 2);
  for (const args of argsLines) {
    assert.equal(args[args.indexOf("--session-id") + 1], "chat-idle");
  }
  const recorded = readLines(context.pidLog).map(Number);
  assert.equal(recorded.length, 2);
  assert.notEqual(recorded[0], recorded[1]);

  const restored = await backend.getMessages("chat-idle");
  assert.equal(restored.length, 4);
  assert.deepEqual(restored.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
  const history = readHistory(context.history);
  assert.equal(history.length, 4);
  assert.equal(history.filter((message) => JSON.stringify(message).includes("first")).length, 1);
  assert.equal(history.filter((message) => JSON.stringify(message).includes("second")).length, 1);

  await backend.dispose();
  assert.ok(logs.some((entry) => entry.event === "chat_process_stop" && entry.reason === "shutdown"));
  assert.equal(isAlive(recorded[1]), false);
});

test("handled prompt clears busy without agent_settled and is idle-reaped", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { useFakePi: true });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 120 });
  await backend.prompt("chat-handled", "/pi-kit status");
  assert.equal(backend.isBusy("chat-handled"), false);
  await waitFor(
    () => logs.some((entry) =>
      entry.event === "chat_process_reap" && entry.chat_id === "chat-handled" && entry.reason === "idle"),
    "handled chat idle reap",
  );
  const pid = Number(readLines(context.pidLog)[0]);
  await waitFor(() => !isAlive(pid), "handled child exit");
  await backend.dispose();
});

test("never reaps a busy chat and reaps it after it settles and goes idle", { timeout: 30_000 }, async (t) => {
  const context = makePi(t);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 80 });
  await backend.prompt("busy-chat", "hold me");
  assert.equal(backend.isBusy("busy-chat"), true);
  await waitFor(() => readLines(context.pidLog).length === 1, "busy child start");
  const busyPid = Number(readLines(context.pidLog)[0]);
  await delay(300);
  assert.equal(isAlive(busyPid), true, "busy chat must not be reaped");
  assert.equal(backend.isBusy("busy-chat"), true);
  assert.ok(!logs.some((entry) => entry.event === "chat_process_reap"));

  writeFileSync(context.releaseFile, "go\n");
  await waitFor(() => !backend.isBusy("busy-chat"), "busy chat settle");
  await waitFor(() => logs.some((entry) => entry.event === "chat_process_reap" && entry.chat_id === "busy-chat"), "idle reap after settle");
  await waitFor(() => !isAlive(busyPid), "idle child exit");
  await backend.dispose();
});

test("cap evicts the least-recently-used idle chat and keeps the resident one", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { useFakePi: true });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  await backend.prompt("chat-1", "one");
  await waitFor(() => !backend.isBusy("chat-1"), "chat-1 settle");
  await delay(20);
  await backend.prompt("chat-2", "two");
  await waitFor(() => !backend.isBusy("chat-2"), "chat-2 settle");
  await delay(20);
  await backend.getMessages("chat-2");
  const [pid1, pid2] = readLines(context.pidLog).map(Number);

  await backend.prompt("chat-3", "three");
  await waitFor(() => !backend.isBusy("chat-3"), "chat-3 settle");
  assert.ok(logs.some((entry) =>
    entry.event === "chat_process_reap" && entry.reason === "capacity" && entry.chat_id === "chat-1"));
  assert.ok(!logs.some((entry) => entry.event === "chat_process_reap" && entry.chat_id === "chat-2"));
  await waitFor(() => !isAlive(pid1), "evicted chat-1 exit");
  assert.equal(isAlive(pid2), true);
  const recorded = readLines(context.pidLog).map(Number);
  assert.equal(recorded.length, 3);
  assert.equal(isAlive(recorded[2]), true);
  assert.deepEqual(
    readLines(context.argsLog).map((line) => {
      const args = JSON.parse(line);
      return args[args.indexOf("--session-id") + 1];
    }),
    ["chat-1", "chat-2", "chat-3"],
  );

  await backend.prompt("chat-2", "resident again");
  await waitFor(() => !backend.isBusy("chat-2"), "chat-2 second settle");
  assert.equal(readLines(context.argsLog).length, 3, "resident chat must not respawn");

  await backend.dispose();
  for (const pid of recorded) assert.equal(isAlive(pid), false);
});

test("rejects a new chat with typed capacity error when all resident chats are busy", { timeout: 30_000 }, async (t) => {
  const context = makePi(t);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  await backend.prompt("chat-one", "one");
  await backend.prompt("chat-two", "two");
  await waitFor(() => readLines(context.pidLog).length === 2, "two busy children");
  assert.equal(backend.isBusy("chat-one"), true);
  assert.equal(backend.isBusy("chat-two"), true);

  await assert.rejects(() => backend.prompt("chat-three", "three"), (error) => {
    assert.equal(error.code, "chat_capacity");
    assert.equal(error.httpStatus, 503);
    return true;
  });
  assert.equal(backend.isBusy("chat-three"), false);
  assert.ok(logs.some((entry) => entry.event === "chat_process_capacity_rejected" && entry.chat_id === "chat-three"));
  assert.equal(readLines(context.pidLog).length, 2);

  writeFileSync(context.releaseFile, "go\n");
  await waitFor(() => !backend.isBusy("chat-one") && !backend.isBusy("chat-two"), "held chats settle");
  await backend.dispose();
  for (const pid of readLines(context.pidLog).map(Number)) assert.equal(isAlive(pid), false);
});

test("cancelling an idle chat does not spawn and shutdown stops children without error events", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { useFakePi: true });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  await backend.cancel("ghost-chat");
  assert.equal(readLines(context.pidLog).length, 0);
  assert.equal(readLines(context.argsLog).length, 0);

  await backend.prompt("chat-a", "hello");
  await waitFor(() => !backend.isBusy("chat-a"), "chat-a settle");
  const pid = Number(readLines(context.pidLog)[0]);
  await backend.cancel("chat-a");
  assert.equal(readLines(context.pidLog).length, 1, "cancel on existing idle chat must not spawn");
  assert.equal(isAlive(pid), true);

  await backend.dispose();
  assert.equal(isAlive(pid), false);
  assert.ok(logs.some((entry) => entry.event === "chat_process_stop" && entry.reason === "shutdown" && entry.chat_id === "chat-a"));
  assert.deepEqual(events.filter((event) => event.type === "error"), []);
});

test("engine applies configured idle timeout and respawns a chat after reaping", { timeout: 45_000 }, async (t) => {
  const context = makePi(t, { useFakePi: true });
  writeFileSync(context.paths.configFile, JSON.stringify({
    version: 1,
    locale: "es",
    memory_context_max_chars: 8000,
    chat_idle_timeout_seconds: 0.3,
    max_resident_chats: 2,
  }));
  setEnv(t, "PI_KIT_HOME", context.paths.home);

  const port = 20_100 + Math.floor(Math.random() * 40);
  const token = "l".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  let engineStdout = "";
  const engine = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: context.paths.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engine.stdout.on("data", (chunk) => { engineStdout += chunk.toString("utf8"); });
  engine.stderr.on("data", () => {});
  t.after(async () => {
    if (engine.exitCode === null) {
      engine.kill("SIGTERM");
      await Promise.race([
        new Promise((resolvePromise) => engine.once("close", resolvePromise)),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000)),
      ]);
      if (engine.exitCode === null) engine.kill("SIGKILL");
    }
  });

  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const created = await (await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" })).json();
  const chatId = created.session.id;
  const promptAndWait = async (text, assistantCount) => {
    const response = await fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 202);
    return waitFor(async () => {
      const snapshot = await (await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers })).json();
      return snapshot.messages.filter((message) => message.role === "assistant").length >= assistantCount ? snapshot : null;
    }, `assistant message ${assistantCount}`);
  };

  await promptAndWait("first", 1);
  await waitFor(() => readLines(context.pidLog).length === 1, "first child");
  const firstPid = Number(readLines(context.pidLog)[0]);
  await waitFor(() => !isAlive(firstPid), "idle child exits via config timeout");

  await promptAndWait("second", 2);
  await waitFor(() => readLines(context.argsLog).length === 2, "second child");
  const argsLines = readLines(context.argsLog).map((line) => JSON.parse(line));
  for (const args of argsLines) {
    assert.equal(args[args.indexOf("--session-id") + 1], chatId);
  }
  const engineHistory = readLines(join(context.paths.memoryDirectory, "history.jsonl")).map((line) => JSON.parse(line));
  assert.equal(engineHistory.length, 4);
  assert.equal(engineHistory.filter((entry) => entry.text === "first").length, 1);
  assert.equal(engineHistory.filter((entry) => entry.text === "second").length, 1);

  engine.kill("SIGTERM");
  await waitFor(() => engine.exitCode !== null, "engine exit");
  for (const pid of readLines(context.pidLog).map(Number)) assert.equal(isAlive(pid), false);
  assert.match(engineStdout, /"event":"chat_process_start"/);
  assert.match(engineStdout, /"event":"chat_process_reap"/);
  assert.match(engineStdout, /"event":"chat_process_respawn"/);
  assert.match(engineStdout, /"event":"chat_process_stop"/);
});

test("serializes concurrent requests for one new chat during capacity eviction", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: DELAYED_PI });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  await backend.getMessages("chat-a");
  await backend.getMessages("chat-b");
  await delay(20);

  const started = Date.now();
  const [messages, commands] = await Promise.all([
    backend.getMessages("chat-c"),
    backend.commands("chat-c"),
  ]);
  assert.deepEqual(messages, []);
  assert.deepEqual(commands, []);
  assert.ok(Date.now() - started >= 150, "eviction stop must finish before allocation resumes");
  const recorded = readLines(context.pidLog).map(Number);
  assert.equal(recorded.length, 3, "exactly one process for the concurrently requested chat");
  assert.equal(new Set(recorded).size, 3);
  assert.deepEqual(
    logs.filter((entry) => entry.event === "chat_process_reap").map((entry) => entry.chat_id).sort(),
    ["chat-a"],
  );
  await waitFor(() => !isAlive(recorded[0]), "evicted child exit");
  assert.equal(isAlive(recorded[1]), true);
  assert.equal(isAlive(recorded[2]), true);
  await backend.dispose();
  for (const pid of recorded) await waitFor(() => !isAlive(pid), "all children exit");
});

test("serializes cap eviction for two parallel new chats without duplicates or orphans", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: DELAYED_PI });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  await backend.getMessages("chat-a");
  await delay(10);
  await backend.getMessages("chat-b");
  await delay(10);

  const started = Date.now();
  const [first, second] = await Promise.all([
    backend.getMessages("chat-c"),
    backend.getMessages("chat-d"),
  ]);
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);
  assert.ok(Date.now() - started >= 300, "both evictions must be serialized through their stops");
  const recorded = readLines(context.pidLog).map(Number);
  assert.equal(recorded.length, 4, "exactly one child per chat, no duplicates or orphans");
  assert.equal(new Set(recorded).size, 4);
  assert.deepEqual(
    logs.filter((entry) => entry.event === "chat_process_reap" && entry.reason === "capacity")
      .map((entry) => entry.chat_id).sort(),
    ["chat-a", "chat-b"],
  );
  assert.ok(!logs.some((entry) => entry.event === "chat_process_capacity_rejected"));
  for (const pid of recorded.slice(0, 2)) await waitFor(() => !isAlive(pid), "evicted children exit");
  assert.equal(isAlive(recorded[2]), true);
  assert.equal(isAlive(recorded[3]), true);
  await backend.dispose();
  for (const pid of recorded) await waitFor(() => !isAlive(pid), "all children exit");
});

test("removeChat rejects while busy and stops the resident child with deleted reason after cancel", { timeout: 30_000 }, async (t) => {
  const context = makePi(t);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000 });
  await backend.prompt("chat-delete", "hold me");
  await waitFor(() => readLines(context.pidLog).length === 1, "child start");
  const pid = Number(readLines(context.pidLog)[0]);
  assert.equal(backend.isBusy("chat-delete"), true);

  await assert.rejects(
    () => backend.removeChat("chat-delete"),
    (error) => error.code === "chat_busy" && error.httpStatus === 409,
  );
  assert.equal(isAlive(pid), true);
  assert.ok(!logs.some((entry) => entry.event === "chat_process_stop" && entry.reason === "deleted"));

  await backend.cancel("chat-delete");
  assert.equal(backend.isBusy("chat-delete"), false);
  await backend.removeChat("chat-delete");
  await waitFor(() => !isAlive(pid), "deleted child exit");
  assert.ok(logs.some((entry) =>
    entry.event === "chat_process_stop" && entry.chat_id === "chat-delete" && entry.reason === "deleted"));

  await backend.getMessages("chat-delete");
  assert.equal(
    logs.filter((entry) => entry.event === "chat_process_start" && entry.chat_id === "chat-delete").length,
    2,
  );
  assert.ok(!logs.some((entry) => entry.event === "chat_process_respawn" && entry.chat_id === "chat-delete"));
  await backend.dispose();
});
