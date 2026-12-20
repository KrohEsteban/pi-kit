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
