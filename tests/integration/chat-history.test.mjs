import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";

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

function seedNotices(engine, chatId, notices) {
  const repository = new ChatRepository(join(engine.home, "tasks", "pi-kit.sqlite"));
  try {
    for (const notice of notices) {
      const inserted = repository.insertNoticeIfAbsent({
        chatId,
        level: "info",
        title: notice.id,
        body: `body for ${notice.id}`,
        operationId: null,
        ...notice,
      });
      assert.equal(inserted, true, `notice ${notice.id} must be inserted`);
    }
  } finally {
    repository.close();
  }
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
  assert.deepEqual(structuredEmptyBody.history, { entries: [], nextCursor: null, noticesMerged: true });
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

test("structured history merges durable notices chronologically, paginates across them, and keeps legacy snapshots without spawning Pi", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const chat = await createChat();
  writeSession(home, chat.id, [
    sessionHeader(chat.id),
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-14T12:00:01.000Z", message: { role: "user", content: "one" } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-14T12:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "two" }] } },
    { type: "message", id: "m3", parentId: "m2", timestamp: "2026-12-14T12:00:03.000Z", message: { role: "user", content: "three" } },
    { type: "message", id: "m4", parentId: "m3", timestamp: "2026-12-14T12:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "four" }] } },
  ]);
  seedNotices(engine, chat.id, [
    {
      id: "notice-a",
      createdAt: "2026-12-14T12:00:02.500Z",
      level: "warning",
      title: "Mid warning",
      body: "between two and three",
      operationId: "op-a",
    },
    {
      id: "notice-b",
      createdAt: "2026-12-14T12:00:03.500Z",
      level: "info",
      title: "Mid info",
      body: "between three and four",
      operationId: "op-b",
    },
  ]);

  const expectedNotices = [
    {
      id: "notice-a",
      chatId: chat.id,
      createdAt: "2026-12-14T12:00:02.500Z",
      level: "warning",
      title: "Mid warning",
      body: "between two and three",
      operationId: "op-a",
    },
    {
      id: "notice-b",
      chatId: chat.id,
      createdAt: "2026-12-14T12:00:03.500Z",
      level: "info",
      title: "Mid info",
      body: "between three and four",
      operationId: "op-b",
    },
  ];

  const first = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=2`, { headers });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.messages, undefined);
  assert.equal(firstBody.history.noticesMerged, true);
  assert.deepEqual(firstBody.notices, expectedNotices);
  assert.deepEqual(firstBody.history.entries.map((entry) => entry.id), ["notice-b", "m4:0"]);
  assert.deepEqual(firstBody.history.entries[0], {
    type: "notice",
    id: "notice-b",
    createdAt: "2026-12-14T12:00:03.500Z",
    level: "info",
    title: "Mid info",
    body: "between three and four",
    operationId: "op-b",
  });
  assert.equal(typeof firstBody.history.nextCursor, "string");
  assert.deepEqual(
    JSON.parse(Buffer.from(firstBody.history.nextCursor, "base64url").toString("utf8")),
    { v: 1, chatId: chat.id, before: "notice-b" },
    "cursor remains the unchanged opaque {v:1,chatId,before} shape over the merged timeline",
  );

  const second = await fetch(
    `${baseUrl}/v1/sessions/${chat.id}?limit=2&cursor=${encodeURIComponent(firstBody.history.nextCursor)}`,
    { headers },
  );
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.equal(secondBody.history.noticesMerged, true);
  assert.deepEqual(secondBody.notices, expectedNotices);
  assert.deepEqual(secondBody.history.entries.map((entry) => entry.id), ["notice-a", "m3:0"]);
  assert.equal(secondBody.history.entries[0].type, "notice");
  assert.equal(secondBody.history.entries[0].level, "warning");

  const third = await fetch(
    `${baseUrl}/v1/sessions/${chat.id}?limit=2&cursor=${encodeURIComponent(secondBody.history.nextCursor)}`,
    { headers },
  );
  assert.equal(third.status, 200);
  const thirdBody = await third.json();
  assert.equal(thirdBody.history.noticesMerged, true);
  assert.deepEqual(thirdBody.history.entries.map((entry) => entry.id), ["m1:0", "m2:0"]);
  assert.equal(thirdBody.history.nextCursor, null);

  const allIds = [
    ...firstBody.history.entries,
    ...secondBody.history.entries,
    ...thirdBody.history.entries,
  ].map((entry) => entry.id);
  assert.equal(new Set(allIds).size, 6, "pages are disjoint across message and notice entries");

  const legacy = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { headers });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.history, undefined);
  assert.deepEqual(Object.keys(legacyBody).sort(), ["context", "messages", "notices", "summary"]);
  assert.equal(legacyBody.context, null);
  assert.deepEqual(legacyBody.messages.map((message) => message.text), ["one", "two", "three", "four"]);
  assert.deepEqual(legacyBody.notices, expectedNotices);
  assert.equal(pidCount(), 0, "structured history, notices, and legacy snapshots must not spawn Pi");
});

test("newest-50 notices and the rolling compatibility matrix hold across structured, old-client, old-engine, and legacy access", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, pidCount, createChat } = engine;
  const chat = await createChat();
  const base = Date.parse("2026-02-01T00:00:00.000Z");
  const seeded = Array.from({ length: 60 }, (_, index) => ({
    id: `n-${String(index).padStart(2, "0")}`,
    createdAt: new Date(base + index * 1_000).toISOString(),
    level: index % 3 === 0 ? "warning" : "info",
    title: `Notice ${index}`,
    body: `body ${index}`,
    operationId: `op-${index}`,
  }));
  seedNotices(engine, chat.id, seeded);
  const newestIds = Array.from({ length: 50 }, (_, offset) => `n-${String(offset + 10).padStart(2, "0")}`);

  // New web + new engine: merged typed notice entries in the structured timeline.
  const structuredResponse = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=100`, { headers });
  assert.equal(structuredResponse.status, 200);
  const structured = await structuredResponse.json();
  assert.equal(structured.messages, undefined);
  assert.equal(structured.history.noticesMerged, true);
  assert.equal(structured.history.nextCursor, null);
  assert.deepEqual(structured.history.entries.map((entry) => entry.id), newestIds);
  assert.ok(structured.history.entries.every((entry) => entry.type === "notice"));
  assert.deepEqual(structured.history.entries[0], {
    type: "notice",
    id: "n-10",
    createdAt: seeded[10].createdAt,
    level: "info",
    title: "Notice 10",
    body: "body 10",
    operationId: "op-10",
  });
  assert.deepEqual(structured.notices.map((notice) => notice.id), newestIds);
  assert.equal(structured.notices[0].id, "n-10", "the oldest ten notices are outside the newest-50 window");
  assert.equal(structured.notices[49].id, "n-59");

  // Old-style web client + new engine: it ignores unknown notice entries and noticesMerged,
  // then renders the retained top-level newest-50 chronological notices once.
  const oldClientResponse = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=30`, { headers });
  assert.equal(oldClientResponse.status, 200);
  const oldClient = await oldClientResponse.json();
  assert.equal(oldClient.history.noticesMerged, true);
  assert.equal(oldClient.history.entries.length, 30);
  const oldClientVisibleEntries = oldClient.history.entries.filter((entry) => (
    ["message", "thinking", "tool", "compaction"].includes(entry.type)
  ));
  assert.deepEqual(oldClientVisibleEntries, [], "old renderers ignore the unknown notice entry type");
  assert.deepEqual(oldClient.notices.map((notice) => notice.id), newestIds);
  assert.deepEqual(oldClient.notices, structured.notices);

  // New web + old engine: pre-#133 structured responses omit noticesMerged and notice entries
  // but still carry top-level notices; the new web client falls back to them once.
  const oldEngineResponse = {
    summary: oldClient.summary,
    history: { entries: oldClientVisibleEntries, nextCursor: null },
    notices: oldClient.notices,
  };
  assert.equal("noticesMerged" in oldEngineResponse.history, false);
  assert.deepEqual(oldEngineResponse.notices.map((notice) => notice.id), newestIds);

  // Legacy no-query shape remains { summary, messages, notices, context } with newest-50 chronological notices.
  const legacyResponse = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { headers });
  assert.equal(legacyResponse.status, 200);
  const legacy = await legacyResponse.json();
  assert.equal(legacy.history, undefined);
  assert.deepEqual(Object.keys(legacy).sort(), ["context", "messages", "notices", "summary"]);
  assert.equal(legacy.context, null);
  assert.deepEqual(legacy.messages, []);
  assert.deepEqual(legacy.notices, structured.notices);
  assert.equal(pidCount(), 0, "rolling compatibility reads must not spawn Pi");
});

test("deleting a chat with notices removes its durable notice rows and merged timeline without spawning Pi", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const chat = await createChat("Delete notices chat");
  const other = await createChat("Keep notices chat");
  writeSession(home, chat.id, [
    sessionHeader(chat.id),
    { type: "message", id: "dm1", parentId: null, timestamp: "2026-12-14T12:00:01.000Z", message: { role: "user", content: "delete me" } },
  ]);
  writeSession(home, other.id, [
    sessionHeader(other.id),
    { type: "message", id: "om1", parentId: null, timestamp: "2026-12-14T12:00:01.000Z", message: { role: "user", content: "keep me" } },
  ]);
  seedNotices(engine, chat.id, [{
    id: "delete-notice",
    createdAt: "2026-12-14T12:00:02.000Z",
    level: "info",
    title: "Delete with chat",
    body: "removed with its chat",
    operationId: "op-delete",
  }]);
  seedNotices(engine, other.id, [{
    id: "keep-notice",
    createdAt: "2026-12-14T12:00:02.000Z",
    level: "info",
    title: "Keep with other chat",
    body: "retained for another chat",
    operationId: "op-keep",
  }]);

  const before = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=30`, { headers });
  assert.equal(before.status, 200);
  const beforeBody = await before.json();
  assert.deepEqual(beforeBody.notices.map((notice) => notice.id), ["delete-notice"]);
  assert.deepEqual(beforeBody.history.entries.map((entry) => entry.id), ["dm1:0", "delete-notice"]);

  const deleted = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { method: "DELETE", headers });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: chat.id });

  const repository = new ChatRepository(join(home, "tasks", "pi-kit.sqlite"));
  try {
    assert.deepEqual(repository.listNotices(chat.id, 50), [], "deleted chat notice rows are removed");
    assert.deepEqual(repository.listNotices(other.id, 50).map((notice) => notice.id), ["keep-notice"]);
  } finally {
    repository.close();
  }

  const gone = await fetch(`${baseUrl}/v1/sessions/${chat.id}?limit=30`, { headers });
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).code, "chat_not_found");
  const retained = await fetch(`${baseUrl}/v1/sessions/${other.id}?limit=30`, { headers });
  assert.equal(retained.status, 200);
  const retainedBody = await retained.json();
  assert.deepEqual(retainedBody.history.entries.map((entry) => entry.id), ["om1:0", "keep-notice"]);
  assert.equal(pidCount(), 0, "deleting a chat with notices and reading surviving history must not spawn Pi");
});

test("notice placement boundaries and missing or invalid timestamps merge deterministically without spawning Pi", { timeout: 45_000 }, async (t) => {
  const engine = await startEngine(t);
  const { baseUrl, headers, home, pidCount, createChat } = engine;
  const boundary = await createChat("Notice boundaries");
  writeSession(home, boundary.id, [
    sessionHeader(boundary.id),
    { type: "message", id: "b1", parentId: null, timestamp: "2026-12-14T12:00:10.000Z", message: { role: "user", content: "first message" } },
    { type: "message", id: "b2", parentId: "b1", timestamp: "2026-12-14T12:00:20.000Z", message: { role: "assistant", content: [{ type: "text", text: "last message" }] } },
  ]);
  seedNotices(engine, boundary.id, [
    {
      id: "notice-after",
      createdAt: "2026-12-14T12:00:25.000Z",
      level: "info",
      title: "After last",
      body: "after the final message",
      operationId: "op-after",
    },
    {
      id: "notice-equal-a",
      createdAt: "2026-12-14T12:00:10.000Z",
      level: "info",
      title: "Equal a",
      body: "equal timestamp first notice",
      operationId: "op-equal-a",
    },
    {
      id: "notice-before",
      createdAt: "2026-12-14T12:00:05.000Z",
      level: "warning",
      title: "Before first",
      body: "before the first message",
      operationId: "op-before",
    },
    {
      id: "notice-equal-b",
      createdAt: "2026-12-14T12:00:10.000Z",
      level: "warning",
      title: "Equal b",
      body: "equal timestamp second notice",
      operationId: "op-equal-b",
    },
  ]);

  const boundaryResponse = await fetch(`${baseUrl}/v1/sessions/${boundary.id}?limit=100`, { headers });
  assert.equal(boundaryResponse.status, 200);
  const boundaryBody = await boundaryResponse.json();
  assert.equal(boundaryBody.history.noticesMerged, true);
  assert.deepEqual(boundaryBody.notices.map((notice) => notice.id), [
    "notice-before",
    "notice-equal-a",
    "notice-equal-b",
    "notice-after",
  ]);
  assert.deepEqual(boundaryBody.history.entries.map((entry) => entry.id), [
    "notice-before",
    "b1:0",
    "notice-equal-a",
    "notice-equal-b",
    "b2:0",
    "notice-after",
  ]);

  const fallback = await createChat("Timestamp fallbacks");
  writeSession(home, fallback.id, [
    sessionHeader(fallback.id),
    {
      type: "message",
      id: "f0",
      parentId: null,
      message: { role: "user", content: "missing root timestamp" },
    },
    {
      type: "message",
      id: "f1",
      parentId: "f0",
      timestamp: "not-a-timestamp",
      message: { role: "user", content: "invalid timestamp without prior value" },
    },
    {
      type: "message",
      id: "f2",
      parentId: "f1",
      timestamp: "2026-12-14T12:00:10.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "dated anchor" }] },
    },
    {
      type: "message",
      id: "f3",
      parentId: "f2",
      timestamp: "not-a-timestamp",
      message: { role: "user", content: "invalid timestamp inherits" },
    },
    {
      type: "message",
      id: "f4",
      parentId: "f3",
      timestamp: "2026-12-14T12:00:20.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "dated later" }] },
    },
    {
      type: "message",
      id: "f5",
      parentId: "f4",
      message: { role: "user", content: "missing timestamp inherits" },
    },
  ]);
  seedNotices(engine, fallback.id, [{
    id: "fallback-invalid-notice",
    createdAt: "also-not-a-timestamp",
    level: "warning",
    title: "Invalid notice timestamp",
    body: "undated notices sort before dated entries",
    operationId: "op-invalid-notice",
  }]);

  const fallbackResponse = await fetch(`${baseUrl}/v1/sessions/${fallback.id}?limit=100`, { headers });
  assert.equal(fallbackResponse.status, 200);
  const fallbackBody = await fallbackResponse.json();
  const fallbackEntries = fallbackBody.history.entries;
  assert.deepEqual(fallbackEntries.map((entry) => entry.id), [
    "f0:0",
    "f1:0",
    "fallback-invalid-notice",
    "f2:0",
    "f3:0",
    "f4:0",
    "f5:0",
  ]);
  assert.equal(fallbackEntries[0].createdAt, undefined, "missing root timestamp stays undated");
  assert.equal(fallbackEntries[1].createdAt, undefined, "invalid timestamp without prior value stays undated");
  assert.equal(fallbackEntries[2].createdAt, "also-not-a-timestamp");
  assert.equal(fallbackEntries[3].createdAt, "2026-12-14T12:00:10.000Z");
  assert.equal(fallbackEntries[4].createdAt, "2026-12-14T12:00:10.000Z", "invalid timestamp inherits the previous valid value");
  assert.equal(fallbackEntries[5].createdAt, "2026-12-14T12:00:20.000Z");
  assert.equal(fallbackEntries[6].createdAt, "2026-12-14T12:00:20.000Z", "missing timestamp inherits the previous valid value");
  assert.equal(pidCount(), 0, "notice boundary and timestamp fallback reads must not spawn Pi");
});
