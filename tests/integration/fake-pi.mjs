#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const argv = process.argv.slice(2);
const noExtensions = argv.includes("--no-extensions");
const noSkills = argv.includes("--no-skills");
const noPromptTemplates = argv.includes("--no-prompt-templates");
const historyPath = process.env.FAKE_PI_HISTORY;
const argsPath = process.env.FAKE_PI_ARGS;
if (argsPath) writeFileSync(argsPath, JSON.stringify(argv));
const argsAppend = process.env.FAKE_PI_ARGS_APPEND;
if (argsAppend) appendFileSync(argsAppend, `${JSON.stringify(argv)}\n`);
const envLog = process.env.FAKE_PI_ENV_LOG;
if (envLog) appendFileSync(envLog, `${JSON.stringify(process.env)}\n`);
const cwdPath = process.env.FAKE_PI_CWD;
if (cwdPath) writeFileSync(cwdPath, process.cwd());
const commandLog = process.env.FAKE_PI_COMMAND_LOG;
function logCommand(command) {
  if (commandLog) appendFileSync(commandLog, `${JSON.stringify(command)}\n`);
}

const contextWindow = (() => {
  const value = Number(process.env.FAKE_PI_CONTEXT_WINDOW ?? "200000");
  return Number.isFinite(value) && value > 0 ? value : 200000;
})();

function configuredContextUsage() {
  const rawPercent = process.env.FAKE_PI_CONTEXT_PERCENT;
  if (rawPercent === "null") return { tokens: null, contextWindow, percent: null };
  const percent = rawPercent !== undefined && Number.isFinite(Number(rawPercent)) ? Number(rawPercent) : 34;
  const rawTokens = process.env.FAKE_PI_CONTEXT_TOKENS;
  const tokens = rawTokens !== undefined && Number.isFinite(Number(rawTokens))
    ? Number(rawTokens)
    : Math.round(contextWindow * percent / 100);
  return { tokens, contextWindow, percent };
}

let contextUsage = configuredContextUsage();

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

function appendPaths() {
  const paths = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--append-system-prompt") paths.push(argv[index + 1] ?? "");
  }
  return paths;
}

const rolePath = appendPaths().find((path) => /\/(developer|reviewer|dream)\.md$/.test(path)) ?? "";
const roleName = rolePath.endsWith("developer.md")
  ? "developer"
  : rolePath.endsWith("reviewer.md")
    ? "reviewer"
    : rolePath.endsWith("dream.md")
      ? "dream"
      : null;

const hangEnabled = process.env.FAKE_ROLE_HANG === "1"
  || (roleName === "developer" && process.env.FAKE_DELEGATE_HANG === "1");
const hangAfterSettleEnabled = process.env.FAKE_ROLE_HANG_AFTER_SETTLE === "1";
const keepAliveOnStdinEnd = (hangEnabled && process.env.FAKE_ROLE_HANG_KEEPALIVE === "1")
  || hangAfterSettleEnabled;

if (process.env.FAKE_ROLE_PID_FILE) {
  writeFileSync(process.env.FAKE_ROLE_PID_FILE, String(process.pid));
}

if (hangEnabled) {
  if (process.env.FAKE_DELEGATE_PID_FILE) {
    writeFileSync(process.env.FAKE_DELEGATE_PID_FILE, String(process.pid));
  }
  if (process.env.FAKE_DELEGATE_PID_LOG) {
    appendFileSync(process.env.FAKE_DELEGATE_PID_LOG, `${process.pid}\n`);
  }
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
if (hangAfterSettleEnabled) {
  if (process.env.FAKE_ROLE_HANG_AFTER_SETTLE_IGNORE_SIGTERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setInterval(() => {}, 1000);
}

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

const sessionDirIndex = argv.indexOf("--session-dir");
const sessionIdIndex = argv.indexOf("--session-id");
const sessionDir = sessionDirIndex >= 0 && typeof argv[sessionDirIndex + 1] === "string" && argv[sessionDirIndex + 1].length > 0
  ? argv[sessionDirIndex + 1]
  : null;
const sessionId = sessionIdIndex >= 0 && typeof argv[sessionIdIndex + 1] === "string" && argv[sessionIdIndex + 1].length > 0
  ? argv[sessionIdIndex + 1]
  : null;
function roleSessionFile(directory, id) {
  try {
    for (const name of readdirSync(directory)) {
      if (name.endsWith(`_${id}.jsonl`)) return join(directory, name);
    }
  } catch {
    // The session directory is created on demand below.
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(directory, `${timestamp}_${id}.jsonl`);
}

const sessionFile = sessionDir !== null && sessionId !== null
  ? (roleName !== null ? roleSessionFile(sessionDir, sessionId) : join(sessionDir, `${sessionId}.jsonl`))
  : null;

function readSessionRecords() {
  if (sessionFile === null || !existsSync(sessionFile)) return [];
  const raw = readFileSync(sessionFile, "utf8");
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) records.push(parsed);
    } catch {
      // Skip incomplete or malformed lines while another writer appends.
    }
  }
  return records;
}

function sessionHeader() {
  return {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  };
}

function writeSessionHeaderIfNeeded() {
  if (sessionFile === null || sessionDir === null) return;
  mkdirSync(sessionDir, { recursive: true });
  if (existsSync(sessionFile)) {
    try {
      if (readFileSync(sessionFile, "utf8").trim().length > 0) return;
    } catch {
      // Rewrite an unreadable/empty file below.
    }
  }
  writeFileSync(sessionFile, `${JSON.stringify(sessionHeader())}\n`);
}

function appendSessionMessage(message, options = {}) {
  if (sessionFile === null) return;
  writeSessionHeaderIfNeeded();
  const records = readSessionRecords();
  if (options.dedupeLastUser === true && message.role === "user") {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (record.type === "session") break;
      if (record.type !== "message") continue;
      const lastMessage = record.message;
      if (
        typeof lastMessage === "object"
        && lastMessage !== null
        && lastMessage.role === "user"
        && JSON.stringify(lastMessage.content) === JSON.stringify(message.content)
      ) {
        return;
      }
      break;
    }
  }
  const parentId = (() => {
    let leaf = null;
    for (const record of records) {
      if (record.type !== "session" && typeof record.id === "string" && record.id.length > 0) leaf = record.id;
    }
    return leaf;
  })();
  const storedMessage = {
    ...message,
    timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
  };
  const entry = {
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId,
    timestamp: new Date().toISOString(),
    message: storedMessage,
  };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}

function appendSessionCompaction(summary, tokensBefore) {
  if (sessionFile === null) return;
  writeSessionHeaderIfNeeded();
  const records = readSessionRecords();
  let parentId = null;
  for (const record of records) {
    if (record.type !== "session" && typeof record.id === "string" && record.id.length > 0) parentId = record.id;
  }
  const entry = {
    type: "compaction",
    id: randomUUID().slice(0, 8),
    parentId,
    timestamp: new Date().toISOString(),
    summary,
    firstKeptEntryId: parentId,
    tokensBefore,
  };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}

function emitCompaction(reason) {
  const summary = "Fake compaction summary";
  const tokensBefore = contextUsage.tokens ?? 68000;
  write({ type: "compaction_start", reason });
  appendSessionCompaction(summary, tokensBefore);
  contextUsage = { tokens: null, contextWindow, percent: null };
  write({
    type: "compaction_end",
    reason,
    result: {
      summary,
      firstKeptEntryId: "fake-kept",
      tokensBefore,
      estimatedTokensAfter: 12000,
      details: {},
    },
    aborted: false,
    willRetry: false,
  });
}

function promptMessage(command) {
  const content = [];
  if (typeof command.message === "string" && command.message.length > 0) {
    content.push({ type: "text", text: command.message });
  }
  if (Array.isArray(command.images)) {
    for (const image of command.images) {
      if (
        typeof image === "object"
        && image !== null
        && typeof image.data === "string"
        && typeof image.mimeType === "string"
      ) {
        content.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }
    }
  }
  if (content.length === 0) {
    content.push({ type: "text", text: typeof command.message === "string" ? command.message : "" });
  }
  return { role: "user", content, timestamp: Date.now() };
}

function materializeSessionFromHistory() {
  if (sessionFile === null || sessionDir === null) return;
  if (existsSync(sessionFile)) {
    try {
      if (readFileSync(sessionFile, "utf8").trim().length > 0) return;
    } catch {
      return;
    }
  }
  const history = loadHistory();
  if (!Array.isArray(history) || history.length === 0) return;
  mkdirSync(sessionDir, { recursive: true });
  const records = [sessionHeader()];
  let parentId = null;
  for (const message of history) {
    if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
    const id = randomUUID().slice(0, 8);
    records.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: {
        ...message,
        timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
      },
    });
    parentId = id;
  }
  writeFileSync(sessionFile, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function response(command, data = null) {
  write({ type: "response", id: command.id, command: command.type, success: true, data });
}

function message(role, text) {
  return { role, content: [{ type: "text", text }], timestamp: Date.now() };
}

materializeSessionFromHistory();

function roleOutput(commandMessage) {
  if (process.env.FAKE_ROLE_OUTPUT !== undefined) return process.env.FAKE_ROLE_OUTPUT;
  if (roleName === "developer") {
    const count = nextCount("developer");
    if (process.env.FAKE_DRIFT_FILES === undefined) {
      writeFileSync(
        "delegated-feature.txt",
        process.env.FAKE_COUNTER_DIR ? `built pass ${count}\n` : "built by developer\n",
      );
      if (process.env.FAKE_DELEGATION_COMMIT_BUILDS === "1") {
        try {
          execFileSync("git", ["add", "--", "delegated-feature.txt"], { cwd: process.cwd(), stdio: "ignore" });
          execFileSync("git", ["commit", "-m", `fake build commit ${count}`], { cwd: process.cwd(), stdio: "ignore" });
        } catch {
          // Tests without a git identity can still exercise build output.
        }
      }
    }
    return "implemented delegated feature";
  }
  if (roleName === "reviewer") {
    const forced = process.env.FAKE_REVIEW_VERDICT;
    if (forced !== undefined && forced !== "") return forced;
    const outputsFile = process.env.FAKE_REVIEW_OUTPUTS_FILE;
    if (outputsFile !== undefined && outputsFile !== "") {
      const outputs = JSON.parse(readFileSync(outputsFile, "utf8"));
      const count = nextCount("reviewer");
      const index = Math.min(count - 1, outputs.length - 1);
      return String(outputs[index] ?? "VERDICT: APPROVE\n");
    }
    const rejects = Number(process.env.FAKE_REVIEW_REJECTS ?? "0");
    const count = nextCount("reviewer");
    if (count <= rejects) return "VERDICT: REQUEST CHANGES\n\n## Findings\n- fix the implementation.\n";
    return "VERDICT: APPROVE\nSCOPE: OK\n\n## Findings\nNone.\n\n## Notes\nNone.\n";
  }
  if (roleName === "dream") {
    if (process.env.FAKE_DREAM_WRITE_PATH) {
      writeFileSync(process.env.FAKE_DREAM_WRITE_PATH, process.env.FAKE_DREAM_WRITE_CONTENT ?? "");
    }
    return process.env.FAKE_DREAM_OUTPUT ?? "fake dream ok";
  }
  return `fake ${commandMessage}`;
}

function appendPromptLog(record) {
  if (process.env.FAKE_PROMPT_LOG) {
    appendFileSync(process.env.FAKE_PROMPT_LOG, `${JSON.stringify(record)}\n`);
  }
}

let pendingUi = null;
const pendingChatUi = new Map();
let steerReceived = false;
const steerWaiters = [];

function waitForSteerOrDelay(ms) {
  if (process.env.FAKE_DRIFT_IGNORE_STEER === "1") {
    return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  }
  if (steerReceived) return Promise.resolve("steer");
  return new Promise((resolvePromise) => {
    let timer;
    const waiter = (value) => {
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(value);
    };
    steerWaiters.push(waiter);
    if (ms <= 0) {
      timer = setTimeout(() => waiter("delay"), 0);
    } else {
      timer = setTimeout(() => waiter("delay"), ms);
    }
  });
}

function createDriftFiles() {
  const total = Number(process.env.FAKE_DRIFT_FILES ?? "0");
  if (!Number.isFinite(total) || total <= 0) return;
  const commits = Math.min(total, Number(process.env.FAKE_DRIFT_COMMITS ?? "0") || 0);
  const driftDirectory = join(process.cwd(), "drift-files");
  const stagingDirectory = mkdtempSync(join(dirname(process.cwd()), ".drift-stage-"));
  const committed = [];
  try {
    for (let index = 0; index < total; index += 1) {
      const name = `drift-file-${index + 1}.txt`;
      writeFileSync(join(stagingDirectory, name), `drift ${index + 1}\n`);
      if (index < commits) committed.push(join("drift-files", name));
    }
    rmSync(driftDirectory, { recursive: true, force: true });
    renameSync(stagingDirectory, driftDirectory);
  } catch (error) {
    rmSync(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
  if (committed.length > 0) {
    try {
      execFileSync("git", ["add", "--", ...committed], { cwd: process.cwd(), stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "fake drift commit"], { cwd: process.cwd(), stdio: "ignore" });
    } catch {
      // Tests that do not set up a git identity must still be able to run.
    }
  }
}

function handleRoleSteer(command) {
  if (process.env.FAKE_STEER_LOG) {
    appendFileSync(process.env.FAKE_STEER_LOG, `${JSON.stringify({ id: command.id, message: command.message })}\n`);
  }
  if (process.env.FAKE_STEER_REJECT === "1") {
    write({ type: "response", id: command.id, command: "steer", success: false, error: "steer rejected by fake" });
    return;
  }
  response(command, { disposition: "queued" });
  steerReceived = true;
  for (const waiter of steerWaiters.splice(0)) waiter("steer");
}

function roleToolEvent() {
  if (roleName === "developer") {
    return { toolName: "write", args: { path: "delegated-feature.txt" } };
  }
  if (roleName === "reviewer") {
    return { toolName: "read", args: { path: "README.md" } };
  }
  if (roleName === "dream") {
    return { toolName: "read", args: { path: "memory/MEMORY.md" } };
  }
  return { toolName: "read", args: { path: "README.md" } };
}

function emitPartial(text) {
  write({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  write({ type: "message_end", message: message("assistant", text) });
}

async function handleRolePrompt(command) {
  appendPromptLog({ role: roleName, message: command.message, images: 0 });
  appendSessionMessage(promptMessage(command));
  if (process.env.FAKE_ROLE_MODE_FILE) {
    writeFileSync(process.env.FAKE_ROLE_MODE_FILE, "mode fixture\n", { mode: 0o640 });
  }
  response(command, { disposition: "started" });
  write({ type: "agent_start" });

  const partial = process.env.FAKE_ROLE_PARTIAL_OUTPUT;
  if (hangEnabled) {
    if (partial !== undefined && partial !== "") emitPartial(partial);
    if (process.env.FAKE_ROLE_HANG_READY_FILE) {
      writeFileSync(process.env.FAKE_ROLE_HANG_READY_FILE, String(process.pid));
    }
    return;
  }

  createDriftFiles();
  let output = roleOutput(command.message);
  const tool = roleToolEvent();
  write({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Thinking..." } });
  write({ type: "tool_execution_start", toolCallId: "role-tool-1", toolName: tool.toolName, args: tool.args });
  const preview = partial ?? output.slice(0, Math.min(output.length, 64));
  if (preview.length > 0) {
    write({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: preview } });
  }

  if (process.env.FAKE_ROLE_UI_REQUEST === "1") {
    const requestId = "fake-dialog-1";
    const uiPromise = new Promise((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise({ timeout: true }), 10_000);
      pendingUi = {
        id: requestId,
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
      };
    });
    write({
      type: "extension_ui_request",
      id: requestId,
      method: "select",
      title: "Fake dialog",
      options: ["yes", "no"],
    });
    await uiPromise;
  }

  const delayMs = Number(process.env.FAKE_ROLE_DELAY_MS ?? "0");
  if (Number.isFinite(delayMs) && delayMs > 0) {
    const outcome = await waitForSteerOrDelay(delayMs);
    if (outcome === "steer") {
      output = process.env.FAKE_STEER_OUTPUT ?? "wrapped up after scope steer";
    }
  } else if (steerReceived && process.env.FAKE_DRIFT_IGNORE_STEER !== "1") {
    output = process.env.FAKE_STEER_OUTPUT ?? "wrapped up after scope steer";
  }

  if (roleName === "developer" && process.env.FAKE_BUILD_EXTRA_FILE) {
    writeFileSync(process.env.FAKE_BUILD_EXTRA_FILE, "created during build\n");
  }

  write({
    type: "tool_execution_update",
    toolCallId: "role-tool-1",
    toolName: tool.toolName,
    args: tool.args,
    partialResult: { content: [{ type: "text", text: "working" }], details: {} },
  });
  write({
    type: "tool_execution_end",
    toolCallId: "role-tool-1",
    toolName: tool.toolName,
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
    durationMs: 5,
  });
  appendSessionMessage(message("assistant", output));
  write({ type: "message_end", message: message("assistant", output) });

  const exitCode = Number(process.env.FAKE_ROLE_EXIT_CODE ?? "0");
  if (Number.isFinite(exitCode) && exitCode !== 0) {
    if (process.env.FAKE_ROLE_STDERR) process.stderr.write(`${process.env.FAKE_ROLE_STDERR}\n`);
    setTimeout(() => process.exit(exitCode), 20);
    return;
  }
  write({ type: "agent_settled", aborted: false });
}

const decoder = new StringDecoder("utf8");
let buffer = "";
let sequence = 0;

function loadChatUiScript() {
  const scriptPath = process.env.FAKE_PI_UI_SCRIPT;
  if (!scriptPath) return [];
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function chatSessionArg() {
  const index = argv.indexOf("--session-id");
  return index >= 0 && typeof argv[index + 1] === "string" ? argv[index + 1] : "chat";
}

function requestChatUi(entry, index) {
  const sessionId = chatSessionArg();
  const rawId = typeof entry.id === "string" && entry.id.length > 0
    ? entry.id.replaceAll("{chat}", sessionId)
    : `chat-ui-${sessionId}-${index + 1}`;
  const id = rawId;
  return new Promise((resolvePromise) => {
    const waitMs = Number(process.env.FAKE_PI_UI_WAIT_MS ?? "20000");
    const timer = setTimeout(() => {
      pendingChatUi.delete(id);
      resolvePromise({ timeout: true });
    }, Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 20_000);
    pendingChatUi.set(id, (command) => {
      clearTimeout(timer);
      pendingChatUi.delete(id);
      resolvePromise(command);
    });
    const record = { type: "extension_ui_request", id, method: entry.method, title: entry.title };
    for (const key of ["options", "message", "placeholder", "prefill", "timeout"]) {
      if (entry[key] !== undefined) record[key] = entry[key];
    }
    write(record);
    if (typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode)) {
      setTimeout(() => process.exit(entry.exitCode), 50);
    }
  });
}

function parsePromptFailure(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "object") {
    const record = raw;
    const message = typeof record.message === "string" && record.message.length > 0
      ? record.message
      : (typeof record.code === "string" && record.code.length > 0 ? record.code : "Prompt failed");
    const code = typeof record.code === "string" && record.code.length > 0 ? record.code : "prompt_failed";
    return { code, message };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed;
        const code = typeof record.code === "string" && record.code.length > 0 ? record.code : "prompt_failed";
        const message = typeof record.message === "string" && record.message.length > 0
          ? record.message
          : code;
        return { code, message };
      }
    } catch {
      // Treat a plain string as the failure message.
    }
    return { code: "prompt_failed", message: raw };
  }
  return { code: "prompt_failed", message: "Prompt failed" };
}

function promptFailureFromEnv() {
  return parsePromptFailure(process.env.FAKE_PROMPT_FAILURE);
}

function promptDelayMsFromEnv() {
  const ms = Number(process.env.FAKE_PROMPT_DELAY_MS ?? "0");
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function promptDispositionFromEnv() {
  const value = process.env.FAKE_PROMPT_DISPOSITION;
  return value === "handled" || value === "queued" || value === "started" ? value : "started";
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sendPromptFailure(command, failure) {
  write({
    type: "response",
    id: command.id,
    command: "prompt",
    success: false,
    code: failure.code,
    error: failure.message,
  });
}

function logPrompt(command) {
  if (process.env.FAKE_PROMPT_LOG) {
    appendFileSync(
      process.env.FAKE_PROMPT_LOG,
      `${JSON.stringify({ message: command.message, images: Array.isArray(command.images) ? command.images.length : 0 })}\n`,
    );
  }
}

async function handleChatPrompt(command) {
  const script = loadChatScript();
  if (script !== null) {
    await handleScriptedChatPrompt(command, script);
    return;
  }
  const failure = promptFailureFromEnv();
  if (failure !== null) {
    logPrompt(command);
    sendPromptFailure(command, failure);
    return;
  }
  const disposition = promptDispositionFromEnv();
  if (disposition === "handled") {
    logPrompt(command);
    response(command, { disposition: "handled" });
    return;
  }
  const history = loadHistory();
  const user = promptMessage(command);
  const assistant = message("assistant", `Fake response \u2028 ${history.length / 2 + 1}`);
  history.push(user, assistant);
  saveHistory(history);
  appendSessionMessage(user);
  appendSessionMessage(assistant);
  logPrompt(command);
  const responseDelayMs = promptDelayMsFromEnv();
  if (responseDelayMs > 0) await sleep(responseDelayMs);
  response(command, { disposition: disposition === "queued" ? "queued" : "started" });
  write({ type: "agent_start" });
  const uiScript = loadChatUiScript();
  for (const [index, entry] of uiScript.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    await requestChatUi(entry, index);
  }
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
  contextUsage = configuredContextUsage();
  write({ type: "agent_settled", aborted: false });
}

function loadChatScript() {
  const scriptPath = process.env.FAKE_CHAT_SCRIPT;
  if (!scriptPath) return null;
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, "utf8"));
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

let activeScriptRun = null;

function appendAbortLog(record) {
  if (process.env.FAKE_PI_ABORT_LOG) {
    appendFileSync(process.env.FAKE_PI_ABORT_LOG, `${JSON.stringify(record)}\n`);
  }
}

function waitForRunEvent(run, ms) {
  return new Promise((resolvePromise) => {
    let timer;
    const wake = () => {
      if (timer !== undefined) clearTimeout(timer);
      run.waiters.delete(wake);
      resolvePromise();
    };
    run.waiters.add(wake);
    timer = setTimeout(wake, ms);
  });
}

async function waitForScriptRelease(run, name) {
  const releaseDir = process.env.FAKE_CHAT_RELEASE_DIR;
  const releasePath = releaseDir ? join(releaseDir, `${name}.release`) : null;
  while (!run.aborted) {
    if (releasePath !== null && existsSync(releasePath)) return;
    await waitForRunEvent(run, 25);
  }
}

function waitForScriptAbort(run) {
  if (run.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const wake = () => {
      run.waiters.delete(wake);
      resolvePromise();
    };
    run.waiters.add(wake);
  });
}

function appendScriptHistory(entry) {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
  const role = typeof entry.role === "string" && entry.role.length > 0 ? entry.role : "user";
  const text = typeof entry.text === "string" ? entry.text : "";
  const history = loadHistory();
  const stored = { role, content: [{ type: "text", text }], timestamp: Date.now() };
  history.push(stored);
  saveHistory(history);
  appendSessionMessage(stored);
}

function emitScriptStep(run, record) {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return;
  if (
    record.type === "message_end"
    && typeof record.message === "object"
    && record.message !== null
    && !Array.isArray(record.message)
  ) {
    appendSessionMessage(record.message, { dedupeLastUser: true });
  }
  write(record);
  if (record.type === "agent_settled") run.settled = true;
}

async function waitForScriptDelay(run, ms) {
  const deadline = Date.now() + ms;
  while (!run.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await waitForRunEvent(run, remaining);
  }
}

function isPromptResponseDirective(step) {
  if (typeof step !== "object" || step === null || Array.isArray(step)) return false;
  return Object.hasOwn(step, "holdPromptResponse")
    || Object.hasOwn(step, "delayPromptResponseMs")
    || Object.hasOwn(step, "failPrompt")
    || Object.hasOwn(step, "promptDisposition");
}

async function handleScriptedChatPrompt(command, script) {
  logPrompt(command);
  const run = {
    aborted: false,
    settled: false,
    waiters: new Set(),
    pendingPromptId: command.id,
    responded: false,
  };
  activeScriptRun = run;
  let index = 0;
  let disposition = "started";
  let failure = null;
  try {
    while (index < script.length && isPromptResponseDirective(script[index])) {
      const step = script[index];
      index += 1;
      if (Object.hasOwn(step, "holdPromptResponse")) {
        const name = typeof step.holdPromptResponse === "string" && step.holdPromptResponse.length > 0
          ? step.holdPromptResponse
          : "prompt-response";
        await waitForScriptRelease(run, name);
      }
      if (typeof step.delayPromptResponseMs === "number" && Number.isFinite(step.delayPromptResponseMs) && step.delayPromptResponseMs > 0) {
        await waitForScriptDelay(run, step.delayPromptResponseMs);
      }
      if (Object.hasOwn(step, "failPrompt")) {
        failure = parsePromptFailure(step.failPrompt) ?? { code: "prompt_failed", message: "Prompt failed" };
      }
      if (Object.hasOwn(step, "promptDisposition")) {
        const value = step.promptDisposition;
        if (value === "handled" || value === "queued" || value === "started") disposition = value;
      }
      if (run.aborted) break;
    }
    if (run.aborted) {
      if (!run.responded) {
        run.responded = true;
        run.pendingPromptId = null;
        sendPromptFailure(command, { code: "prompt_cancelled", message: "Prompt cancelled" });
      }
      return;
    }
    if (failure !== null) {
      run.responded = true;
      run.pendingPromptId = null;
      sendPromptFailure(command, failure);
      return;
    }
    if (disposition !== "handled") appendSessionMessage(promptMessage(command));
    run.responded = true;
    run.pendingPromptId = null;
    response(command, { disposition });
    if (disposition === "handled") {
      run.settled = true;
      return;
    }
    for (; index < script.length; index += 1) {
      const step = script[index];
      if (run.aborted) break;
      if (isPromptResponseDirective(step)) continue;
      if (typeof step !== "object" || step === null || Array.isArray(step)) continue;
      if (Object.hasOwn(step, "emit")) {
        emitScriptStep(run, step.emit);
      } else if (Object.hasOwn(step, "appendHistory")) {
        appendScriptHistory(step.appendHistory);
      } else if (Object.hasOwn(step, "waitForRelease") && typeof step.waitForRelease === "string") {
        await waitForScriptRelease(run, step.waitForRelease);
      } else if (Object.hasOwn(step, "waitForAbort")) {
        await waitForScriptAbort(run);
      }
    }
  } finally {
    if (activeScriptRun === run) activeScriptRun = null;
  }
}

function abortActiveScriptRun() {
  const run = activeScriptRun;
  if (run === null) return false;
  run.aborted = true;
  if (!run.responded && typeof run.pendingPromptId === "string") {
    const promptId = run.pendingPromptId;
    run.responded = true;
    run.pendingPromptId = null;
    sendPromptFailure({ id: promptId }, { code: "prompt_cancelled", message: "Prompt cancelled" });
  }
  for (const wake of [...run.waiters]) wake();
  run.waiters.clear();
  const emittedSettlement = !run.settled;
  if (emittedSettlement) {
    run.settled = true;
    write({ type: "agent_settled", aborted: true });
  }
  appendAbortLog({ type: "abort", aborted: true, emittedSettlement });
  return true;
}

function handleChatCommand(command) {
  logCommand(command);
  if (command.type === "get_state") {
    response(command, { sessionId: "fake-session", isStreaming: false });
  } else if (command.type === "set_auto_compaction") {
    response(command);
  } else if (command.type === "get_session_stats") {
    response(command, { contextUsage, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
  } else if (command.type === "compact") {
    const summary = "Fake compaction summary";
    const tokensBefore = contextUsage.tokens ?? 68000;
    const result = {
      summary,
      firstKeptEntryId: "fake-kept",
      tokensBefore,
      estimatedTokensAfter: 12000,
      details: {},
    };
    response(command, result);
    appendSessionCompaction(summary, tokensBefore);
    contextUsage = { tokens: null, contextWindow, percent: null };
  } else if (command.type === "get_messages") {
    response(command, { messages: loadHistory() });
  } else if (command.type === "get_commands") {
    response(command, {
      commands: [
        ...(noExtensions ? [] : [
          { name: "llama", description: "Manage models on the configured llama.cpp router", source: "extension", sourceInfo: {} },
          { name: "mcp", description: "Manage MCP servers", source: "extension", sourceInfo: {} },
        ]),
        { name: "pi-kit", description: "Operate the pi-kit runtime", source: "extension", sourceInfo: {} },
        ...(noPromptTemplates ? [] : [
          { name: "pi-kit-status", description: "Show the runtime status", source: "prompt", sourceInfo: {} },
        ]),
        ...(noSkills ? [] : [
          { name: "skill:architecture", description: "Architecture rules for any stack", source: "skill", sourceInfo: {} },
          { name: "skill:build-project", description: "Build a project skeleton", source: "skill", sourceInfo: {} },
          { name: "skill:ci-cd", description: "Continuous integration and delivery conventions", source: "skill", sourceInfo: {} },
          { name: "skill:code-review", description: "Review code and pull requests", source: "skill", sourceInfo: {} },
          { name: "skill:conventions", description: "Universal coding conventions", source: "skill", sourceInfo: {} },
          { name: "skill:create-pr", description: "Deliver a change as a draft pull request", source: "skill", sourceInfo: {} },
          { name: "skill:docker", description: "Container-first engineering", source: "skill", sourceInfo: {} },
          { name: "skill:pi-kit-maintenance", description: "Install, update, and maintain pi-kit", source: "skill", sourceInfo: {} },
          { name: "skill:project-layout", description: "Canonical repository layout", source: "skill", sourceInfo: {} },
          { name: "skill:quality-gates", description: "Automated checks and quality gates", source: "skill", sourceInfo: {} },
          { name: "skill:security", description: "Security baseline for projects", source: "skill", sourceInfo: {} },
          { name: "skill:testing", description: "Testing strategy for any stack", source: "skill", sourceInfo: {} },
        ]),
      ],
    });
  } else if (command.type === "prompt" && command.message.startsWith("/pi-kit compact")) {
    if (process.env.FAKE_PROMPT_LOG) {
      appendFileSync(process.env.FAKE_PROMPT_LOG, `${JSON.stringify({ message: command.message, images: 0 })}\n`);
    }
    response(command, { disposition: "handled" });
    emitCompaction("manual");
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
    void handleChatPrompt(command);
  } else if (command.type === "abort") {
    response(command);
    if (!abortActiveScriptRun()) {
      write({ type: "agent_settled", aborted: true });
    }
  } else {
    response(command);
  }
}

process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line) continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      continue;
    }
    if (roleName !== null) {
      if (command.type === "extension_ui_response") {
        if (process.env.FAKE_ROLE_UI_RESPONSE_LOG) {
          appendFileSync(
            process.env.FAKE_ROLE_UI_RESPONSE_LOG,
            `${JSON.stringify({ id: command.id, cancelled: command.cancelled })}\n`,
          );
        }
        if (pendingUi !== null && pendingUi.id === command.id) {
          const pending = pendingUi;
          pendingUi = null;
          pending.resolve(command);
        }
      } else if (command.type === "prompt") {
        void handleRolePrompt(command);
      } else if (command.type === "steer") {
        handleRoleSteer(command);
      } else {
        response(command);
      }
    } else if (command.type === "extension_ui_response") {
      if (process.env.FAKE_PI_UI_RESPONSE_LOG) {
        appendFileSync(process.env.FAKE_PI_UI_RESPONSE_LOG, `${JSON.stringify(command)}\n`);
      }
      const waiter = pendingChatUi.get(command.id);
      if (waiter !== undefined) waiter(command);
    } else {
      handleChatCommand(command);
    }
  }
});

process.stdin.on("end", () => {
  if (!keepAliveOnStdinEnd) process.exit(0);
});
