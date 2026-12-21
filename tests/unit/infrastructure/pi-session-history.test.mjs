import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_CHAT_HISTORY_ARGS_CHARS,
  MAX_CHAT_HISTORY_COMPACTION_CHARS,
  MAX_CHAT_HISTORY_OUTPUT_CHARS,
  MAX_CHAT_HISTORY_TEXT_CHARS,
  MAX_CHAT_HISTORY_THINKING_CHARS,
} from "../../../dist/domain/chat-history.js";
import { mapLiveAgentMessage } from "../../../dist/infrastructure/pi-message-mapper.js";
import { PiSessionHistory } from "../../../dist/infrastructure/pi-session-history.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-session-history-"));
  const sessionsDirectory = join(root, "sessions");
  mkdirSync(sessionsDirectory, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, sessionsDirectory, history: new PiSessionHistory({ sessionsDirectory }) };
}

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function writeSession(sessionsDirectory, name, records) {
  writeFileSync(join(sessionsDirectory, name), jsonl(records));
}

function header(id, overrides = {}) {
  return {
    type: "session",
    version: 3,
    id,
    timestamp: "2026-12-14T12:00:00.000Z",
    cwd: "/home/user",
    ...overrides,
  };
}

test("v3 parser follows the active branch, maps structured entries, and omits ignored or orphan entries", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  const records = [
    header("chat-a"),
    {
      type: "message",
      id: "sys",
      parentId: null,
      timestamp: "2026-12-14T12:00:00.000Z",
      message: { role: "system", content: "", sections: {} },
    },
    {
      type: "message",
      id: "u1",
      parentId: "sys",
      timestamp: "2026-12-14T12:00:01.000Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", data: "abc", mimeType: "image/png" },
        ],
      },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-14T12:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "first thought" },
          { type: "thinking", thinking: "secret thought", redacted: true },
          { type: "text", text: "answer part" },
          {
            type: "toolCall",
            id: "call-1",
            name: "read",
            arguments: { path: "README.md" },
          },
          {
            type: "toolCall",
            id: "call-missing",
            name: "bash",
            arguments: { command: "sleep 1" },
          },
          {
            type: "toolCall",
            id: "call-error",
            name: "write",
            arguments: { path: "x" },
          },
        ],
      },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: "2026-12-14T12:00:03.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
    },
    {
      type: "message",
      id: "r2",
      parentId: "r1",
      timestamp: "2026-12-14T12:00:04.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-error",
        toolName: "write",
        content: [{ type: "text", text: "denied" }],
        isError: true,
      },
    },
    {
      type: "message",
      id: "r-orphan",
      parentId: "r2",
      timestamp: "2026-12-14T12:00:05.000Z",
      message: {
        role: "toolResult",
        toolCallId: "never-called",
        toolName: "read",
        content: [{ type: "text", text: "orphan" }],
        isError: false,
      },
    },
    { type: "usage", id: "usage-1", parentId: "r-orphan", timestamp: "2026-12-14T12:00:06.000Z", kind: "cache_warm" },
    { type: "custom", id: "custom-1", parentId: "usage-1", timestamp: "2026-12-14T12:00:07.000Z", customType: "x", data: {} },
    {
      type: "custom_message",
      id: "cm-1",
      parentId: "custom-1",
      timestamp: "2026-12-14T12:00:08.000Z",
      customType: "x",
      content: "hidden",
    },
    { type: "label", id: "label-1", parentId: "cm-1", timestamp: "2026-12-14T12:00:09.000Z", targetId: "u1", label: "x" },
    { type: "model_change", id: "model-1", parentId: "label-1", timestamp: "2026-12-14T12:00:10.000Z" },
    { type: "thinking_level_change", id: "think-1", parentId: "model-1", timestamp: "2026-12-14T12:00:11.000Z" },
    { type: "context_edit", id: "edit-1", parentId: "think-1", timestamp: "2026-12-14T12:00:12.000Z", targetId: "u1", replacement: null },
    { type: "branch_summary", id: "branch-1", parentId: "edit-1", timestamp: "2026-12-14T12:00:13.000Z", summary: "other" },
    { type: "unknown_future", id: "unknown-1", parentId: "branch-1", timestamp: "2026-12-14T12:00:14.000Z" },
    // Abandoned branch from u1: must not appear on the active leaf path.
    {
      type: "message",
      id: "abandoned",
      parentId: "u1",
      timestamp: "2026-12-14T12:00:14.500Z",
      message: { role: "assistant", content: [{ type: "text", text: "abandoned answer" }] },
    },
    {
      type: "message",
      id: "u2",
      parentId: "unknown-1",
      timestamp: "2026-12-14T12:00:15.000Z",
      message: { role: "user", content: "continue" },
    },
    {
      type: "compaction",
      id: "comp",
      parentId: "u2",
      timestamp: "2026-12-14T12:00:16.000Z",
      summary: "earlier work",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    {
      type: "message",
      id: "a2",
      parentId: "comp",
      timestamp: "2026-12-14T12:00:17.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "after compaction" }] },
    },
  ];
  writeSession(sessionsDirectory, "chat-a.jsonl", records);

  const result = history.read("chat-a");
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.entries, [
    { type: "message", id: "u1:0", role: "user", text: "look at this\n[image]", createdAt: "2026-12-14T12:00:01.000Z" },
    { type: "thinking", id: "a1:0", text: "first thought", createdAt: "2026-12-14T12:00:02.000Z" },
    { type: "message", id: "a1:2", role: "assistant", text: "answer part", createdAt: "2026-12-14T12:00:02.000Z" },
    {
      type: "tool",
      id: "a1:3",
      toolCallId: "call-1",
      name: "read",
      args: "{\"path\":\"README.md\"}",
      output: "file body",
      status: "done",
      createdAt: "2026-12-14T12:00:02.000Z",
    },
    {
      type: "tool",
      id: "a1:4",
      toolCallId: "call-missing",
      name: "bash",
      args: "{\"command\":\"sleep 1\"}",
      output: "",
      status: "running",
      createdAt: "2026-12-14T12:00:02.000Z",
    },
    {
      type: "tool",
      id: "a1:5",
      toolCallId: "call-error",
      name: "write",
      args: "{\"path\":\"x\"}",
      output: "denied",
      status: "error",
      createdAt: "2026-12-14T12:00:02.000Z",
    },
    { type: "message", id: "u2:0", role: "user", text: "continue", createdAt: "2026-12-14T12:00:15.000Z" },
    { type: "compaction", id: "comp:compaction", summary: "earlier work", createdAt: "2026-12-14T12:00:16.000Z" },
    { type: "message", id: "a2:0", role: "assistant", text: "after compaction", createdAt: "2026-12-14T12:00:17.000Z" },
  ]);
  assert.deepEqual(result.legacyMessages, [
    { id: "message-1", role: "user", text: "look at this\n[image]" },
    { id: "message-2", role: "assistant", text: "answer part\n[tool: read]\n[tool: bash]\n[tool: write]" },
    { id: "message-3", role: "tool", text: "file body" },
    { id: "message-4", role: "tool", text: "denied" },
    { id: "message-5", role: "tool", text: "orphan" },
    { id: "message-6", role: "user", text: "continue" },
    { id: "message-7", role: "assistant", text: "after compaction" },
  ]);
  assert.ok(!JSON.stringify(result.entries).includes("abandoned answer"));
  assert.ok(!JSON.stringify(result.entries).includes("secret thought"));
});

test("structured history matches live logical messages and keeps legacy tool mapping", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  const sessionMessages = [
    {
      role: "user",
      content: [{ type: "text", text: "run the tools" }],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "planning" },
        { type: "text", text: "working" },
        { type: "toolCall", id: "call-ok", name: "read", arguments: { path: "README.md" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call-ok",
      content: [{ type: "text", text: "ok body" }],
      isError: false,
    },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-error", name: "bash", arguments: { command: "false" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call-error",
      content: [{ type: "text", text: "failed body" }],
      isError: true,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "final answer" }],
    },
  ];
  writeSession(sessionsDirectory, "chat-parity.jsonl", [
    header("chat-parity"),
    ...sessionMessages.map((message, index) => ({
      type: "message",
      id: `entry-${index}`,
      parentId: index === 0 ? null : `entry-${index - 1}`,
      timestamp: new Date(Date.UTC(2026, 11, 14, 12, 0, index)).toISOString(),
      message,
    })),
  ]);

  const result = history.read("chat-parity");
  assert.equal(result.kind, "ok");
  assert.deepEqual(
    result.entries.map((entry) => entry.type === "tool"
      ? `tool:${entry.toolCallId}:${entry.status}`
      : entry.type === "message"
        ? `message:${entry.role}:${entry.text}`
        : entry.type),
    [
      "message:user:run the tools",
      "thinking",
      "message:assistant:working",
      "tool:call-ok:done",
      "tool:call-error:error",
      "message:assistant:final answer",
    ],
  );
  assert.ok(result.entries.every((entry) => entry.type !== "toolResult"));

  const liveMessages = sessionMessages.flatMap((message, index) => {
    const mapped = mapLiveAgentMessage(message, `live-${index}`);
    return mapped === null ? [] : [mapped];
  });
  assert.deepEqual(
    result.entries
      .filter((entry) => entry.type === "message")
      .map((entry) => ({ role: entry.role, text: entry.text })),
    liveMessages.map((message) => ({ role: message.role, text: message.text })),
  );

  assert.deepEqual(result.legacyMessages, [
    { id: "message-0", role: "user", text: "run the tools" },
    { id: "message-1", role: "assistant", text: "working\n[tool: read]" },
    { id: "message-2", role: "tool", text: "ok body" },
    { id: "message-3", role: "assistant", text: "[tool: bash]" },
    { id: "message-4", role: "tool", text: "failed body" },
    { id: "message-5", role: "assistant", text: "final answer" },
  ]);
});

test("record timestamps map to createdAt with inheritance and undated fallback", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  const t1 = "2026-12-14T12:00:01.000Z";
  const t3 = "2026-12-14T12:00:03.000Z";
  const t4 = "2026-12-14T12:00:04.000Z";
  writeSession(sessionsDirectory, "chat-timestamps.jsonl", [
    header("chat-timestamps"),
    {
      type: "message",
      id: "u0",
      parentId: null,
      message: { role: "user", content: "undated root" },
    },
    {
      type: "message",
      id: "u1",
      parentId: "u0",
      timestamp: t1,
      message: { role: "user", content: "timed" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "not-a-timestamp",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reasoning" },
          { type: "text", text: "answer" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
        ],
      },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: t3,
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "body" }],
        isError: false,
      },
    },
    { type: "compaction", id: "comp", parentId: "r1", timestamp: t4, summary: "summary" },
    {
      type: "message",
      id: "u2",
      parentId: "comp",
      timestamp: "",
      message: { role: "user", content: "inherits" },
    },
  ]);

  const result = history.read("chat-timestamps");
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.entries, [
    { type: "message", id: "u0:0", role: "user", text: "undated root" },
    { type: "message", id: "u1:0", role: "user", text: "timed", createdAt: t1 },
    { type: "thinking", id: "a1:0", text: "reasoning", createdAt: t1 },
    { type: "message", id: "a1:1", role: "assistant", text: "answer", createdAt: t1 },
    {
      type: "tool",
      id: "a1:2",
      toolCallId: "call-1",
      name: "read",
      args: "{\"path\":\"README.md\"}",
      output: "body",
      status: "done",
      createdAt: t1,
    },
    { type: "compaction", id: "comp:compaction", summary: "summary", createdAt: t4 },
    { type: "message", id: "u2:0", role: "user", text: "inherits", createdAt: t4 },
  ]);
});

test("v1 linear sessions treat a missing version as 1 and synthesize line-based ids", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  writeSession(sessionsDirectory, "chat-v1.jsonl", [
    { type: "session", id: "chat-v1" },
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
  ]);
  const result = history.read("chat-v1");
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.entries, [
    { type: "message", id: "line-2:0", role: "user", text: "hi" },
    { type: "message", id: "line-3:0", role: "assistant", text: "hello" },
  ]);
});

test("v2 tree sessions resolve the last entry as the leaf", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  writeSession(sessionsDirectory, "chat-v2.jsonl", [
    { type: "session", version: 2, id: "chat-v2" },
    { type: "message", id: "root", parentId: null, message: { role: "user", content: "hello" } },
    { type: "message", id: "reply", parentId: "root", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
  ]);
  const result = history.read("chat-v2");
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.entries.map((entry) => entry.id), ["root:0", "reply:0"]);
});

test("parser tolerates malformed and truncated lines and guards missing parents and cycles", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  const content = [
    JSON.stringify(header("chat-malformed")),
    "not json at all",
    JSON.stringify({ type: "message", id: "root", parentId: null, message: { role: "user", content: "safe" } }),
    JSON.stringify({ type: "message", id: "child", parentId: "missing-parent", message: { role: "assistant", content: [{ type: "text", text: "partial chain" }] } }),
    JSON.stringify({ type: "message", id: "cycle-a", parentId: "cycle-b", message: { role: "user", content: "a" } }),
    JSON.stringify({ type: "message", id: "cycle-b", parentId: "cycle-a", message: { role: "user", content: "b" } }),
    '{"type":"message","id":"truncated"',
  ].join("\n");
  writeFileSync(join(sessionsDirectory, "chat-malformed.jsonl"), content);

  const result = history.read("chat-malformed");
  assert.equal(result.kind, "ok");
  // The last valid entry becomes the leaf; its cycle is guarded and only the reachable
  // segment is shown (no infinite loop, no crash).
  assert.deepEqual(result.entries.map((entry) => entry.text), ["a", "b"]);
});

test("parser returns ok empty for absent, empty, and whitespace-only files", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  assert.deepEqual(history.read("missing-chat"), { kind: "ok", entries: [], legacyMessages: [] });

  writeFileSync(join(sessionsDirectory, "empty-chat.jsonl"), "");
  assert.deepEqual(history.read("empty-chat"), { kind: "ok", entries: [], legacyMessages: [] });

  writeFileSync(join(sessionsDirectory, "blank-chat.jsonl"), "  \n\n");
  assert.deepEqual(history.read("blank-chat"), { kind: "ok", entries: [], legacyMessages: [] });

  writeFileSync(join(sessionsDirectory, "header-only.jsonl"), `${JSON.stringify(header("header-only"))}\n`);
  assert.deepEqual(history.read("header-only"), { kind: "ok", entries: [], legacyMessages: [] });
});

test("parser falls back for missing headers, unsupported versions, corrupt content, and unreadable paths", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  writeFileSync(
    join(sessionsDirectory, "no-header.jsonl"),
    `${JSON.stringify({ type: "message", id: "x", message: { role: "user", content: "hi" } })}\n`,
  );
  assert.deepEqual(history.read("no-header"), { kind: "fallback" });

  writeFileSync(join(sessionsDirectory, "corrupt.jsonl"), "not json\nstill not json\n");
  assert.deepEqual(history.read("corrupt"), { kind: "fallback" });

  writeSession(sessionsDirectory, "future.jsonl", [header("future", { version: 4 })]);
  assert.deepEqual(history.read("future"), { kind: "fallback" });

  writeSession(sessionsDirectory, "bad-version.jsonl", [header("bad-version", { version: "3" })]);
  assert.deepEqual(history.read("bad-version"), { kind: "fallback" });

  assert.deepEqual(history.read("../escape"), { kind: "fallback" });

  const invalid = new PiSessionHistory({ sessionsDirectory: join(sessionsDirectory, "not-a-directory") });
  writeFileSync(join(sessionsDirectory, "not-a-directory"), "file");
  assert.deepEqual(invalid.read("chat-a"), { kind: "fallback" });
});

test("parser resolves direct and timestamped session files and picks the newest candidate", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  writeSession(sessionsDirectory, "chat-direct.jsonl", [
    header("chat-direct"),
    { type: "message", id: "direct", parentId: null, message: { role: "user", content: "direct" } },
  ]);
  assert.deepEqual(history.read("chat-direct").entries.map((entry) => entry.text), ["direct"]);

  const older = join(sessionsDirectory, "2026-01-01_chat-multi.jsonl");
  const newer = join(sessionsDirectory, "2026-02-01_chat-multi.jsonl");
  writeSession(sessionsDirectory, "2026-01-01_chat-multi.jsonl", [
    header("chat-multi"),
    { type: "message", id: "old", parentId: null, message: { role: "user", content: "older" } },
  ]);
  writeSession(sessionsDirectory, "2026-02-01_chat-multi.jsonl", [
    header("chat-multi"),
    { type: "message", id: "new", parentId: null, message: { role: "user", content: "newer" } },
  ]);
  utimesSync(older, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
  utimesSync(newer, new Date("2026-02-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"));
  assert.deepEqual(history.read("chat-multi").entries.map((entry) => entry.text), ["newer"]);

  // A suffix match for another chat id must not leak into this chat.
  writeSession(sessionsDirectory, "2026-03-01_other-chat.jsonl", [
    header("other-chat"),
    { type: "message", id: "other", parentId: null, message: { role: "user", content: "other" } },
  ]);
  assert.deepEqual(history.read("chat-nope"), { kind: "ok", entries: [], legacyMessages: [] });
});

test("parser bounds long text, thinking, args, output, and compaction fields", (t) => {
  const { sessionsDirectory, history } = fixture(t);
  const long = "x".repeat(25_000);
  writeSession(sessionsDirectory, "chat-bounds.jsonl", [
    header("chat-bounds"),
    { type: "message", id: "u", parentId: null, message: { role: "user", content: long } },
    {
      type: "message",
      id: "a",
      parentId: "u",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: long },
          { type: "text", text: long },
          { type: "toolCall", id: "call", name: "tool", arguments: { payload: long } },
        ],
      },
    },
    {
      type: "message",
      id: "r",
      parentId: "a",
      message: { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: long }], isError: false },
    },
    { type: "compaction", id: "c", parentId: "r", summary: long },
  ]);
  const result = history.read("chat-bounds");
  assert.equal(result.kind, "ok");
  const [user, thinking, text, tool, compaction] = result.entries;
  assert.ok(user.text.startsWith("x".repeat(MAX_CHAT_HISTORY_TEXT_CHARS)));
  assert.ok(user.text.endsWith("\n[truncated]"));
  assert.ok(thinking.text.startsWith("x".repeat(MAX_CHAT_HISTORY_THINKING_CHARS)));
  assert.ok(thinking.text.endsWith("\n[truncated]"));
  assert.ok(text.text.startsWith("x".repeat(MAX_CHAT_HISTORY_TEXT_CHARS)));
  assert.ok(text.text.endsWith("\n[truncated]"));
  assert.equal(tool.args.length, MAX_CHAT_HISTORY_ARGS_CHARS + "\n[truncated]".length);
  assert.equal(tool.output.length, MAX_CHAT_HISTORY_OUTPUT_CHARS + "\n[truncated]".length);
  assert.equal(compaction.summary.length, MAX_CHAT_HISTORY_COMPACTION_CHARS + "\n[truncated]".length);
});
