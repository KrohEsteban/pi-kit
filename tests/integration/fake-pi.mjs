#!/usr/bin/env node

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const historyPath = process.env.FAKE_PI_HISTORY;
const argsPath = process.env.FAKE_PI_ARGS;
if (argsPath) writeFileSync(argsPath, JSON.stringify(process.argv.slice(2)));
const argsAppend = process.env.FAKE_PI_ARGS_APPEND;
if (argsAppend) appendFileSync(argsAppend, `${JSON.stringify(process.argv.slice(2))}\n`);
const envLog = process.env.FAKE_PI_ENV_LOG;
if (envLog) appendFileSync(envLog, `${JSON.stringify(process.env)}\n`);
const cwdPath = process.env.FAKE_PI_CWD;
if (cwdPath) writeFileSync(cwdPath, process.cwd());

function nextCount(name) {
  const directory = process.env.FAKE_COUNTER_DIR;
  if (!directory) return 1;
  const file = `${directory}/${name}.count`;
  let current = 0;
  try {
    current = Number.parseInt(readFileSync(file, "utf8"), 10) || 0;
  } catch {
    current = 0;
  }
  current += 1;
  writeFileSync(file, String(current));
  return current;
}

if (process.argv.includes("--print")) {
  const roleIndex = process.argv.indexOf("--append-system-prompt");
  const rolePath = roleIndex >= 0 ? process.argv[roleIndex + 1] ?? "" : "";
  if (rolePath.endsWith("developer.md")) {
    if (process.env.FAKE_DELEGATE_HANG === "1") {
      if (process.env.FAKE_DELEGATE_PID_FILE) {
        writeFileSync(process.env.FAKE_DELEGATE_PID_FILE, String(process.pid));
      }
      if (process.env.FAKE_DELEGATE_PID_LOG) {
        appendFileSync(process.env.FAKE_DELEGATE_PID_LOG, `${process.pid}\n`);
      }
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    } else if (process.env.PI_KIT_DEVELOPER_MODE === "1") {
      const count = nextCount("developer-build");
      writeFileSync(
        "delegated-feature.txt",
        process.env.FAKE_COUNTER_DIR ? `built pass ${count}\n` : "built by developer\n",
      );
      process.stdout.write("implemented delegated feature\n");
    } else {
      process.stdout.write("# Plan\n\n1. Implement the change and verify it.\n");
    }
    process.exit(0);
  }
  if (rolePath.endsWith("reviewer.md")) {
    const forced = process.env.FAKE_REVIEW_VERDICT;
    if (forced !== undefined && forced !== "") {
      process.stdout.write(forced);
      process.exit(0);
    }
    const outputsFile = process.env.FAKE_REVIEW_OUTPUTS_FILE;
    if (outputsFile !== undefined && outputsFile !== "") {
      const outputs = JSON.parse(readFileSync(outputsFile, "utf8"));
      const count = nextCount("reviewer");
      const index = Math.min(count - 1, outputs.length - 1);
      process.stdout.write(String(outputs[index] ?? "VERDICT: APPROVE\n"));
      process.exit(0);
    }
    const rejects = Number(process.env.FAKE_REVIEW_REJECTS ?? "0");
    const count = nextCount("reviewer");
    if (count <= rejects) {
      process.stdout.write("VERDICT: REQUEST CHANGES\n\nBlocking: fix the implementation.\n");
    } else {
      process.stdout.write("VERDICT: APPROVE\n\nBlocking findings: none.\n");
    }
    process.exit(0);
  }
  process.stdout.write("fake print output\n");
  process.exit(0);
}

const decoder = new StringDecoder("utf8");
let buffer = "";
let sequence = 0;

function loadHistory() {
  try {
    return JSON.parse(readFileSync(historyPath, "utf8"));
  } catch {
    return [];
  }
}

function saveHistory(history) {
  writeFileSync(historyPath, JSON.stringify(history));
}

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}

function message(role, text) {
  return { role, content: [{ type: "text", text }], timestamp: Date.now() + sequence++ };
}

process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line) continue;
    const command = JSON.parse(line);
    if (command.type === "get_state") {
      response(command, { sessionId: "fake-session", isStreaming: false });
    } else if (command.type === "get_messages") {
      response(command, { messages: loadHistory() });
    } else if (command.type === "get_commands") {
      response(command, {
        commands: [
          { name: "pi-kit", description: "Operate the pi-kit runtime", source: "extension", sourceInfo: {} },
          { name: "pi-kit-status", description: "Show the runtime status", source: "prompt", sourceInfo: {} },
          { name: "skill:architecture", description: "Architecture rules for any stack", source: "skill", sourceInfo: {} },
        ],
      });
    } else if (command.type === "prompt" && command.message.startsWith("/pi-kit")) {
      if (process.env.FAKE_PROMPT_LOG) {
        appendFileSync(process.env.FAKE_PROMPT_LOG, `${JSON.stringify({ message: command.message, images: 0 })}\n`);
      }
      response(command, { disposition: "handled" });
      write({
        type: "extension_ui_request",
        id: "ui-notify-1",
        method: "notify",
        message: "pi-kit doctor: ok",
        notifyType: "info",
      });
    } else if (command.type === "prompt") {
      const history = loadHistory();
      const user = message("user", command.message);
      const assistant = message("assistant", `Fake response \u2028 ${history.length / 2 + 1}`);
      history.push(user, assistant);
      saveHistory(history);
      if (process.env.FAKE_PROMPT_LOG) {
        appendFileSync(
          process.env.FAKE_PROMPT_LOG,
          `${JSON.stringify({ message: command.message, images: Array.isArray(command.images) ? command.images.length : 0 })}\n`,
        );
      }
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Pensando..." } });
      write({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "README.md" } });
      write({
        type: "tool_execution_update",
        toolCallId: "tool-1",
        toolName: "read",
        args: { path: "README.md" },
        partialResult: { content: [{ type: "text", text: "tool progress" }], details: {} },
      });
      write({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", result: { content: [{ type: "text", text: "tool result" }] }, isError: false, durationMs: 12 });
      write({ type: "message_end", message: user });
      write({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Fake response" } });
      write({ type: "message_end", message: assistant });
      write({ type: "agent_settled", aborted: false });
    } else if (command.type === "abort") {
      response(command);
      write({ type: "agent_settled", aborted: true });
    } else {
      response(command);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
