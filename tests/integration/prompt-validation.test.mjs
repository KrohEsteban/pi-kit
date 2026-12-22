import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { MAX_PROMPT_CHARS } from "../../dist/domain/prompt.js";

const GATED_PI = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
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
      const marker = process.env.FAKE_GET_STATE_MARKER;
      if (marker && !existsSync(marker)) {
        writeFileSync(marker, String(process.pid));
        continue;
      }
      response(command, { sessionId: "engine-gated", isStreaming: false });
    } else if (command.type === "get_messages") response(command, { messages: [] });
    else if (command.type === "get_commands") response(command, { commands: [] });
    else if (command.type === "prompt") {
      const log = process.env.FAKE_PROMPT_LOG;
      if (log) appendFileSync(log, JSON.stringify({ message: command.message ?? "" }) + "\\n");
      response(command, { disposition: "started" });
      write({ type: "agent_start" });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "engine reply" }] } });
      write({ type: "agent_settled", aborted: false });
    } else response(command);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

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

async function startEngine(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prompt-validation-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const promptLog = join(root, "prompts.jsonl");
  const releaseDirectory = join(root, "release");
  mkdirSync(bin, { recursive: true });
  mkdirSync(releaseDirectory, { recursive: true });
  const fakePi = join(bin, "pi");
  if (options.scriptSource !== undefined) {
    writeFileSync(fakePi, options.scriptSource);
  } else {
    copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  }
  chmodSync(fakePi, 0o755);
  let chatScript;
  if (options.chatScript !== undefined) {
    chatScript = join(root, "chat-script.json");
    writeFileSync(chatScript, JSON.stringify(options.chatScript));
  }
  const port = 17_000 + Math.floor(Math.random() * 500);
  const token = "9".repeat(64);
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
      FAKE_PROMPT_LOG: promptLog,
      FAKE_CHAT_RELEASE_DIR: releaseDirectory,
      ...(chatScript === undefined ? {} : { FAKE_CHAT_SCRIPT: chatScript }),
      ...(options.extraEnv ?? {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolvePromise(); }, 4_000);
        child.once("close", () => { clearTimeout(timer); resolvePromise(); });
      });
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const createChat = async () => {
    const response = await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 201);
    return (await response.json()).session.id;
  };
  const prompt = (chatId, body) => fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body,
  });
  const readPrompts = () => {
    if (!existsSync(promptLog)) return [];
    return readFileSync(promptLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  return { root, home, baseUrl, headers, createChat, prompt, readPrompts, releaseDirectory };
}

function attachment(name, mimeType, content) {
  return {
    name,
    mimeType,
    data: Buffer.from(content).toString("base64"),
  };
}

function uploadDirectory(home, chatId) {
  return join(home, "uploads", chatId);
}

test("rejected prompt validation leaves zero new upload files and preserves pre-existing uploads", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const missingId = randomUUID();
  const unknownResponse = await engine.prompt(
    missingId,
    JSON.stringify({
      text: "missing chat",
      attachments: [attachment("note.txt", "text/plain", "note")],
    }),
  );
  assert.equal(unknownResponse.status, 404);
  assert.equal((await unknownResponse.json()).code, "chat_not_found");
  assert.equal(existsSync(join(engine.home, "uploads")), false);

  const chatId = await engine.createChat();
  const uploads = uploadDirectory(engine.home, chatId);
  mkdirSync(uploads, { recursive: true, mode: 0o700 });
  writeFileSync(join(uploads, "existing.txt"), "existing upload\n", { mode: 0o640 });
  const beforeEntries = readdirSync(uploads).sort();

  const tooLong = await engine.prompt(
    chatId,
    JSON.stringify({
      text: "x".repeat(MAX_PROMPT_CHARS + 1),
      attachments: [
        attachment("new.txt", "text/plain", "new"),
        attachment("pixel.png", "image/png", "pixel"),
      ],
    }),
  );
  assert.equal(tooLong.status, 413);
  assert.equal((await tooLong.json()).code, "prompt_too_long");
  assert.deepEqual(readdirSync(uploads).sort(), beforeEntries);
  assert.equal(readFileSync(join(uploads, "existing.txt"), "utf8"), "existing upload\n");
  assert.equal(statSync(join(uploads, "existing.txt")).mode & 0o777, 0o640);
  assert.equal(engine.readPrompts().length, 0);

  const empty = await engine.prompt(chatId, JSON.stringify({ text: "   " }));
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).code, "empty_prompt");
  assert.deepEqual(readdirSync(uploads).sort(), beforeEntries);
});

test("accepts max trimmed prompt text with max attachments, full canonical lines, and preserved pre-existing uploads", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const chatId = await engine.createChat();
  const uploads = uploadDirectory(engine.home, chatId);
  mkdirSync(uploads, { recursive: true, mode: 0o700 });
  writeFileSync(join(uploads, "keep.txt"), "keep bytes\n", { mode: 0o640 });

  const text = "x".repeat(MAX_PROMPT_CHARS);
  const attachments = Array.from({ length: 9 }, (_, index) => (
    attachment(`file-${index}.txt`, "text/plain", `content ${index}`)
  ));
  attachments.push(attachment("pixel.png", "image/png", "fake-png"));
  const response = await engine.prompt(
    chatId,
    JSON.stringify({ text: `  ${text}\n`, attachments }),
  );
  assert.equal(response.status, 202, await response.clone().text());
  assert.deepEqual(await response.json(), { accepted: true, disposition: "started" });

  const prompts = await waitFor(() => {
    const current = engine.readPrompts();
    return current.length >= 1 ? current : null;
  }, "prompt log");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].images, 1);
  const message = prompts[0].message;
  assert.ok(message.startsWith(`${text}\n\nAttached file: `));
  assert.ok(message.length > MAX_PROMPT_CHARS);
  const fileLines = message.split("\n\n").slice(1);
  assert.equal(fileLines.length, 9);
  for (const [index, line] of fileLines.entries()) {
    assert.ok(line.startsWith("Attached file: "));
    const path = line.slice("Attached file: ".length);
    assert.ok(path.endsWith(`-file-${index}.txt`));
    assert.ok(existsSync(path));
    assert.equal(readFileSync(path, "utf8"), `content ${index}`);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(join(uploads, "keep.txt"), "utf8"), "keep bytes\n");
  assert.equal(statSync(join(uploads, "keep.txt")).mode & 0o777, 0o640);
  const files = readdirSync(uploads).sort();
  assert.equal(files.length, 11);
  assert.equal(files.some((name) => name.endsWith(".tmp")), false);
});

test("busy rejection leaves zero new files while accepted uploads are retained", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t, {
    chatScript: [
      { waitForRelease: "hold" },
      { emit: { type: "agent_settled", aborted: false } },
    ],
  });
  const chatId = await engine.createChat();
  const first = await engine.prompt(
    chatId,
    JSON.stringify({
      text: "hold this run",
      attachments: [attachment("first.txt", "text/plain", "first")],
    }),
  );
  assert.equal(first.status, 202);
  await waitFor(() => engine.readPrompts().length >= 1, "first prompt accepted");
  const uploads = uploadDirectory(engine.home, chatId);
  const afterFirst = readdirSync(uploads).sort();
  assert.equal(afterFirst.length, 1);
  assert.equal(afterFirst.some((name) => name.endsWith(".tmp")), false);

  const busy = await engine.prompt(
    chatId,
    JSON.stringify({
      text: "must not stage",
      attachments: [attachment("second.txt", "text/plain", "second")],
    }),
  );
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, "chat_busy");
  assert.deepEqual(readdirSync(uploads).sort(), afterFirst);

  writeFileSync(join(engine.releaseDirectory, "hold.release"), "release\n");
  await waitFor(async () => {
    const response = await fetch(`${engine.baseUrl}/v1/sessions/${chatId}`, { headers: engine.headers });
    const snapshot = await response.json();
    return snapshot.summary.busy === false ? snapshot : null;
  }, "busy run settles");
  assert.deepEqual(readdirSync(uploads).sort(), afterFirst);
});

test("pre-send cancellation rejects prompt_cancelled with zero new upload files or directories", { timeout: 45_000 }, async (t) => {
  const marker = join(tmpdir(), `pi-kit-prompt-gate-${Date.now()}-${Math.random().toString(16).slice(2)}.marker`);
  t.after(() => rmSync(marker, { force: true }));
  const engine = await startEngine(t, {
    scriptSource: GATED_PI,
    extraEnv: { FAKE_GET_STATE_MARKER: marker },
  });
  const chatId = await engine.createChat();
  const pending = engine.prompt(
    chatId,
    JSON.stringify({
      text: "cancelled with file",
      attachments: [attachment("cancelled.txt", "text/plain", "cancelled")],
    }),
  );
  await waitFor(() => existsSync(marker), "gate reaches get_state");
  const cancel = await fetch(`${engine.baseUrl}/v1/sessions/${chatId}/cancel`, {
    method: "POST",
    headers: engine.headers,
    body: "{}",
  });
  assert.equal(cancel.status, 200);
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "prompt_cancelled");
  assert.equal(existsSync(join(engine.home, "uploads")), false);
});

test("fake Pi prompt failure hook produces an ambiguous backend failure and settles busy", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t, {
    extraEnv: { FAKE_PROMPT_FAIL: "deterministic fixture failure", FAKE_PROMPT_DELAY_MS: "10" },
  });
  const chatId = await engine.createChat();
  const response = await engine.prompt(chatId, JSON.stringify({ text: "will fail" }));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.code, "pi_rpc_error");
  assert.match(body.message, /deterministic fixture failure/);
  await waitFor(() => engine.readPrompts().length >= 1, "failed prompt logged");
  const snapshot = await waitFor(async () => {
    const current = await fetch(`${engine.baseUrl}/v1/sessions/${chatId}`, {
      headers: engine.headers,
    });
    const parsed = await current.json();
    return parsed.summary.busy === false ? parsed : null;
  }, "failed prompt busy settles");
  assert.deepEqual(snapshot.messages, []);
});

test("prompt route returns started and handled dispositions with optional fake Pi hooks", { timeout: 45_000 }, async (t) => {
  const startedEngine = await startEngine(t);
  const startedChat = await startedEngine.createChat();
  const startedResponse = await startedEngine.prompt(
    startedChat,
    JSON.stringify({ text: "started disposition" }),
  );
  assert.equal(startedResponse.status, 202);
  assert.deepEqual(await startedResponse.json(), { accepted: true, disposition: "started" });
  await waitFor(() => startedEngine.readPrompts().length >= 1, "started prompt logged");

  const handledEngine = await startEngine(t, {
    extraEnv: { FAKE_PROMPT_HANDLED: "1", FAKE_PROMPT_DELAY_MS: "25" },
  });
  const handledChat = await handledEngine.createChat();
  const handledResponse = await handledEngine.prompt(
    handledChat,
    JSON.stringify({ text: "handled disposition" }),
  );
  assert.equal(handledResponse.status, 202);
  assert.deepEqual(await handledResponse.json(), { accepted: true, disposition: "handled" });
  await waitFor(() => handledEngine.readPrompts().length >= 1, "handled prompt logged");
  const snapshot = await waitFor(async () => {
    const response = await fetch(`${handledEngine.baseUrl}/v1/sessions/${handledChat}`, {
      headers: handledEngine.headers,
    });
    const body = await response.json();
    return body.summary.busy === false ? body : null;
  }, "handled chat settles");
  assert.deepEqual(snapshot.messages, []);
});
