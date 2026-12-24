import type { ChatContextUsage, ChatMessage, ChatNotice, ChatSummary } from "./chat.js";
import { AppError } from "./errors.js";

export const DEFAULT_CHAT_HISTORY_LIMIT = 30;
export const MAX_CHAT_HISTORY_LIMIT = 100;
export const MAX_CHAT_HISTORY_CURSOR_CHARS = 512;
export const MAX_CHAT_HISTORY_TEXT_CHARS = 20_000;
export const MAX_CHAT_HISTORY_THINKING_CHARS = 20_000;
export const MAX_CHAT_HISTORY_COMPACTION_CHARS = 20_000;
export const MAX_CHAT_HISTORY_ARGS_CHARS = 600;
export const MAX_CHAT_HISTORY_OUTPUT_CHARS = 2_000;

export type ChatHistoryToolStatus = "running" | "done" | "error";

export interface ChatHistoryMessageEntry {
  type: "message";
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
}

export interface ChatHistoryThinkingEntry {
  type: "thinking";
  id: string;
  text: string;
  createdAt?: string;
}

export interface ChatHistoryToolEntry {
  type: "tool";
  id: string;
  toolCallId: string;
  name: string;
  args: string;
  output: string;
  status: ChatHistoryToolStatus;
  createdAt?: string;
}

export interface ChatHistoryCompactionEntry {
  type: "compaction";
  id: string;
  summary: string;
  createdAt?: string;
}

export interface ChatHistoryNoticeEntry {
  type: "notice";
  id: string;
  createdAt: string;
  level: ChatNotice["level"];
  title: string;
  body: string;
  operationId: string | null;
}

export type ChatHistoryEntry =
  | ChatHistoryMessageEntry
  | ChatHistoryThinkingEntry
  | ChatHistoryToolEntry
  | ChatHistoryCompactionEntry
  | ChatHistoryNoticeEntry;

export interface ChatHistoryPage {
  entries: ChatHistoryEntry[];
  nextCursor: string | null;
  noticesMerged?: boolean;
}

export interface ChatHistorySnapshot {
  summary: ChatSummary;
  history: ChatHistoryPage;
  notices: ChatNotice[];
  context: ChatContextUsage | null;
}

export interface ChatHistoryQuery {
  limit?: unknown;
  cursor?: unknown;
}

export interface ChatHistoryCursor {
  v: 1;
  chatId: string;
  before: string;
}

function invalidCursor(message = "cursor is invalid"): AppError {
  return new AppError("invalid_chat_history_cursor", message, 400);
}

export function validateChatHistoryLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_CHAT_HISTORY_LIMIT;
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && /^[0-9]+$/.test(raw)) {
    value = Number(raw);
  } else {
    throw new AppError(
      "invalid_chat_history_limit",
      `limit must be an integer between 1 and ${MAX_CHAT_HISTORY_LIMIT}`,
      400,
    );
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CHAT_HISTORY_LIMIT) {
    throw new AppError(
      "invalid_chat_history_limit",
      `limit must be an integer between 1 and ${MAX_CHAT_HISTORY_LIMIT}`,
      400,
    );
  }
  return value;
}

export function encodeChatHistoryCursor(cursor: ChatHistoryCursor): string {
  return Buffer.from(
    JSON.stringify({ v: 1, chatId: cursor.chatId, before: cursor.before }),
    "utf8",
  ).toString("base64url");
}

export function decodeChatHistoryCursor(raw: unknown): ChatHistoryCursor | null {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > MAX_CHAT_HISTORY_CURSOR_CHARS
    || !/^[A-Za-z0-9_-]+$/.test(raw)
  ) {
    throw invalidCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalidCursor();
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1
    || typeof record.chatId !== "string"
    || record.chatId.length === 0
    || record.chatId.length > MAX_CHAT_HISTORY_CURSOR_CHARS
    || typeof record.before !== "string"
    || record.before.length === 0
    || record.before.length > MAX_CHAT_HISTORY_CURSOR_CHARS
  ) {
    throw invalidCursor();
  }
  return { v: 1, chatId: record.chatId, before: record.before };
}

export function boundHistoryText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n[truncated]`;
}

export function paginateChatHistory(
  chatId: string,
  entries: ChatHistoryEntry[],
  query: ChatHistoryQuery = {},
): ChatHistoryPage {
  const limit = validateChatHistoryLimit(query.limit);
  const cursor = decodeChatHistoryCursor(query.cursor);
  let end = entries.length;
  if (cursor !== null) {
    if (cursor.chatId !== chatId) throw invalidCursor();
    const boundary = entries.findIndex((entry) => entry.id === cursor.before);
    if (boundary < 0) throw invalidCursor("cursor is stale");
    end = boundary;
  }
  const start = Math.max(0, end - limit);
  const pageEntries = entries.slice(start, end);
  const first = pageEntries[0];
  const nextCursor = start > 0 && first !== undefined
    ? encodeChatHistoryCursor({ v: 1, chatId, before: first.id })
    : null;
  return { entries: pageEntries, nextCursor };
}

function parsedTimestamp(value: string | undefined): number | null {
  if (value === undefined || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Converts durable notices to timeline entries and merges them with history entries in
 * ascending chronological order without mutating either input. Undated or invalid entries
 * sort before dated ones; equal timestamps keep history entries before notices and preserve
 * source order within each input.
 */
export function mergeChatHistoryNotices(
  entries: ChatHistoryEntry[],
  notices: ChatNotice[],
): ChatHistoryEntry[] {
  const merged: Array<{
    source: "history" | "notice";
    index: number;
    timestamp: number | null;
    entry: ChatHistoryEntry;
  }> = [];
  for (const [index, entry] of entries.entries()) {
    merged.push({
      source: "history",
      index,
      timestamp: parsedTimestamp(entry.createdAt),
      entry,
    });
  }
  for (const [index, notice] of notices.entries()) {
    const entry: ChatHistoryNoticeEntry = {
      type: "notice",
      id: notice.id,
      createdAt: notice.createdAt,
      level: notice.level,
      title: notice.title,
      body: notice.body,
      operationId: notice.operationId,
    };
    merged.push({
      source: "notice",
      index,
      timestamp: parsedTimestamp(notice.createdAt),
      entry,
    });
  }
  merged.sort((left, right) => {
    if (left.timestamp !== null && right.timestamp !== null) {
      if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
    } else if (left.timestamp === null && right.timestamp !== null) {
      return -1;
    } else if (left.timestamp !== null && right.timestamp === null) {
      return 1;
    }
    if (left.source !== right.source) return left.source === "history" ? -1 : 1;
    return left.index - right.index;
  });
  return merged.map((item) => item.entry);
}

export function historyEntriesFromMessages(messages: ChatMessage[]): ChatHistoryEntry[] {
  const entries: ChatHistoryEntry[] = [];
  const usedIds = new Set<string>();
  const uniqueId = (rawId: string, index: number): string => {
    const base = rawId.length > 0 ? rawId : `message-${index}`;
    let candidate = base;
    let suffix = 1;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };
  for (const [index, message] of messages.entries()) {
    const id = uniqueId(message.id, index);
    if (message.role === "tool") {
      entries.push({
        type: "tool",
        id,
        toolCallId: id,
        name: "tool",
        args: "",
        output: boundHistoryText(message.text, MAX_CHAT_HISTORY_OUTPUT_CHARS),
        status: "done",
      });
      continue;
    }
    entries.push({
      type: "message",
      id,
      role: message.role,
      text: boundHistoryText(message.text, MAX_CHAT_HISTORY_TEXT_CHARS),
    });
  }
  return entries;
}
