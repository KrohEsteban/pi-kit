import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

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

function liveTranscriptScript() {
  return [
    { emit: { type: "agent_start" } },
    {
      emit: {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "run live transcript" }] },
      },
    },
    {
      emit: {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Analyzing the tools" },
      },
    },
    {
      emit: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Internal thought" },
            { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
          ],
        },
      },
    },
    {
      emit: {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "read",
        args: { path: "README.md" },
      },
    },
    {
      emit: {
        type: "tool_execution_update",
        toolCallId: "call-1",
        toolName: "read",
        args: { path: "README.md" },
        partialResult: { content: [{ type: "text", text: "reading" }] },
      },
    },
    {
      emit: {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "read",
        result: { content: [{ type: "text", text: "README content" }] },
        isError: false,
        durationMs: 10,
      },
    },
    {
      emit: {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          content: [{ type: "text", text: "README content" }],
          isError: false,
        },
      },
    },
    {
      emit: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "false" } }],
        },
      },
    },
    {
      emit: {
        type: "tool_execution_start",
        toolCallId: "call-2",
        toolName: "bash",
        args: { command: "false" },
      },
    },
    {
      emit: {
        type: "tool_execution_end",
        toolCallId: "call-2",
        toolName: "bash",
        result: { content: [{ type: "text", text: "failed output" }] },
        isError: true,
      },
    },
    {
      emit: {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "call-2",
          content: [{ type: "text", text: "failed output" }],
          isError: true,
        },
      },
    },
    {
      emit: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "provider failed",
        },
      },
    },
    {
      emit: {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
      },
    },
    { emit: { type: "agent_settled", aborted: false } },
  ];
}

async function startEngine(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-live-transcript-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const promptLog = join(root, "prompts.jsonl");
  const pidLog = join(root, "pids.log");
  const scriptPath = join(root, "chat-script.json");
  mkdirSync(bin, { recursive: true });
  writeFileSync(history, "[]\n");
  writeFileSync(promptLog, "");
  writeFileSync(pidLog, "");
  writeFileSync(scriptPath, `${JSON.stringify(liveTranscriptScript(), null, 2)}\n`);
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), join(bin, "fake-pi.mjs"));
  const wrapper = join(bin, "pi");
  writeFileSync(
    wrapper,
    `#!/bin/sh\necho $$ >> "$FAKE_PI_PID_LOG"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, "fake-pi.mjs"))} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const port = 24_000 + Math.floor(Math.random() * 4_000);
  const token = "t".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_HISTORY: history,
      FAKE_PI_PID_LOG: pidLog,
      FAKE_PROMPT_LOG: promptLog,
      FAKE_CHAT_SCRIPT: scriptPath,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolvePromise) => child.once("close", resolvePromise)),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    if (existsSync(pidLog)) {
      for (const line of readFileSync(pidLog, "utf8").split("\n")) {
        const pid = Number.parseInt(line.trim(), 10);
        if (Number.isInteger(pid) && pid > 1) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  return {
    root,
    home,
    baseUrl,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  };
}

test("live transcript filters tool artifacts from events and memory while preserving structured history parity", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home } = engine;
  const created = await (await fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: "{}",
  })).json();
  const chatId = created.session.id;

  const eventResponse = await fetch(`${baseUrl}/v1/events`, { headers });
  const reader = eventResponse.body.getReader();
  let sseText = "";
  const streamDone = (async () => {
    const decoder = new TextDecoder();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (sseText.includes('"type":"error"') && sseText.includes('"busy":false')) break;
    }
  })();

  const promptResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "run live transcript" }),
  });
  assert.equal(promptResponse.status, 202);
  await streamDone;
  await reader.cancel();

  const events = sseText
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)));
  const liveMessages = events.filter((event) => event.type === "message");
  assert.deepEqual(liveMessages.map((event) => event.message.role), ["user", "assistant"]);
  assert.deepEqual(liveMessages.map((event) => event.message.text), ["run live transcript", "final answer"]);
  assert.ok(liveMessages.every((event) => event.message.role !== "tool"));
  assert.ok(liveMessages.every((event) => !event.message.text.includes("[tool:")));

  const thinkingEvents = events.filter((event) => event.type === "thinking");
  assert.equal(thinkingEvents.length, 1);
  assert.equal(thinkingEvents[0].text, "Analyzing the tools");

  const toolEvents = events.filter((event) => event.type === "tool");
  assert.deepEqual(
    toolEvents.map((event) => `${event.toolCallId}:${event.name}:${event.status}`),
    [
      "call-1:read:running",
      "call-1:read:running",
      "call-1:read:done",
      "call-2:bash:running",
      "call-2:bash:error",
    ],
  );
  assert.equal(toolEvents[0].args, "{\"path\":\"README.md\"}");
  assert.equal(toolEvents[1].output, "reading");
  assert.equal(toolEvents[2].output, "README content");
  assert.equal(toolEvents[4].output, "failed output");

  const errorEvents = events.filter((event) => event.type === "error");
  assert.equal(errorEvents.length, 1);
  assert.equal(errorEvents[0].message, "provider failed");
  assert.ok(events.some((event) => event.type === "status" && event.busy === false));

  const historyFile = join(home, "memory", "history.jsonl");
  const records = await waitFor(() => {
    if (!existsSync(historyFile)) return null;
    const lines = readFileSync(historyFile, "utf8").trim().split("\n").filter(Boolean);
    return lines.length >= 2 ? lines.map((line) => JSON.parse(line)) : null;
  }, "memory history records");
  assert.deepEqual(records.map((record) => record.role), ["user", "assistant"]);
  assert.deepEqual(records.map((record) => record.text), ["run live transcript", "final answer"]);

  const structuredResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}?limit=30`, { headers });
  assert.equal(structuredResponse.status, 200);
  const structuredBody = await structuredResponse.json();
  const entries = structuredBody.history.entries;
  assert.deepEqual(
    entries.map((entry) => {
      if (entry.type === "tool") return `tool:${entry.toolCallId}:${entry.status}`;
      if (entry.type === "message") return `message:${entry.role}:${entry.text}`;
      return entry.type === "thinking" ? `thinking:${entry.text}` : entry.type;
    }),
    [
      "message:user:run live transcript",
      "thinking:Internal thought",
      "tool:call-1:done",
      "tool:call-2:error",
      "message:assistant:final answer",
    ],
  );
  assert.equal(entries.find((entry) => entry.type === "tool" && entry.toolCallId === "call-1").output, "README content");
  assert.equal(entries.find((entry) => entry.type === "tool" && entry.toolCallId === "call-2").output, "failed output");
  assert.deepEqual(
    entries
      .filter((entry) => entry.type === "message")
      .map((entry) => ({ role: entry.role, text: entry.text })),
    liveMessages.map((event) => ({ role: event.message.role, text: event.message.text })),
  );

  const legacyResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers });
  assert.equal(legacyResponse.status, 200);
  const legacyBody = await legacyResponse.json();
  assert.deepEqual(
    legacyBody.messages.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "tool", "assistant"],
  );
  assert.ok(legacyBody.messages.some((message) => message.role === "tool"));
  assert.ok(legacyBody.messages.some((message) => message.text.includes("[tool: read]")));
  assert.equal(legacyBody.messages.at(-1).text, "final answer");
});
