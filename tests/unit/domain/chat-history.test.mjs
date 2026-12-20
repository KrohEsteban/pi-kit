import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CHAT_HISTORY_LIMIT,
  MAX_CHAT_HISTORY_ARGS_CHARS,
  MAX_CHAT_HISTORY_COMPACTION_CHARS,
  MAX_CHAT_HISTORY_CURSOR_CHARS,
  MAX_CHAT_HISTORY_LIMIT,
  MAX_CHAT_HISTORY_OUTPUT_CHARS,
  MAX_CHAT_HISTORY_TEXT_CHARS,
  MAX_CHAT_HISTORY_THINKING_CHARS,
  boundHistoryText,
  decodeChatHistoryCursor,
  encodeChatHistoryCursor,
  historyEntriesFromMessages,
  mergeChatHistoryNotices,
  paginateChatHistory,
  validateChatHistoryLimit,
} from "../../../dist/domain/chat-history.js";

function entries(count) {
  return Array.from({ length: count }, (_, index) => ({
    type: "message",
    id: `entry-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    text: `message ${index}`,
  }));
}

test("chat history limits and field bounds expose documented defaults and validation", () => {
  assert.equal(DEFAULT_CHAT_HISTORY_LIMIT, 30);
  assert.equal(MAX_CHAT_HISTORY_LIMIT, 100);
  assert.equal(MAX_CHAT_HISTORY_CURSOR_CHARS, 512);
  assert.ok(MAX_CHAT_HISTORY_TEXT_CHARS >= 20_000);
  assert.ok(MAX_CHAT_HISTORY_THINKING_CHARS >= 20_000);
  assert.ok(MAX_CHAT_HISTORY_COMPACTION_CHARS >= 20_000);
  assert.ok(MAX_CHAT_HISTORY_ARGS_CHARS >= 600);
  assert.ok(MAX_CHAT_HISTORY_OUTPUT_CHARS >= 2_000);

  assert.equal(validateChatHistoryLimit(undefined), 30);
  assert.equal(validateChatHistoryLimit("1"), 1);
  assert.equal(validateChatHistoryLimit(100), 100);
  for (const invalid of [0, -1, 101, 1.5, "0", "101", "abc", "", null, 4.2]) {
    assert.throws(
      () => validateChatHistoryLimit(invalid),
      (error) => error.code === "invalid_chat_history_limit" && error.httpStatus === 400,
      `limit ${JSON.stringify(invalid)} must be rejected`,
    );
  }

  const short = boundHistoryText("hello", 10);
  assert.equal(short, "hello");
  const long = boundHistoryText("abcdefghij", 4);
  assert.equal(long, "abcd\n[truncated]");
});

test("chat history cursors are opaque base64url JSON and reject malformed values", () => {
  const encoded = encodeChatHistoryCursor({ v: 1, chatId: "chat-a", before: "entry-3" });
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeChatHistoryCursor(encoded), { v: 1, chatId: "chat-a", before: "entry-3" });
  assert.equal(decodeChatHistoryCursor(undefined), null);

  const badCursors = [
    "",
    "not a cursor!",
    "e30",
    Buffer.from(JSON.stringify({ v: 2, chatId: "chat-a", before: "entry-3" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, chatId: "", before: "entry-3" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, chatId: "chat-a", before: "" })).toString("base64url"),
    Buffer.from(JSON.stringify([])).toString("base64url"),
    "a".repeat(MAX_CHAT_HISTORY_CURSOR_CHARS + 1),
  ];
  for (const cursor of badCursors) {
    assert.throws(
      () => decodeChatHistoryCursor(cursor),
      (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
      `cursor ${JSON.stringify(cursor)} must be rejected`,
    );
  }
});

test("chat history pagination returns chronological windows linked by older cursors", () => {
  const all = entries(7);
  const first = paginateChatHistory("chat-a", all, { limit: 3 });
  assert.deepEqual(first.entries.map((entry) => entry.id), ["entry-4", "entry-5", "entry-6"]);
  assert.equal(typeof first.nextCursor, "string");

  const second = paginateChatHistory("chat-a", all, { limit: 3, cursor: first.nextCursor });
  assert.deepEqual(second.entries.map((entry) => entry.id), ["entry-1", "entry-2", "entry-3"]);
  assert.equal(typeof second.nextCursor, "string");

  const third = paginateChatHistory("chat-a", all, { limit: 3, cursor: second.nextCursor });
  assert.deepEqual(third.entries.map((entry) => entry.id), ["entry-0"]);
  assert.equal(third.nextCursor, null);

  const ids = new Set([...first.entries, ...second.entries, ...third.entries].map((entry) => entry.id));
  assert.equal(ids.size, 7, "pages must be disjoint");

  const empty = paginateChatHistory("chat-a", [], { limit: 3 });
  assert.deepEqual(empty, { entries: [], nextCursor: null });

  const firstBoundaryCursor = encodeChatHistoryCursor({ v: 1, chatId: "chat-a", before: "entry-0" });
  assert.deepEqual(paginateChatHistory("chat-a", all, { cursor: firstBoundaryCursor }), {
    entries: [],
    nextCursor: null,
  });

  const foreign = encodeChatHistoryCursor({ v: 1, chatId: "other-chat", before: "entry-4" });
  assert.throws(
    () => paginateChatHistory("chat-a", all, { cursor: foreign }),
    (error) => error.code === "invalid_chat_history_cursor",
  );
  const stale = encodeChatHistoryCursor({ v: 1, chatId: "chat-a", before: "missing-entry" });
  assert.throws(
    () => paginateChatHistory("chat-a", all, { cursor: stale }),
    (error) => error.code === "invalid_chat_history_cursor",
  );
  assert.throws(
    () => paginateChatHistory("chat-a", all, { limit: 0 }),
    (error) => error.code === "invalid_chat_history_limit",
  );
});

test("mergeChatHistoryNotices converts notices and orders a deterministic timeline", () => {
  const historyEntries = [
    { type: "message", id: "h-undated", role: "user", text: "undated" },
    { type: "message", id: "h-t1", role: "user", text: "one", createdAt: "2026-12-14T12:00:01.000Z" },
    { type: "message", id: "h-bad", role: "assistant", text: "invalid", createdAt: "not-a-date" },
    { type: "thinking", id: "h-t2-a", text: "equal a", createdAt: "2026-12-14T12:00:02.000Z" },
    { type: "thinking", id: "h-t2-b", text: "equal b", createdAt: "2026-12-14T12:00:02.000Z" },
  ];
  const notices = [
    {
      id: "n-t1",
      chatId: "chat-a",
      createdAt: "2026-12-14T12:00:01.000Z",
      level: "info",
      title: "At one",
      body: "notice body 1",
      operationId: "op-1",
    },
    {
      id: "n-t2",
      chatId: "chat-a",
      createdAt: "2026-12-14T12:00:02.000Z",
      level: "warning",
      title: "At two",
      body: "notice body 2",
      operationId: null,
    },
    {
      id: "n-bad",
      chatId: "chat-a",
      createdAt: "also-bad",
      level: "error",
      title: "Invalid",
      body: "undated notice",
      operationId: "op-bad",
    },
  ];
  const historyBefore = structuredClone(historyEntries);
  const noticesBefore = structuredClone(notices);

  const merged = mergeChatHistoryNotices(historyEntries, notices);
  assert.deepEqual(merged.map((entry) => entry.id), [
    "h-undated",
    "h-bad",
    "n-bad",
    "h-t1",
    "n-t1",
    "h-t2-a",
    "h-t2-b",
    "n-t2",
  ]);
  assert.deepEqual(merged.find((entry) => entry.id === "n-t1"), {
    type: "notice",
    id: "n-t1",
    createdAt: "2026-12-14T12:00:01.000Z",
    level: "info",
    title: "At one",
    body: "notice body 1",
    operationId: "op-1",
  });
  assert.deepEqual(historyEntries, historyBefore, "history input must not be mutated");
  assert.deepEqual(notices, noticesBefore, "notices input must not be mutated");
});

test("merged notice entries participate in cursor pagination and stale validation", () => {
  const entries = [
    { type: "message", id: "e1", role: "user", text: "one", createdAt: "2026-12-14T12:00:01.000Z" },
    { type: "message", id: "e2", role: "assistant", text: "two", createdAt: "2026-12-14T12:00:03.000Z" },
  ];
  const notices = [{
    id: "notice-mid",
    chatId: "chat-a",
    createdAt: "2026-12-14T12:00:02.000Z",
    level: "info",
    title: "Middle",
    body: "body",
    operationId: "op-1",
  }];
  const merged = mergeChatHistoryNotices(entries, notices);
  assert.deepEqual(merged.map((entry) => entry.id), ["e1", "notice-mid", "e2"]);

  const first = paginateChatHistory("chat-a", merged, { limit: 1 });
  assert.deepEqual(first.entries.map((entry) => entry.id), ["e2"]);
  assert.equal(typeof first.nextCursor, "string");
  const second = paginateChatHistory("chat-a", merged, { limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.entries.map((entry) => entry.id), ["notice-mid"]);
  assert.equal(typeof second.nextCursor, "string");
  const third = paginateChatHistory("chat-a", merged, { limit: 1, cursor: second.nextCursor });
  assert.deepEqual(third.entries.map((entry) => entry.id), ["e1"]);
  assert.equal(third.nextCursor, null);

  const all = [...first.entries, ...second.entries, ...third.entries].map((entry) => entry.id);
  assert.equal(new Set(all).size, 3);
  const stale = encodeChatHistoryCursor({ v: 1, chatId: "chat-a", before: "missing" });
  assert.throws(
    () => paginateChatHistory("chat-a", merged, { limit: 1, cursor: stale }),
    (error) => error.code === "invalid_chat_history_cursor",
  );
});

test("synthetic history from backend messages is deterministic and distinct", () => {
  const converted = historyEntriesFromMessages([
    { id: "m1", role: "user", text: "hello" },
    { id: "m2", role: "assistant", text: "world" },
    { id: "m3", role: "tool", text: "tool output" },
    { id: "m1", role: "assistant", text: "duplicate id" },
  ]);
  assert.deepEqual(converted, [
    { type: "message", id: "m1", role: "user", text: "hello" },
    { type: "message", id: "m2", role: "assistant", text: "world" },
    {
      type: "tool",
      id: "m3",
      toolCallId: "m3",
      name: "tool",
      args: "",
      output: "tool output",
      status: "done",
    },
    { type: "message", id: "m1-1", role: "assistant", text: "duplicate id" },
  ]);
});
