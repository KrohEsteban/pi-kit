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

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function sessionHeader(chatId) {
  return {
    type: "session",
    version: 3,
    id: chatId,
    timestamp: "2026-12-14T12:00:00.000Z",
    cwd: "/home/user",
  };
}

function writeSession(home, chatId, records) {
  const directory = join(home, "sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${chatId}.jsonl`), jsonl(records));
}

async function startEngine(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-history-"));
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  const history = join(directory, "history.json");
  const pidLog = join(directory, "pids.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(pidLog, "");
  writeFileSync(history, options.history ?? "[]\n");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), join(bin, "fake-pi.mjs"));
  const wrapper = join(bin, "pi");
  writeFileSync(
    wrapper,
    `#!/bin/sh\necho $$ >> "$FAKE_PI_PID_LOG"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, "fake-pi.mjs"))} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const port = 23_000 + Math.floor(Math.random() * 4_000);
  const token = "h".repeat(64);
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
    rmSync(directory, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const pidCount = () => readFileSync(pidLog, "utf8").split("\n").filter(Boolean).length;
  const createChat = async () => {
    const response = await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 201);
    return (await response.json()).session;
  };
  return { directory, home, baseUrl, headers, pidCount, createChat };
}

test("paginated chat history serves structured windows from session JSONL without spawning Pi", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t, {
    history: JSON.stringify([
      { role: "user", content: [{ type: "text", text: "should not be used yet" }] },
    ]),
  });
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const chat = await createChat();

  const legacyEmpty = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { headers });
  assert.equal(legacyEmpty.status, 200);
  const legacyEmptyBody = await legacyEmpty.json();
  assert.deepEqual(legacyEmptyBody.messages, []);
  assert.equal(legacyEmptyBody.history, undefined);
  assert.deepEqual(legacyEmptyBody.notices, []);
  assert.equal(pidCount(), 0, "opening an empty chat must not spawn Pi");

  const structuredEmpty = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=30`, { headers });
  assert.equal(structuredEmpty.status, 200);
  const structuredEmptyBody = await structuredEmpty.json();
  assert.equal(structuredEmptyBody.messages, undefined);
  assert.deepEqual(structuredEmptyBody.history, { entries: [], nextCursor: null });
  assert.equal(pidCount(), 0, "paginated empty history must not spawn Pi");

  writeSession(home, chat.id, [
    sessionHeader(chat.id),
    { type: "message", id: "u1", parentId: null, timestamp: "2026-12-14T12:00:01.000Z", message: { role: "user", content: "hello" } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-14T12:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "text", text: "answer" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
        ],
      },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: "2026-12-14T12:00:03.000Z",
      message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file body" }], isError: false },
    },
    { type: "message", id: "u2", parentId: "r1", timestamp: "2026-12-14T12:00:04.000Z", message: { role: "user", content: "next" } },
    { type: "compaction", id: "comp", parentId: "u2", timestamp: "2026-12-14T12:00:05.000Z", summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
    { type: "message", id: "a2", parentId: "comp", timestamp: "2026-12-14T12:00:06.000Z", message: { role: "assistant", content: [{ type: "text", text: "final" }] } },
  ]);

  const legacy = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { headers });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.history, undefined);
  assert.deepEqual(legacyBody.notices, []);
  assert.deepEqual(legacyBody.messages.map((message) => message.role), ["user", "assistant", "tool", "user", "assistant"]);

  const first = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=3`, { headers });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.messages, undefined);
  assert.deepEqual(firstBody.history.entries.map((entry) => entry.id), ["u2:0", "comp:compaction", "a2:0"]);
  assert.equal(typeof firstBody.history.nextCursor, "string");

  const second = await fetch(
    `${baseUrl}/v1/sessions/${chat.id}?limit=3&cursor=${encodeURIComponent(firstBody.history.nextCursor)}`,
    { headers },
  );
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.deepEqual(secondBody.history.entries.map((entry) => entry.id), ["a1:0", "a1:1", "a1:2"]);
  assert.equal(secondBody.history.entries[2].status, "done");

  const third = await fetch(
    `${baseUrl}/v1/sessions/${chat.id}?limit=3&cursor=${encodeURIComponent(secondBody.history.nextCursor)}`,
    { headers },
  );
  assert.equal(third.status, 200);
  const thirdBody = await third.json();
  assert.deepEqual(thirdBody.history.entries.map((entry) => entry.id), ["u1:0"]);
  assert.equal(thirdBody.history.nextCursor, null);

  const allIds = [
    ...firstBody.history.entries,
    ...secondBody.history.entries,
    ...thirdBody.history.entries,
  ].map((entry) => entry.id);
  assert.equal(new Set(allIds).size, 7);
  assert.equal(pidCount(), 0, "opening paginated history must not spawn Pi");
});

test("chat history routes validate queries and reject unknown chats without spawning Pi", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, pidCount, createChat } = engine;
  const chat = await createChat();

  const unauthorized = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=1`);
  assert.equal(unauthorized.status, 401);
  const missing = await fetch(`${baseUrl}/v1/sessions/${crypto.randomUUID()}?limit=1`, { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "chat_not_found");

  for (const query of ["limit=", "limit=0", "limit=101", "limit=abc"]) {
    const response = await fetch(`${baseUrl}/v1/sessions/${chat.id}?${query}`, { headers });
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, "invalid_chat_history_limit");
  }
  for (const query of ["cursor=", "cursor=not-valid!", "cursor=e30"]) {
    const response = await fetch(`${baseUrl}/v1/sessions/${chat.id}?${query}`, { headers });
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, "invalid_chat_history_cursor");
  }
  const foreign = Buffer.from(JSON.stringify({ v: 1, chatId: "another-chat", before: "entry" })).toString("base64url");
  const foreignResponse = await fetch(`${baseUrl}/v1/sessions/${chat.id}?cursor=${encodeURIComponent(foreign)}`, { headers });
  assert.equal(foreignResponse.status, 400);
  assert.equal((await foreignResponse.json()).code, "invalid_chat_history_cursor");
  const stale = Buffer.from(JSON.stringify({ v: 1, chatId: chat.id, before: "missing-entry" })).toString("base64url");
  const staleResponse = await fetch(`${baseUrl}/v1/sessions/${chat.id}?cursor=${encodeURIComponent(stale)}`, { headers });
  assert.equal(staleResponse.status, 400);
  assert.equal((await staleResponse.json()).code, "invalid_chat_history_cursor");
  assert.equal(pidCount(), 0, "invalid queries must not spawn Pi");
});

test("corrupt session files fall back to fake Pi RPC and paginated fallback converts backend messages", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t, {
    history: JSON.stringify([
      { role: "user", content: [{ type: "text", text: "rpc history question" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "rpc history answer" }], timestamp: 2 },
    ]),
  });
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const chat = await createChat();
  writeSession(home, chat.id, [{ type: "message", id: "broken", message: { role: "user", content: "no header" } }]);

  const legacy = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { headers });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.history, undefined);
  assert.deepEqual(legacyBody.messages.map((message) => message.text), [
    "rpc history question",
    "rpc history answer",
  ]);
  assert.equal(pidCount(), 1, "corrupt session file falls back to a Pi RPC process");

  const page = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=1`, { headers });
  assert.equal(page.status, 200);
  const pageBody = await page.json();
  assert.equal(pageBody.messages, undefined);
  assert.equal(pageBody.history.entries.length, 1);
  assert.equal(pageBody.history.entries[0].role, "assistant");
  assert.equal(pageBody.history.entries[0].text, "rpc history answer");
  assert.equal(typeof pageBody.history.nextCursor, "string");
  const older = await fetch(
    `${baseUrl}/v1/sessions/${chat.id}?limit=1&cursor=${encodeURIComponent(pageBody.history.nextCursor)}`,
    { headers },
  );
  const olderBody = await older.json();
  assert.equal(olderBody.history.entries[0].role, "user");
  assert.equal(olderBody.history.entries[0].text, "rpc history question");
  assert.equal(olderBody.history.nextCursor, null);

  const staleChat = await createChat();
  writeSession(home, staleChat.id, [{ type: "message", id: "broken", message: { role: "user", content: "no header" } }]);
  const staleCursor = Buffer.from(JSON.stringify({ v: 1, chatId: staleChat.id, before: "missing-entry" })).toString("base64url");
  const staleFallback = await fetch(
    `${baseUrl}/v1/sessions/${staleChat.id}?limit=1&cursor=${encodeURIComponent(staleCursor)}`,
    { headers },
  );
  assert.equal(staleFallback.status, 400);
  assert.equal((await staleFallback.json()).code, "invalid_chat_history_cursor");
  assert.equal(pidCount(), 2, "corrupt-file fallback may spawn Pi before stale-cursor rejection");
});

test("first prompt and commands still spawn Pi normally and persist session history", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const promptChat = await createChat();
  const promptResponse = await fetch(`${baseUrl}/v1/sessions/${promptChat.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello fake pi" }),
  });
  assert.equal(promptResponse.status, 202);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/sessions/${promptChat.id}`, { headers });
    const body = await response.json();
    return body.messages?.some((message) => message.role === "assistant") ? body : null;
  }, "assistant message from fake Pi");
  assert.equal(pidCount(), 1);
  assert.ok(existsSync(join(home, "sessions", `${promptChat.id}.jsonl`)));

  const commandsChat = await createChat();
  const commandsResponse = await fetch(`${baseUrl}/v1/sessions/${commandsChat.id}/commands`, { headers });
  assert.equal(commandsResponse.status, 200);
  assert.ok((await commandsResponse.json()).commands.length > 0);
  assert.equal(pidCount(), 2, "commands route starts a Pi process lazily");
});
