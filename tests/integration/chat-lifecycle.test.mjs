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
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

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

function readLines(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function killPid(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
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

async function startEngine(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-chat-lifecycle-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const releaseFile = join(root, "release");
  const pidLog = join(root, "pids.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(pidLog, "");
  const script = options.hold === true
    ? join(bin, "hold-pi.mjs")
    : options.scriptSource !== undefined
      ? join(bin, "custom-pi.mjs")
      : join(bin, "fake-pi.mjs");
  if (options.hold === true) writeFileSync(script, HOLD_PI);
  else if (options.scriptSource !== undefined) writeFileSync(script, options.scriptSource);
  else copyFileSync(resolve("tests/integration/fake-pi.mjs"), script);
  const wrapper = join(bin, "pi");
  writeFileSync(
    wrapper,
    `#!/bin/sh\necho $$ >> "$FAKE_PI_PID_LOG"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);

  const port = 26_000 + Math.floor(Math.random() * 6_000);
  const token = "d".repeat(64);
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
      FAKE_RELEASE_FILE: releaseFile,
      ...(options.extraEnv ?? {}),
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(async () => {
    await stopEngine(child);
    for (const line of readLines(pidLog)) killPid(Number(line));
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return { root, home, headers, baseUrl };
}

function writeUpload(home, chatId, name, content) {
  const directory = join(home, "uploads", chatId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name), content);
}

function writeTask(home, chatId, taskId, content) {
  const directory = join(home, "tasks", chatId, taskId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "task.json"), content, { mode: 0o600 });
}

function writeSession(home, name, content) {
  const directory = join(home, "sessions");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name), content);
}

test("creates, validates, renames, and deletes chats with full artifact cleanup", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home } = engine;
  const postChat = (body) => fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const unauthorizedPatch = await fetch(`${baseUrl}/v1/sessions/${randomUUID()}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Nope" }),
  });
  assert.equal(unauthorizedPatch.status, 401);
  const unauthorizedDelete = await fetch(`${baseUrl}/v1/sessions/${randomUUID()}`, { method: "DELETE" });
  assert.equal(unauthorizedDelete.status, 401);

  for (const invalid of ["   ", "bad\ntitle", "a".repeat(201), 42, null]) {
    const response = await postChat({ title: invalid });
    assert.equal(response.status, 400, `title ${JSON.stringify(invalid)} must be rejected`);
    assert.equal((await response.json()).code, "invalid_chat_title");
  }
  const defaultResponse = await postChat({});
  assert.equal(defaultResponse.status, 201);
  const defaultChat = (await defaultResponse.json()).session;
  assert.equal(defaultChat.title, "New chat");

  const createdResponse = await postChat({ title: "  Cleanup chat  " });
  assert.equal(createdResponse.status, 201);
  const cleanupChat = (await createdResponse.json()).session;
  assert.equal(cleanupChat.title, "Cleanup chat");

  const keepResponse = await postChat({ title: "Keep chat" });
  assert.equal(keepResponse.status, 201);
  const keepChat = (await keepResponse.json()).session;

  const invalidRename = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "  " }),
  });
  assert.equal(invalidRename.status, 400);
  assert.equal((await invalidRename.json()).code, "invalid_chat_title");

  const unknownRename = await fetch(`${baseUrl}/v1/sessions/${randomUUID()}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "Unknown" }),
  });
  assert.equal(unknownRename.status, 404);
  assert.equal((await unknownRename.json()).code, "chat_not_found");

  const renamedResponse = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "  Renamed cleanup  " }),
  });
  assert.equal(renamedResponse.status, 200);
  const renamed = (await renamedResponse.json()).session;
  assert.equal(renamed.title, "Renamed cleanup");
  assert.equal(renamed.busy, false);
  assert.ok(Date.parse(renamed.updatedAt) >= Date.parse(cleanupChat.updatedAt));

  const attachment = Buffer.from("note contents").toString("base64");
  const promptResponse = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: "Check this file",
      attachments: [{ name: "note.txt", mimeType: "text/plain", data: attachment }],
    }),
  });
  assert.equal(promptResponse.status, 202);
  await waitFor(() => existsSync(join(home, "uploads", cleanupChat.id)), "upload directory");
  writeFileSync(join(home, "uploads", cleanupChat.id, "partial.txt.999.tmp"), "partial");
  writeSession(home, `2026-12-14T12-00-00-000Z_${cleanupChat.id}.jsonl`, "session one\n");
  writeSession(home, `${cleanupChat.id}.jsonl`, "legacy session one\n");
  writeSession(home, `2026-12-14T12-00-00-000Z_${keepChat.id}.jsonl`, "session keep\n");
  writeUpload(home, keepChat.id, "keep.txt", "keep upload");
  writeTask(home, cleanupChat.id, "11111111-1111-4111-8111-111111111111", "{\"version\":2}\n");
  writeTask(home, keepChat.id, "22222222-2222-4222-8222-222222222222", "{\"version\":2}\n");
  mkdirSync(join(home, "artifacts", cleanupChat.id), { recursive: true });
  writeFileSync(join(home, "artifacts", cleanupChat.id, "cleanup.txt"), "cleanup");
  const memoryDirectory = join(home, "memory");
  await waitFor(
    () => readFileSync(join(memoryDirectory, "history.jsonl"), "utf8").trim().split("\n").filter(Boolean).length >= 2,
    "prompt records user/assistant history",
  );
  const historyBefore = readFileSync(join(memoryDirectory, "history.jsonl"), "utf8");
  const memoryBefore = readFileSync(join(memoryDirectory, "MEMORY.md"), "utf8");

  const deletedResponse = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(deletedResponse.status, 200);
  assert.deepEqual(await deletedResponse.json(), { deleted: true, id: cleanupChat.id });

  const gone = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}`, { headers });
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).code, "chat_not_found");
  assert.equal(existsSync(join(home, "uploads", cleanupChat.id)), false);
  assert.equal(existsSync(join(home, "sessions", `2026-12-14T12-00-00-000Z_${cleanupChat.id}.jsonl`)), false);
  assert.equal(existsSync(join(home, "sessions", `${cleanupChat.id}.jsonl`)), false);
  assert.equal(existsSync(join(home, "uploads", keepChat.id, "keep.txt")), true);
  assert.equal(existsSync(join(home, "sessions", `2026-12-14T12-00-00-000Z_${keepChat.id}.jsonl`)), true);
  assert.equal(existsSync(join(home, "tasks", cleanupChat.id)), false);
  assert.equal(existsSync(join(home, "artifacts", cleanupChat.id)), false);
  assert.equal(
    existsSync(join(home, "tasks", keepChat.id, "22222222-2222-4222-8222-222222222222", "task.json")),
    true,
  );
  assert.equal(readFileSync(join(memoryDirectory, "history.jsonl"), "utf8"), historyBefore);
  assert.equal(readFileSync(join(memoryDirectory, "MEMORY.md"), "utf8"), memoryBefore);

  const list = await (await fetch(`${baseUrl}/v1/sessions`, { headers })).json();
  assert.ok(list.sessions.some((session) => session.id === keepChat.id));
  assert.ok(list.sessions.some((session) => session.id === defaultChat.id));
  assert.ok(!list.sessions.some((session) => session.id === cleanupChat.id));

  const deleteAgain = await fetch(`${baseUrl}/v1/sessions/${cleanupChat.id}`, { method: "DELETE", headers });
  assert.equal(deleteAgain.status, 404);
  assert.equal((await deleteAgain.json()).code, "chat_not_found");
});

test("lists chats with cursor pagination, title filters, and typed query validation errors", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers } = engine;
  const titles = ["Alpha one", "Beta two", "Alpha three", "Gamma four", "Alpha five", "Delta six"];
  const created = [];
  for (const title of titles) {
    const response = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title }),
    });
    assert.equal(response.status, 201);
    created.push((await response.json()).session);
  }

  const defaultList = await fetch(`${baseUrl}/v1/sessions`, { headers });
  assert.equal(defaultList.status, 200);
  const defaultBody = await defaultList.json();
  assert.equal(defaultBody.sessions.length, 6);
  assert.equal(defaultBody.nextCursor, null);

  const seen = new Set();
  let cursor = null;
  let pages = 0;
  do {
    const url = new URL(`${baseUrl}/v1/sessions`);
    url.searchParams.set("limit", "2");
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    const page = await response.json();
    pages += 1;
    assert.ok(page.sessions.length <= 2);
    for (const session of page.sessions) {
      assert.equal(session.busy, false);
      assert.equal(seen.has(session.id), false, "cursor pages must not duplicate rows");
      seen.add(session.id);
    }
    cursor = page.nextCursor;
    assert.ok(pages < 10, "cursor pagination must terminate");
  } while (cursor !== null);
  assert.equal(pages, 3);
  assert.deepEqual([...seen].sort(), created.map((session) => session.id).sort());

  const filtered = await fetch(`${baseUrl}/v1/sessions?q=%20ALPHA%20`, { headers });
  assert.equal(filtered.status, 200);
  const filteredBody = await filtered.json();
  assert.equal(filteredBody.nextCursor, null);
  const expectedAlpha = created
    .filter((session) => session.title.toLowerCase().includes("alpha"))
    .map((session) => session.id)
    .sort();
  assert.deepEqual(filteredBody.sessions.map((session) => session.id).sort(), expectedAlpha);

  for (const query of ["limit=0", "limit=101", "limit=abc"]) {
    const response = await fetch(`${baseUrl}/v1/sessions?${query}`, { headers });
    assert.equal(response.status, 400, `${query} must be rejected`);
    assert.equal((await response.json()).code, "invalid_chat_limit");
  }
  for (const query of ["cursor=", "cursor=not-valid!", "cursor=e30"]) {
    const response = await fetch(`${baseUrl}/v1/sessions?${query}`, { headers });
    assert.equal(response.status, 400, `${query} must be rejected`);
    assert.equal((await response.json()).code, "invalid_chat_cursor");
  }
  for (const query of [`q=${"a".repeat(201)}`, "q=bad%00query"]) {
    const response = await fetch(`${baseUrl}/v1/sessions?${query}`, { headers });
    assert.equal(response.status, 400, "invalid q must be rejected");
    assert.equal((await response.json()).code, "invalid_chat_query");
  }
});

test("allows rename while busy but rejects delete with chat_busy until cancelled", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t, { hold: true });
  const { baseUrl, headers, home } = engine;
  const created = await (await fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Busy chat" }),
  })).json();
  const chatId = created.session.id;
  const prompt = await fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hold this turn" }),
  });
  assert.equal(prompt.status, 202);
  await waitFor(async () => {
    const snapshot = await (await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers })).json();
    return snapshot.summary.busy ? snapshot : null;
  }, "chat busy");

  const renamedResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "Busy renamed" }),
  });
  assert.equal(renamedResponse.status, 200);
  const renamed = (await renamedResponse.json()).session;
  assert.equal(renamed.title, "Busy renamed");
  assert.equal(renamed.busy, true);

  writeUpload(home, chatId, "held.txt", "held");
  writeSession(home, `2026-12-14T12-00-00-000Z_${chatId}.jsonl`, "held session\n");

  const busyDelete = await fetch(`${baseUrl}/v1/sessions/${chatId}`, { method: "DELETE", headers });
  assert.equal(busyDelete.status, 409);
  assert.equal((await busyDelete.json()).code, "chat_busy");

  const busyCompact = await fetch(`${baseUrl}/v1/sessions/${chatId}/compact`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(busyCompact.status, 409);
  assert.equal((await busyCompact.json()).code, "chat_busy");
  assert.equal((await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers })).status, 200);
  assert.equal(existsSync(join(home, "uploads", chatId, "held.txt")), true);
  assert.equal(existsSync(join(home, "sessions", `2026-12-14T12-00-00-000Z_${chatId}.jsonl`)), true);

  const cancel = await fetch(`${baseUrl}/v1/sessions/${chatId}/cancel`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(cancel.status, 200);
  await waitFor(async () => {
    const snapshot = await (await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers })).json();
    return snapshot.summary.busy ? null : snapshot;
  }, "chat idle after cancel");

  const deleted = await fetch(`${baseUrl}/v1/sessions/${chatId}`, { method: "DELETE", headers });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: chatId });
  assert.equal((await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers })).status, 404);
  assert.equal(existsSync(join(home, "uploads", chatId)), false);
  assert.equal(existsSync(join(home, "sessions", `2026-12-14T12-00-00-000Z_${chatId}.jsonl`)), false);
});

const GATED_ENGINE_PI = `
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

test("cancelled cold-start prompt returns typed prompt_cancelled without mutating chat metadata", { timeout: 45_000 }, async (t) => {
  const marker = join(tmpdir(), `pi-kit-gated-${Date.now()}-${Math.random().toString(16).slice(2)}.marker`);
  const promptLog = join(tmpdir(), `pi-kit-gated-${Date.now()}-${Math.random().toString(16).slice(2)}.prompts`);
  t.after(() => {
    rmSync(marker, { force: true });
    rmSync(promptLog, { force: true });
  });
  const engine = await startEngine(t, {
    scriptSource: GATED_ENGINE_PI,
    extraEnv: { FAKE_GET_STATE_MARKER: marker, FAKE_PROMPT_LOG: promptLog },
  });
  const { baseUrl, headers } = engine;
  const createdResponse = await fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(createdResponse.status, 201);
  const created = (await createdResponse.json()).session;
  assert.equal(created.title, "New chat");

  const promptResponse = fetch(`${baseUrl}/v1/sessions/${created.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "cancelled title" }),
  });
  await waitFor(() => existsSync(marker), "engine cold start reaches get_state");
  const cancel = await fetch(`${baseUrl}/v1/sessions/${created.id}/cancel`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { cancelled: true });
  const response = await promptResponse;
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("retry-after"), null);
  const error = await response.json();
  assert.equal(error.code, "prompt_cancelled");

  const snapshotResponse = await fetch(`${baseUrl}/v1/sessions/${created.id}`, { headers });
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.summary.title, "New chat");
  assert.equal(snapshot.summary.updatedAt, created.updatedAt);
  assert.equal(snapshot.summary.busy, false);
  assert.equal(existsSync(promptLog), false, "cancelled pre-send prompt sends no prompt RPC");

  const accepted = await fetch(`${baseUrl}/v1/sessions/${created.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "accepted title" }),
  });
  assert.equal(accepted.status, 202);
  await waitFor(async () => {
    const current = await (await fetch(`${baseUrl}/v1/sessions/${created.id}`, { headers })).json();
    return current.summary.title === "accepted title" && current.summary.busy === false ? current : null;
  }, "accepted prompt updates title and settles");
  assert.deepEqual(
    readLines(promptLog).map((line) => JSON.parse(line).message),
    ["accepted title"],
  );
});
