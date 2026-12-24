import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const originalSpawn = childProcess.spawn;

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.writes = [];
  child.stdin.write = (line) => {
    const command = JSON.parse(line);
    child.stdin.writes.push(command);
    if (command.type === "get_state") {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(`${JSON.stringify({
          type: "response",
          id: command.id,
          command: command.type,
          success: true,
          data: {},
        })}\n`));
      });
    }
    return true;
  };
  child.stdin.end = () => { child.stdin.destroyed = true; };
  child.kill = () => true;
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

test("cancelPendingExtensionUi resolves each pending dialog once when stdin is dead", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-rpc-ui-test-"));
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  let child;
  childProcess.spawn = () => {
    child = createFakeChild();
    return child;
  };
  syncBuiltinESMExports();
  const { PiRpcProcess } = await import("../../../dist/infrastructure/pi-rpc-process.js");
  const events = [];
  const rpc = new PiRpcProcess(
    "chat-1",
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    (event) => events.push(event),
    () => {},
  );
  await rpc.start();
  child.stdout.emit("data", Buffer.from([
    { type: "extension_ui_request", id: "ui-1", method: "input", title: "One" },
    { type: "extension_ui_request", id: "ui-2", method: "input", title: "Two" },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n"));
  assert.deepEqual(rpc.pendingExtensionUi().map((request) => request.id), ["ui-1", "ui-2"]);

  child.stdin.destroyed = true;
  rpc.cancelPendingExtensionUi("disconnected");

  const resolved = events.filter((event) => event.type === "ui_resolved");
  assert.deepEqual(resolved.map((event) => event.requestId).sort(), ["ui-1", "ui-2"]);
  assert.ok(resolved.every((event) => event.reason === "process_stopped"));
  assert.deepEqual(rpc.pendingExtensionUi(), []);
  const warnings = events.filter((event) => event.type === "notice");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warning");
});

async function createRpc(t, messages = []) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-rpc-message-test-"));
  let child;
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  childProcess.spawn = () => {
    child = createFakeChild();
    child.stdin.write = (line) => {
      const command = JSON.parse(line);
      child.stdin.writes.push(command);
      if (command.type === "get_state") {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({
            type: "response",
            id: command.id,
            command: command.type,
            success: true,
            data: {},
          })}\n`));
        });
      }
      if (command.type === "get_messages") {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({
            type: "response",
            id: command.id,
            command: "get_messages",
            success: true,
            data: { messages },
          })}\n`));
        });
      }
      return true;
    };
    child.stdin.end = () => { child.stdin.destroyed = true; };
    return child;
  };
  syncBuiltinESMExports();
  const { PiRpcProcess } = await import("../../../dist/infrastructure/pi-rpc-process.js");
  const events = [];
  const rpc = new PiRpcProcess(
    "chat-1",
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    (event) => events.push(event),
    () => {},
  );
  await rpc.start();
  const emit = (records) => {
    child.stdout.emit("data", Buffer.from(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`));
  };
  return { child, events, rpc, emit };
}

test("live message_end emits user and clean assistant text while filtering tool artifacts", async (t) => {
  const { events, emit } = await createRpc(t);
  emit([
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "final answer" },
          { type: "toolCall", name: "read" },
        ],
      },
    },
    { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "file body" }] } },
    { type: "message_end", message: { role: "tool", content: "raw" } },
  ]);
  const messages = events.filter((event) => event.type === "message");
  assert.deepEqual(messages.map((event) => event.message.role), ["user", "assistant"]);
  assert.deepEqual(messages.map((event) => event.message.text), ["hello", "final answer"]);
  assert.ok(messages.every((event) => !event.message.text.includes("[tool:")));
});

test("live error stopReason emits an error event independent of text filtering", async (t) => {
  const { events, emit } = await createRpc(t);
  emit([
    {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "toolCall", name: "read" }], stopReason: "error", errorMessage: "provider failed" },
    },
    {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "provider failed" },
    },
  ]);
  const errors = events.filter((event) => event.type === "error");
  assert.equal(errors.length, 2);
  assert.equal(errors[0].message, "provider failed");
  const messages = events.filter((event) => event.type === "message");
  assert.equal(messages.length, 1, "no placeholder message is emitted for tool-only error content");
  assert.equal(messages[0].message.text, "partial");
});

test("live tool events keep card updates and legacy messages() mapping unchanged", async (t) => {
  const history = [
    { role: "assistant", content: [{ type: "text", text: "answer" }, { type: "toolCall", name: "read" }] },
    { role: "toolResult", content: [{ type: "text", text: "body" }] },
  ];
  const { events, emit, rpc } = await createRpc(t, history);
  emit([
    { type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "README.md" } },
    {
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "README.md" },
      partialResult: { content: [{ type: "text", text: "progress" }] },
    },
    {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "done" }] },
      isError: false,
      durationMs: 15,
    },
  ]);
  const tools = events.filter((event) => event.type === "tool");
  assert.equal(tools.length, 3);
  assert.deepEqual(tools.map((event) => event.status), ["running", "running", "done"]);
  assert.equal(tools[0].args, "{\"path\":\"README.md\"}");
  assert.equal(tools[1].output, "progress");
  assert.equal(tools[2].output, "done");
  assert.equal(tools[2].durationMs, 15);

  const legacy = await rpc.messages();
  assert.deepEqual(legacy, [
    { id: "message-0", role: "assistant", text: "answer\n[tool: read]" },
    { id: "message-1", role: "tool", text: "body" },
  ]);
});

function createControllableChild(onCommand) {
  const child = new EventEmitter();
  let closed = false;
  const close = (code) => {
    if (closed) return;
    closed = true;
    child.exitCode = code;
    child.emit("close", code);
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.writes = [];
  child.stdin.write = (line) => {
    const command = JSON.parse(line);
    child.stdin.writes.push(command);
    onCommand?.(command, child);
    return true;
  };
  child.stdin.end = () => {
    child.stdin.destroyed = true;
    setImmediate(() => close(0));
  };
  child.kill = () => {
    setImmediate(() => close(null));
    return true;
  };
  child.exitCode = null;
  child.signalCode = null;
  child.finish = (code = 1) => close(code);
  return child;
}

function sendResponse(child, command, data = {}) {
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "response",
    id: command.id,
    command: command.type,
    success: true,
    data,
  })}\n`));
}

async function createControllableRpc(t, onCommand, log) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-rpc-controllable-test-"));
  let child;
  let spawnCount = 0;
  let exitCount = 0;
  childProcess.spawn = () => {
    spawnCount += 1;
    child = createControllableChild(onCommand);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  const { PiRpcProcess } = await import("../../../dist/infrastructure/pi-rpc-process.js");
  const events = [];
  const emittedTokens = [];
  const rpc = new PiRpcProcess(
    "chat-1",
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    (event, token) => {
      events.push(event);
      emittedTokens.push(token ?? null);
    },
    () => { exitCount += 1; },
    undefined,
    log,
  );
  return {
    rpc,
    events,
    emittedTokens,
    get child() { return child; },
    get spawnCount() { return spawnCount; },
    get exitCount() { return exitCount; },
  };
}

test("start is single-flight and resolves only after get_state readiness", async (t) => {
  let getStateCommand;
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") getStateCommand = command;
  });
  const first = fixture.rpc.start();
  const second = fixture.rpc.start();
  assert.equal(first, second);
  assert.equal(fixture.spawnCount, 1);
  assert.equal(fixture.child.stdin.writes.filter((command) => command.type === "get_state").length, 1);
  let resolved = false;
  void first.then(() => { resolved = true; });
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(resolved, false, "start must wait for get_state readiness");
  assert.ok(getStateCommand, "get_state was written");
  sendResponse(fixture.child, getStateCommand);
  await Promise.all([first, second]);
  assert.equal(resolved, true);
  assert.equal(fixture.spawnCount, 1);
  await fixture.rpc.stop();
});

test("a prompt cancelled pre-dispatch rejects prompt_cancelled without writing prompt RPC", async (t) => {
  let getStateCommand;
  const fixture = await createControllableRpc(t, (command) => {
    if (command.type === "get_state") getStateCommand = command;
  });
  const controller = new AbortController();
  let dispatched = false;
  const pending = fixture.rpc.prompt("never sent", undefined, {
    token: {},
    signal: controller.signal,
    onDispatched: () => { dispatched = true; },
  });
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.ok(getStateCommand, "cold start must send get_state before readiness");
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "prompt_cancelled");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  assert.equal(dispatched, false);
  assert.equal(fixture.child.stdin.writes.some((command) => command.type === "prompt"), false);
  assert.equal(fixture.events.some((event) => event.type === "status" && event.busy), false);
  await fixture.rpc.stop();
});

test("process exit during startup rejects readiness and emits one terminal error", async (t) => {
  const fixture = await createControllableRpc(t, () => {});
  const pending = fixture.rpc.start();
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  fixture.child.finish(1);
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "pi_process_exited");
    assert.equal(error.httpStatus, 502);
    return true;
  });
  assert.equal(fixture.exitCount, 1);
  const errors = fixture.events.filter((event) => event.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Pi exited with code 1/);
  assert.ok(fixture.events.some((event) => event.type === "status" && event.busy === false));
});

test("cancel sends abort without waiting for an abort response and prompt events carry the attempt token", async (t) => {
  let token = null;
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "prompt") sendResponse(child, command, { disposition: "started" });
  });
  await fixture.rpc.start();
  const attemptToken = {};
  token = attemptToken;
  const disposition = await fixture.rpc.prompt("run", undefined, {
    token: attemptToken,
  });
  assert.equal(disposition, "started");
  fixture.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_start" })}\n`));
  const started = await fixture.rpc.cancel();
  assert.equal(started, undefined);
  assert.equal(fixture.child.stdin.writes.some((command) => command.type === "abort"), true);
  fixture.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled", aborted: true })}\n`));
  const statusEvents = fixture.events.filter((event) => event.type === "status");
  assert.equal(statusEvents.length, 2);
  assert.deepEqual(fixture.emittedTokens.filter((_, index) => fixture.events[index].type === "status"), [token, token]);
  await fixture.rpc.stop();
});

test("start sends only get_state and sessionStats parses context usage including null percent", async (t) => {
  let stats = { contextUsage: { tokens: 68000, contextWindow: 200000, percent: 34 } };
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "get_session_stats") sendResponse(child, command, stats);
  });
  await fixture.rpc.start();
  assert.deepEqual(fixture.child.stdin.writes.map((command) => command.type), ["get_state"]);
  assert.deepEqual(await fixture.rpc.sessionStats(), {
    tokens: 68000,
    contextWindow: 200000,
    percent: 34,
  });
  stats = { contextUsage: { tokens: null, contextWindow: 200000, percent: null } };
  assert.deepEqual(await fixture.rpc.sessionStats(), {
    tokens: null,
    contextWindow: 200000,
    percent: null,
  });
  stats = {};
  assert.equal(await fixture.rpc.sessionStats(), null);
  await fixture.rpc.stop();
});

test("compaction events are forwarded and refresh context usage after compaction", async (t) => {
  let statsRequests = 0;
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "get_session_stats") {
      statsRequests += 1;
      sendResponse(child, command, {
        contextUsage: { tokens: null, contextWindow: 200000, percent: null },
      });
    }
  });
  await fixture.rpc.start();
  fixture.child.stdout.emit("data", Buffer.from([
    { type: "compaction_start", reason: "threshold" },
    {
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", tokensBefore: 150000, estimatedTokensAfter: 32000 },
      aborted: false,
      willRetry: false,
    },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n"));
  for (let index = 0; index < 8; index += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  const compactions = fixture.events.filter((event) => event.type === "compaction");
  assert.deepEqual(compactions.map((event) => [event.phase, event.reason, event.aborted]), [
    ["start", "threshold", undefined],
    ["end", "threshold", false],
  ]);
  assert.equal(statsRequests, 1);
  const contexts = fixture.events.filter((event) => event.type === "context");
  assert.deepEqual(contexts, [{
    type: "context",
    chatId: "chat-1",
    tokens: null,
    contextWindow: 200000,
    percent: null,
  }]);
  await fixture.rpc.stop();
});

test("context refresh failure logs a bounded warning without emitting context", async (t) => {
  const logs = [];
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "get_session_stats") {
      child.stdout.emit("data", Buffer.from(`${JSON.stringify({
        type: "response",
        id: command.id,
        command: command.type,
        success: false,
        error: `stats failed ${"e".repeat(1000)}`,
      })}\n`));
    }
  }, (entry) => logs.push(entry));
  await fixture.rpc.start();
  fixture.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`));
  for (let index = 0; index < 8; index += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warning");
  assert.equal(logs[0].event, "chat_context_usage_refresh_failed");
  assert.equal(logs[0].chat_id, "chat-1");
  assert.match(logs[0].message, /stats failed/);
  assert.ok(logs[0].message.length <= 300, "error detail is bounded");
  assert.equal(fixture.events.some((event) => event.type === "context"), false);
  await fixture.rpc.stop();
});

test("context refresh emits null usage when session stats has no context usage", async (t) => {
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "get_session_stats") sendResponse(child, command, {});
  });
  await fixture.rpc.start();
  fixture.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`));
  for (let index = 0; index < 8; index += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(fixture.events.filter((event) => event.type === "context"), [{
    type: "context",
    chatId: "chat-1",
    tokens: null,
    contextWindow: 0,
    percent: null,
  }]);
  await fixture.rpc.stop();
});

test("context refresh failure during normal stop does not log a warning", async (t) => {
  const logs = [];
  let statsCommand;
  const fixture = await createControllableRpc(t, (command, child) => {
    if (command.type === "get_state") sendResponse(child, command);
    if (command.type === "get_session_stats") statsCommand = command;
  }, (entry) => logs.push(entry));
  await fixture.rpc.start();
  fixture.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`));
  for (let index = 0; index < 8 && statsCommand === undefined; index += 1) {
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
  }
  assert.ok(statsCommand, "context refresh issued get_session_stats");
  await fixture.rpc.stop();
  for (let index = 0; index < 8; index += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(logs.length, 0, "normal shutdown suppresses context refresh warnings");
  assert.equal(fixture.events.some((event) => event.type === "context"), false);
});

test("backend clears cached context when a context refresh reports missing usage", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-backend-context-clear-test-"));
  let child;
  let statsMode = "usage";
  childProcess.spawn = () => {
    child = createControllableChild((command, current) => {
      if (command.type === "get_state") sendResponse(current, command);
      if (command.type === "get_messages") sendResponse(current, command, { messages: [] });
      if (command.type !== "get_session_stats") return;
      if (statsMode === "usage") {
        sendResponse(current, command, { contextUsage: { tokens: 68000, contextWindow: 200000, percent: 34 } });
        return;
      }
      if (statsMode === "empty") {
        sendResponse(current, command, {});
        return;
      }
      current.stdout.emit("data", Buffer.from(`${JSON.stringify({
        type: "response",
        id: command.id,
        command: command.type,
        success: false,
        error: "stats failed",
      })}\n`));
    });
    return child;
  };
  syncBuiltinESMExports();
  const { PiRpcBackend } = await import("../../../dist/infrastructure/pi-rpc-backend.js");
  const backend = new PiRpcBackend(
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    () => {},
    { log: () => {} },
  );
  const events = [];
  backend.subscribe((event) => events.push(event));
  t.after(async () => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    await backend.dispose().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await backend.getMessages("chat-1"), []);
  assert.deepEqual(await backend.contextUsage("chat-1"), {
    tokens: 68000,
    contextWindow: 200000,
    percent: 34,
  });
  statsMode = "empty";
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`));
  for (let index = 0; index < 8; index += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(events.filter((event) => event.type === "context"), [{
    type: "context",
    chatId: "chat-1",
    tokens: null,
    contextWindow: 0,
    percent: null,
  }]);
  statsMode = "fail";
  assert.equal(
    await backend.contextUsage("chat-1"),
    null,
    "cached context is cleared so stale usage is not reused when stats fail",
  );
});

test("backend contextUsage logs a bounded warning and keeps cached context when sessionStats fails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-backend-context-test-"));
  let child;
  let statsAvailable = true;
  childProcess.spawn = () => {
    child = createControllableChild((command, current) => {
      if (command.type === "get_state") sendResponse(current, command);
      if (command.type === "get_messages") sendResponse(current, command, { messages: [] });
      if (command.type !== "get_session_stats") return;
      if (statsAvailable) {
        sendResponse(current, command, { contextUsage: { tokens: 68000, contextWindow: 200000, percent: 34 } });
        return;
      }
      current.stdout.emit("data", Buffer.from(`${JSON.stringify({
        type: "response",
        id: command.id,
        command: command.type,
        success: false,
        error: `stats failed ${"e".repeat(1000)}`,
      })}\n`));
    });
    return child;
  };
  syncBuiltinESMExports();
  const logs = [];
  const { PiRpcBackend } = await import("../../../dist/infrastructure/pi-rpc-backend.js");
  const backend = new PiRpcBackend(
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    () => {},
    { log: (entry) => logs.push(entry) },
  );
  t.after(async () => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    await backend.dispose().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await backend.getMessages("chat-1"), []);
  const first = await backend.contextUsage("chat-1");
  assert.deepEqual(first, { tokens: 68000, contextWindow: 200000, percent: 34 });
  statsAvailable = false;
  const second = await backend.contextUsage("chat-1");
  assert.deepEqual(second, first, "cached context remains the fallback");
  const warnings = logs.filter((entry) => entry.level === "warning");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, "chat_context_usage_failed");
  assert.equal(warnings[0].chat_id, "chat-1");
  assert.match(warnings[0].message, /stats failed/);
  assert.ok(warnings[0].message.length <= 300, "error detail is bounded");
});
