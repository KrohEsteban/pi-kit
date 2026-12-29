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

const GATED_START_PI = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
function log(record) {
  const path = process.env.FAKE_REQUEST_LOG;
  if (path) appendFileSync(path, JSON.stringify(record) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_state") {
      const marker = process.env.FAKE_GET_STATE_MARKER;
      if (marker && !existsSync(marker)) {
        writeFileSync(marker, String(process.pid));
        const wait = () => {
          const gate = process.env.FAKE_GET_STATE_GATE;
          if (gate && !existsSync(gate)) { setTimeout(wait, 15); return; }
          response(command, { sessionId: "gated", isStreaming: false });
        };
        wait();
      } else {
        response(command, { sessionId: "gated", isStreaming: false });
      }
    } else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      log({ type: "prompt", message: command.message ?? "" });
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "gated reply" }] } });
      write({ type: "agent_settled", aborted: false });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const SLOW_STOP_PI = `
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
function log(record) {
  const path = process.env.FAKE_REQUEST_LOG;
  if (path) appendFileSync(path, JSON.stringify(record) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_state") response(command, { sessionId: "slow", isStreaming: false });
    else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      log({ type: "prompt", message: command.message ?? "" });
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "slow reply" }] } });
      write({ type: "agent_settled", aborted: false });
    } else if (command.type === "abort") {
      log({ type: "abort" });
    } else response(command);
  }
});
process.stdin.on("end", () => {
  const stopLog = process.env.FAKE_STOP_LOG;
  if (stopLog) appendFileSync(stopLog, "end\\n");
  setTimeout(() => process.exit(0), 400);
});
`;

const CONTROLLED_PROMPT_PI = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
function log(record) {
  const path = process.env.FAKE_REQUEST_LOG;
  if (path) appendFileSync(path, JSON.stringify(record) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_state") response(command, { sessionId: "controlled", isStreaming: false });
    else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      log({ type: "prompt", message: command.message ?? "" });
      if (command.message === "slow-first") {
        const release = process.env.FAKE_OLD_RELEASE;
        const tick = () => {
          if (release && !existsSync(release)) { setTimeout(tick, 15); return; }
          response(command, { disposition: "started" });
          write({ type: "agent_start" });
          write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "old-reply" }] } });
          write({ type: "agent_settled", aborted: false });
          log({ type: "old-done" });
        };
        tick();
      } else if (command.message === "second") {
        writeFileSync(process.env.FAKE_SECOND_STARTED, String(process.pid));
        response(command, { disposition: "started" });
        write({ type: "agent_start" });
        const gate = process.env.FAKE_SECOND_GATE;
        const tick = () => {
          if (gate && !existsSync(gate)) { setTimeout(tick, 15); return; }
          write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second-reply" }] } });
          write({ type: "agent_settled", aborted: false });
          log({ type: "second-done" });
        };
        tick();
      } else {
        response(command, { disposition: "started" });
        write({ type: "agent_start" });
        write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } });
        write({ type: "agent_settled", aborted: false });
      }
    } else if (command.type === "abort") {
      log({ type: "abort" });
    } else if (command.type === "compact") {
      log({ type: "compact", pid: process.pid, customInstructions: command.customInstructions });
      response(command, { summary: "controlled compact" });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function requestLogEntries(context) {
  const path = join(context.root, "requests.jsonl");
  return readLines(path).map((line) => JSON.parse(line));
}

test("cold-start cancel rejects prompt_cancelled without prompt RPC, cleans the child, and allows the next prompt", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: GATED_START_PI });
  const marker = join(context.root, "get-state.marker");
  const gate = join(context.root, "get-state.gate");
  const requestLog = join(context.root, "requests.jsonl");
  setEnv(t, "FAKE_GET_STATE_MARKER", marker);
  setEnv(t, "FAKE_GET_STATE_GATE", gate);
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  const cancelled = backend.prompt("chat-cold", "cancelled-cold");
  await waitFor(() => existsSync(marker), "cold start reaches get_state");
  assert.equal(backend.isBusy("chat-cold"), true);
  await backend.cancel("chat-cold");
  await assert.rejects(cancelled, (error) => {
    assert.equal(error.code, "prompt_cancelled");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  assert.equal(backend.isBusy("chat-cold"), false);
  const firstPid = Number(readLines(context.pidLog)[0]);
  await waitFor(() => !isAlive(firstPid), "cancelled cold-start child exits");
  assert.deepEqual(requestLogEntries(context).filter((entry) => entry.type === "prompt"), []);
  const falseEventsBeforeRepeat = events.filter((event) => event.type === "status" && event.busy === false).length;
  await backend.cancel("chat-cold");
  assert.equal(
    events.filter((event) => event.type === "status" && event.busy === false).length,
    falseEventsBeforeRepeat,
    "repeated cancel clears busy only once",
  );
  assert.deepEqual(
    events.filter((event) => event.type === "status").map((event) => event.busy),
    [true, false],
    "no late agent_start resurrects busy",
  );

  await backend.prompt("chat-cold", "accepted-after-cancel");
  await waitFor(() => !backend.isBusy("chat-cold"), "next prompt settles");
  assert.deepEqual(
    requestLogEntries(context).filter((entry) => entry.type === "prompt").map((entry) => entry.message),
    ["accepted-after-cancel"],
  );
  assert.equal(readLines(context.pidLog).length, 2);
  await backend.dispose();
});

const STDERR_CRASH_PI = `
process.stderr.write("first stderr line\\n" + "x".repeat(5000) + "\\nlast stderr marker\\n", () => {
  process.exit(9);
});
process.stdin.resume();
`;

const CRASH_ONCE_START_PI = `
import { existsSync, writeFileSync } from "node:fs";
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
    if (command.type === "get_state") {
      const marker = process.env.FAKE_CRASH_MARKER;
      if (marker && !existsSync(marker)) {
        writeFileSync(marker, String(process.pid));
        process.exit(7);
      }
      response(command, { sessionId: "crash", isStreaming: false });
    } else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "agent_settled", aborted: false });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test("process exit during cold startup rejects pi_process_exited, clears busy, and allows retry", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: CRASH_ONCE_START_PI });
  const marker = join(context.root, "crash.marker");
  setEnv(t, "FAKE_CRASH_MARKER", marker);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  await assert.rejects(
    () => backend.prompt("chat-crash", "first"),
    (error) => {
      assert.equal(error.code, "pi_process_exited");
      assert.equal(error.httpStatus, 502);
      return true;
    },
  );
  assert.equal(backend.isBusy("chat-crash"), false);
  assert.ok(events.some((event) => event.type === "error" && /Pi exited with code 7/.test(event.message)));
  assert.deepEqual(events.filter((event) => event.type === "status").map((event) => event.busy), [true, false]);
  const firstPid = Number(readLines(context.pidLog)[0]);
  await waitFor(() => !isAlive(firstPid), "crashed startup child gone");

  assert.equal(await backend.prompt("chat-crash", "second"), "started");
  await waitFor(() => !backend.isBusy("chat-crash"), "retry settles");
  assert.equal(readLines(context.pidLog).length, 2);
  await backend.dispose();
});

test("process exit includes bounded stderr tail in pi_process_exited and output log", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: STDERR_CRASH_PI });
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  await assert.rejects(
    () => backend.prompt("chat-stderr", "first"),
    (error) => {
      assert.equal(error.code, "pi_process_exited");
      assert.equal(error.httpStatus, 502);
      assert.match(error.message, /Pi exited with code 9/);
      assert.match(error.message, /last stderr marker/);
      assert.doesNotMatch(error.message, /first stderr line/);
      assert.ok(error.message.length < 3_000, "stderr tail must be bounded");
      return true;
    },
  );
  await waitFor(
    () => logs.some((entry) => entry.event === "chat_process_exited"),
    "chat process exit log",
  );
  const exitLog = logs.find((entry) => entry.event === "chat_process_exited");
  assert.equal(exitLog.chat_id, "chat-stderr");
  assert.match(exitLog.stderr, /last stderr marker/);
  assert.doesNotMatch(exitLog.stderr, /first stderr line/);
  assert.ok(events.some((event) => event.type === "error" && /last stderr marker/.test(event.message)));
  await backend.dispose();
});

test("post-dispatch cancel ignores late old events, sends one best-effort abort, and the next prompt succeeds", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: CONTROLLED_PROMPT_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const oldRelease = join(context.root, "old.release");
  const secondStarted = join(context.root, "second.started");
  const secondGate = join(context.root, "second.gate");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_OLD_RELEASE", oldRelease);
  setEnv(t, "FAKE_SECOND_STARTED", secondStarted);
  setEnv(t, "FAKE_SECOND_GATE", secondGate);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  const firstPrompt = backend.prompt("chat-abort", "slow-first");
  await waitFor(() => requestLogEntries(context).some((entry) => entry.message === "slow-first"), "old prompt dispatched");
  assert.equal(backend.isBusy("chat-abort"), true);
  const cancelStarted = Date.now();
  await backend.cancel("chat-abort");
  assert.ok(Date.now() - cancelStarted < 1_000, "cancel must not wait for a hanging abort RPC");
  assert.equal(backend.isBusy("chat-abort"), false);
  await waitFor(() => requestLogEntries(context).some((entry) => entry.type === "abort"), "abort RPC written");
  await backend.cancel("chat-abort");
  assert.equal(requestLogEntries(context).filter((entry) => entry.type === "abort").length, 1);
  assert.equal(events.filter((event) => event.type === "status" && event.busy === false).length, 1);

  writeFileSync(oldRelease, "go\\n");
  await waitFor(() => requestLogEntries(context).some((entry) => entry.type === "old-done"), "old prompt completes late");
  assert.equal(await firstPrompt, "started", "post-dispatch cancellation is ambiguous, not prompt_cancelled");
  assert.equal(backend.isBusy("chat-abort"), false);
  assert.deepEqual(events.filter((event) => event.type === "status").map((event) => event.busy), [true, false]);
  assert.equal(
    events.some((event) => event.type === "message" && event.message.text.includes("old-reply")),
    false,
    "late old attempt messages are ignored",
  );

  const secondPrompt = backend.prompt("chat-abort", "second");
  assert.equal(await secondPrompt, "started");
  await waitFor(() => existsSync(secondStarted), "replacement process received the new prompt");
  await waitFor(() => readLines(context.pidLog).length === 2, "new process spawned");
  const [firstPid, secondPid] = readLines(context.pidLog).map(Number);
  await waitFor(() => !isAlive(firstPid), "tainted old process retired");
  assert.equal(isAlive(secondPid), true);
  assert.equal(backend.isBusy("chat-abort"), true);
  writeFileSync(secondGate, "go\\n");
  await waitFor(() => !backend.isBusy("chat-abort"), "second prompt settles");
  assert.ok(events.some((event) => event.type === "message" && event.message.text === "second-reply"));
  await backend.dispose();
  await waitFor(() => !isAlive(secondPid), "second child disposed");
});

test("compact retires a tainted process and runs on a fresh child after cancellation", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: CONTROLLED_PROMPT_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const oldRelease = join(context.root, "old.release");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_OLD_RELEASE", oldRelease);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000 });

  const firstPrompt = backend.prompt("chat-taint", "slow-first");
  await waitFor(() => requestLogEntries(context).some((entry) => entry.message === "slow-first"), "old prompt dispatched");
  const [firstPid] = readLines(context.pidLog).map(Number);
  await backend.cancel("chat-taint");
  assert.equal(backend.isBusy("chat-taint"), false);
  writeFileSync(oldRelease, "go\n");
  assert.equal(await firstPrompt, "started");

  await backend.compact("chat-taint", "focus");
  await waitFor(() => readLines(context.pidLog).length === 2, "replacement child spawned for compact");
  const [, replacementPid] = readLines(context.pidLog).map(Number);
  await waitFor(() => !isAlive(firstPid), "tainted old process retired");
  const compact = requestLogEntries(context).find((entry) => entry.type === "compact");
  assert.equal(compact?.pid, replacementPid, "compact must run on the fresh replacement child");
  assert.equal(compact?.customInstructions, "focus");
  assert.ok(logs.some((entry) => entry.event === "chat_process_reap" && entry.reason === "cancelled"));
  await backend.dispose();
  await waitFor(() => !isAlive(replacementPid), "replacement child disposed");
});

const ABORT_SETTLES_FIRST_PI = `
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}
function log(record) {
  const path = process.env.FAKE_REQUEST_LOG;
  if (path) appendFileSync(path, JSON.stringify(record) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_state") response(command, { sessionId: "abort-settles-first", isStreaming: false });
    else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      log({ type: "prompt", message: command.message ?? "" });
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
    } else if (command.type === "abort") {
      log({ type: "abort" });
      response(command);
      write({ type: "agent_settled", aborted: true });
      write({ type: "agent_start" });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "late-reply" }] } });
      write({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "late old error" },
      });
      write({ type: "extension_ui_request", method: "notify", message: "late-processed", notifyType: "info" });
      log({ type: "late-done" });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test("late events after an abort settlement stay fenced for a cancelled attempt", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: ABORT_SETTLES_FIRST_PI });
  const requestLog = join(context.root, "requests.jsonl");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  const prompt = backend.prompt("chat-late-abort", "running");
  await waitFor(() => requestLogEntries(context).some((entry) => entry.message === "running"), "prompt dispatched");
  assert.equal(backend.isBusy("chat-late-abort"), true);
  await backend.cancel("chat-late-abort");
  assert.equal(backend.isBusy("chat-late-abort"), false);
  assert.equal(await prompt, "started", "post-dispatch cancellation is ambiguous, not prompt_cancelled");
  await waitFor(() => requestLogEntries(context).some((entry) => entry.type === "late-done"), "late events emitted");
  await waitFor(
    () => events.some((event) => event.type === "notice" && event.message === "late-processed"),
    "late events processed",
  );

  assert.equal(backend.isBusy("chat-late-abort"), false, "late agent_start must not resurrect busy");
  assert.deepEqual(events.filter((event) => event.type === "status").map((event) => event.busy), [true, false]);
  assert.equal(events.some((event) => event.type === "message"), false, "late message is ignored");
  assert.equal(events.some((event) => event.type === "error"), false, "late error is ignored");
  await backend.dispose();
});

test("late rejection from a cancelled attempt cannot clear a newer prompt busy state", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: CONTROLLED_PROMPT_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const secondStarted = join(context.root, "second.started");
  const secondGate = join(context.root, "second.gate");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_OLD_RELEASE", join(context.root, "old.release"));
  setEnv(t, "FAKE_SECOND_STARTED", secondStarted);
  setEnv(t, "FAKE_SECOND_GATE", secondGate);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });

  const firstPrompt = backend.prompt("chat-supersede", "slow-first");
  const firstRejected = assert.rejects(firstPrompt, (error) => {
    assert.equal(error.code, "pi_process_stopped");
    return true;
  });
  await waitFor(() => requestLogEntries(context).some((entry) => entry.message === "slow-first"), "old prompt dispatched");
  await backend.cancel("chat-supersede");
  assert.equal(backend.isBusy("chat-supersede"), false);

  assert.equal(await backend.prompt("chat-supersede", "second"), "started");
  await waitFor(() => existsSync(secondStarted), "new process received the new prompt");
  await firstRejected;
  assert.equal(backend.isBusy("chat-supersede"), true, "old rejection must not clear the new attempt");
  writeFileSync(secondGate, "go\\n");
  await waitFor(() => !backend.isBusy("chat-supersede"), "new prompt settles");
  await backend.dispose();
});

test("cancel during a capacity victim stop rejects prompt_cancelled and allows the next prompt", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: SLOW_STOP_PI });
  const requestLog = join(context.root, "requests.jsonl");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  await backend.getMessages("chat-a");
  await delay(20);
  await backend.getMessages("chat-b");

  const pending = backend.prompt("chat-c", "cancelled-during-eviction");
  await waitFor(
    () => logs.some((entry) => entry.event === "chat_process_reap" && entry.reason === "capacity" && entry.chat_id === "chat-a"),
    "capacity eviction starts stopping the victim",
  );
  await backend.cancel("chat-c");
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "prompt_cancelled");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  assert.equal(backend.isBusy("chat-c"), false);
  assert.equal(
    requestLogEntries(context).some((entry) => entry.message === "cancelled-during-eviction"),
    false,
    "cancelled eviction must not send the prompt RPC",
  );

  assert.equal(await backend.prompt("chat-c", "after-eviction-cancel"), "started");
  await waitFor(() => !backend.isBusy("chat-c"), "next prompt settles");
  assert.ok(requestLogEntries(context).some((entry) => entry.message === "after-eviction-cancel"));
  await backend.dispose();
});

test("cancel during a context eviction rejects prompt_cancelled without spawning or sending the prompt", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: SLOW_STOP_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const stopLog = join(context.root, "stops.log");
  mkdirSync(context.paths.memoryDirectory, { recursive: true });
  const contextFile = join(context.paths.memoryDirectory, "context.md");
  writeFileSync(contextFile, "one\\n");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_STOP_LOG", stopLog);
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });

  assert.equal(await backend.prompt("chat-context", "seed"), "started");
  await waitFor(() => !backend.isBusy("chat-context"), "seed prompt settles");
  writeFileSync(contextFile, "two\\n");

  const pending = backend.prompt("chat-context", "cancelled-context");
  await waitFor(() => readLines(stopLog).length === 1, "context eviction starts stopping the old process");
  await backend.cancel("chat-context");
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "prompt_cancelled");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  assert.equal(backend.isBusy("chat-context"), false);
  assert.equal(
    requestLogEntries(context).some((entry) => entry.message === "cancelled-context"),
    false,
  );
  assert.equal(await backend.prompt("chat-context", "after-context-cancel"), "started");
  await waitFor(() => !backend.isBusy("chat-context"), "next prompt settles");
  assert.ok(requestLogEntries(context).some((entry) => entry.message === "after-context-cancel"));
  await backend.dispose();
});

test("cancel while waiting on the allocation lock rejects prompt_cancelled without spawning or prompting", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: SLOW_STOP_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const stopLog = join(context.root, "stops.log");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_STOP_LOG", stopLog);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 1 });
  await backend.getMessages("chat-lock-a");

  const waitingLease = backend.getMessages("chat-lock-b");
  const cancelledPrompt = backend.prompt("chat-lock-c", "cancelled-waiting-lock");
  await waitFor(() => readLines(stopLog).length === 1, "first allocation holds the lock during victim stop");
  await backend.cancel("chat-lock-c");
  await assert.rejects(cancelledPrompt, (error) => {
    assert.equal(error.code, "prompt_cancelled");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  assert.equal(backend.isBusy("chat-lock-c"), false);
  assert.equal(
    requestLogEntries(context).some((entry) => entry.message === "cancelled-waiting-lock"),
    false,
  );
  assert.deepEqual(await waitingLease, []);
  assert.ok(logs.some((entry) => entry.event === "chat_process_reap" && entry.chat_id === "chat-lock-a"));

  assert.equal(await backend.prompt("chat-lock-c", "after-lock-cancel"), "started");
  await waitFor(() => !backend.isBusy("chat-lock-c"), "next prompt settles after lock");
  assert.ok(requestLogEntries(context).some((entry) => entry.message === "after-lock-cancel"));
  await backend.dispose();
});

test("dying resident process while a newer prompt waits on the allocation lock keeps the new attempt", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: SLOW_STOP_PI });
  const requestLog = join(context.root, "requests.jsonl");
  const stopLog = join(context.root, "stops.log");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  setEnv(t, "FAKE_STOP_LOG", stopLog);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000, maxResidentChats: 2 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  await backend.getMessages("chat-hold");
  await waitFor(() => readLines(context.pidLog).length === 1, "hold child start");
  await delay(20);
  assert.equal(await backend.prompt("chat-target", "seed"), "started");
  await waitFor(() => !backend.isBusy("chat-target"), "seed prompt settles");
  await waitFor(() => readLines(context.pidLog).length === 2, "target resident child start");
  const oldTargetPid = Number(readLines(context.pidLog)[1]);
  await delay(20);

  const eviction = backend.prompt("chat-new", "evict");
  await waitFor(() => readLines(stopLog).length === 1, "capacity eviction holds the allocation lock");
  const accepted = backend.prompt("chat-target", "accepted");
  assert.equal(backend.isBusy("chat-target"), true);
  killPid(oldTargetPid);
  await waitFor(
    () => logs.some((entry) =>
      entry.event === "chat_process_stop" && entry.chat_id === "chat-target" && entry.reason === "exited"),
    "old target process exit handled",
  );

  assert.equal(await eviction, "started");
  await waitFor(() => !backend.isBusy("chat-new"), "evicting prompt settles");
  assert.equal(await accepted, "started");
  await waitFor(() => !backend.isBusy("chat-target"), "accepted prompt settles");
  await waitFor(() => readLines(context.pidLog).length === 4, "replacement target process spawns");
  assert.equal(backend.isBusy("chat-target"), false);
  assert.deepEqual(
    events.filter((event) => event.type === "status" && event.chatId === "chat-target")
      .map((event) => event.busy),
    [true, false, true, false],
    "old process exit must not clear the newer prompt busy state without notifying",
  );
  assert.equal(
    events.filter((event) => event.type === "message" && event.chatId === "chat-target").length,
    2,
    "accepted prompt turn is delivered after the resident process is replaced",
  );
  await backend.dispose();
  for (const pid of readLines(context.pidLog).map(Number)) await waitFor(() => !isAlive(pid), "all children exit");
});

const SETTLED_LATE_PI = `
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
    if (command.type === "get_state") response(command, { sessionId: "settled-late", isStreaming: false });
    else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "settled-reply" }] } });
      write({ type: "agent_settled", aborted: false });
      setTimeout(() => {
        write({ type: "agent_start" });
        write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "late-settled-reply" }] } });
        write({ type: "extension_ui_request", method: "notify", message: "late-settled-processed", notifyType: "info" });
        setTimeout(() => process.exit(0), 50);
      }, 80);
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test("late token-less events after a normal settlement cannot resurrect busy while exit errors still surface", { timeout: 30_000 }, async (t) => {
  const context = makePi(t, { scriptSource: SETTLED_LATE_PI });
  const { backend } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  assert.equal(await backend.prompt("chat-settled", "first"), "started");
  await waitFor(() => !backend.isBusy("chat-settled"), "prompt settles");
  await waitFor(
    () => events.some((event) => event.type === "notice" && event.message === "late-settled-processed"),
    "late token-less events processed",
  );
  await waitFor(
    () => events.some((event) => event.type === "error" && /Pi exited with code 0/.test(event.message)),
    "process exit error after settlement is preserved",
  );

  assert.equal(backend.isBusy("chat-settled"), false, "late agent_start must not resurrect busy");
  assert.deepEqual(
    events.filter((event) => event.type === "status").map((event) => event.busy),
    [true, false],
  );
  assert.equal(
    events.some((event) => event.type === "message" && event.message.text.includes("late-settled-reply")),
    false,
    "late token-less turn message is ignored",
  );
  await backend.dispose();
});

const STARTUP_FAILURE_IGNORES_TERM_PI = `
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const decoder = new StringDecoder("utf8");
let buffer = "";
function write(record) { process.stdout.write(JSON.stringify(record) + "\\n"); }
function log(record) {
  const path = process.env.FAKE_REQUEST_LOG;
  if (path) appendFileSync(path, JSON.stringify(record) + "\\n");
}
process.on("SIGTERM", () => { log({ type: "signal", signal: "SIGTERM" }); });
setInterval(() => {}, 1_000);
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type === "get_state") {
      log({ type: "get_state" });
      write({ type: "response", id: command.id, command: "get_state", success: false, error: "state unavailable" });
    } else write({ type: "response", id: command.id, command: command.type, success: true, data: null });
  }
});
`;

test("startup get_state failure terminates a SIGTERM-ignoring child through tracked stop and dispose", { timeout: 20_000 }, async (t) => {
  const context = makePi(t, { scriptSource: STARTUP_FAILURE_IGNORES_TERM_PI });
  const requestLog = join(context.root, "requests.jsonl");
  setEnv(t, "FAKE_REQUEST_LOG", requestLog);
  const { backend, logs } = backendFor(context, { idleTimeoutMs: 5_000 });
  const events = [];
  backend.subscribe((event) => events.push(event));

  const pending = backend.prompt("chat-start-failure", "never-dispatched");
  const pendingRejected = assert.rejects(pending, (error) => {
    assert.equal(error.code, "pi_rpc_error");
    assert.equal(error.httpStatus, 502);
    return true;
  });
  await waitFor(
    () => events.some((event) => event.type === "error" && event.message === "state unavailable"),
    "startup failure reported",
  );
  await waitFor(() => readLines(context.pidLog).length === 1, "failing child started");
  const pid = Number(readLines(context.pidLog)[0]);
  assert.equal(isAlive(pid), true);

  await backend.dispose();
  assert.equal(isAlive(pid), false, "dispose waits for the tracked startup-failure child to terminate");
  assert.ok(
    requestLogEntries(context).some((entry) => entry.type === "signal" && entry.signal === "SIGTERM"),
    "termination escalates through SIGTERM before SIGKILL",
  );
  assert.equal(backend.isBusy("chat-start-failure"), false);
  await pendingRejected;
  await backend.dispose();
});
