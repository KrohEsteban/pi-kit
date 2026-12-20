import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SessionHistoryReadResult, SessionHistoryReader } from "../application/ports.js";
import type { ChatMessage } from "../domain/chat.js";
import {
  boundHistoryText,
  MAX_CHAT_HISTORY_ARGS_CHARS,
  MAX_CHAT_HISTORY_COMPACTION_CHARS,
  MAX_CHAT_HISTORY_OUTPUT_CHARS,
  MAX_CHAT_HISTORY_TEXT_CHARS,
  MAX_CHAT_HISTORY_THINKING_CHARS,
  type ChatHistoryEntry,
  type ChatHistoryToolEntry,
} from "../domain/chat-history.js";
import type { RuntimePaths } from "../domain/config.js";
import { mapAgentMessage, type AgentMessage } from "./pi-message-mapper.js";

const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUPPORTED_SESSION_VERSIONS = new Set([1, 2, 3]);
const OK_EMPTY: SessionHistoryReadResult = { kind: "ok", entries: [], legacyMessages: [] };
const FALLBACK: SessionHistoryReadResult = { kind: "fallback" };

type JsonRecord = Record<string, unknown>;

interface ParsedLine {
  line: number;
  record: JsonRecord;
}

interface ChainEntry {
  entryId: string;
  record: JsonRecord;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentText(content: unknown, imagesAsPlaceholders: boolean): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (imagesAsPlaceholders && block.type === "image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

function validRecordTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

function toolArgsText(args: unknown): string {
  try {
    const serialized = JSON.stringify(args ?? {});
    return typeof serialized === "string" ? serialized : "{}";
  } catch {
    return "{}";
  }
}

function readSessionFile(paths: Pick<RuntimePaths, "sessionsDirectory">, chatId: string): string | null {
  const directory = resolve(paths.sessionsDirectory);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const candidates: Array<{ path: string; mtimeMs: number; name: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name !== `${chatId}.jsonl` && !name.endsWith(`_${chatId}.jsonl`)) continue;
    const path = resolve(directory, name);
    if (!path.startsWith(`${directory}${sep}`)) continue;
    const stats = statSync(path);
    if (!stats.isFile()) continue;
    candidates.push({ path, mtimeMs: stats.mtimeMs, name });
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => (
    right.mtimeMs - left.mtimeMs
    || right.name.localeCompare(left.name)
  ));
  return candidates[0]?.path ?? null;
}

function parseLines(raw: string): ParsedLine[] {
  const parsed: ParsedLine[] = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(value) || typeof value.type !== "string") continue;
    parsed.push({ line: index + 1, record: value });
  }
  return parsed;
}

function activeBranch(records: ParsedLine[]): ChainEntry[] {
  const byId = new Map<string, ChainEntry>();
  let leaf: ChainEntry | null = null;
  for (const { record } of records) {
    if (typeof record.id !== "string" || record.id.length === 0) continue;
    const item: ChainEntry = { entryId: record.id, record };
    byId.set(record.id, item);
    leaf = item;
  }
  if (leaf === null) return [];
  const chain: ChainEntry[] = [];
  const visited = new Set<string>();
  let current: ChainEntry | undefined = leaf;
  while (current !== undefined) {
    if (visited.has(current.entryId)) break;
    visited.add(current.entryId);
    chain.push(current);
    const parentId = current.record.parentId;
    if (typeof parentId !== "string" || parentId.length === 0) break;
    current = byId.get(parentId);
  }
  chain.reverse();
  return chain;
}

function linearBranch(records: ParsedLine[]): ChainEntry[] {
  return records.map(({ line, record }) => ({
    entryId: typeof record.id === "string" && record.id.length > 0 ? record.id : `line-${line}`,
    record,
  }));
}

function mapChain(chain: ChainEntry[]): { entries: ChatHistoryEntry[]; legacyMessages: ChatMessage[] } {
  const entries: ChatHistoryEntry[] = [];
  const pendingTools = new Map<string, ChatHistoryToolEntry[]>();
  const registerTool = (toolCallId: string, tool: ChatHistoryToolEntry): void => {
    const queue = pendingTools.get(toolCallId);
    if (queue === undefined) pendingTools.set(toolCallId, [tool]);
    else queue.push(tool);
  };
  const takeTool = (toolCallId: string): ChatHistoryToolEntry | undefined => {
    const queue = pendingTools.get(toolCallId);
    if (queue === undefined || queue.length === 0) return undefined;
    const tool = queue.shift();
    if (queue.length === 0) pendingTools.delete(toolCallId);
    return tool;
  };

  let previousTimestamp: string | undefined;
  for (const item of chain) {
    const record = item.record;
    const base = item.entryId;
    const recordTimestamp = validRecordTimestamp(record.timestamp);
    if (recordTimestamp !== undefined) previousTimestamp = recordTimestamp;
    const createdAt = recordTimestamp ?? previousTimestamp;
    const timestampFields = createdAt === undefined ? {} : { createdAt };
    if (record.type === "message") {
      const message = record.message;
      if (!isRecord(message)) continue;
      const role = message.role;
      if (role === "user") {
        const text = contentText(message.content, true).trim();
        if (text.length > 0) {
          entries.push({
            type: "message",
            id: `${base}:0`,
            role: "user",
            text: boundHistoryText(text, MAX_CHAT_HISTORY_TEXT_CHARS),
            ...timestampFields,
          });
        }
        continue;
      }
      if (role === "assistant") {
        const blocks: unknown[] = Array.isArray(message.content)
          ? message.content
          : typeof message.content === "string"
            ? [{ type: "text", text: message.content }]
            : [];
        for (const [blockIndex, block] of blocks.entries()) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string") {
            const text = block.text.trim();
            if (text.length === 0) continue;
            entries.push({
              type: "message",
              id: `${base}:${blockIndex}`,
              role: "assistant",
              text: boundHistoryText(text, MAX_CHAT_HISTORY_TEXT_CHARS),
              ...timestampFields,
            });
          } else if (block.type === "thinking") {
            if (block.redacted === true || typeof block.thinking !== "string") continue;
            const text = block.thinking.trim();
            if (text.length === 0) continue;
            entries.push({
              type: "thinking",
              id: `${base}:${blockIndex}`,
              text: boundHistoryText(text, MAX_CHAT_HISTORY_THINKING_CHARS),
              ...timestampFields,
            });
          } else if (block.type === "toolCall") {
            const toolCallId = typeof block.id === "string" && block.id.length > 0
              ? block.id
              : `${base}:${blockIndex}`;
            const name = typeof block.name === "string" && block.name.length > 0 ? block.name : "tool";
            const tool: ChatHistoryToolEntry = {
              type: "tool",
              id: `${base}:${blockIndex}`,
              toolCallId,
              name,
              args: boundHistoryText(toolArgsText(block.arguments), MAX_CHAT_HISTORY_ARGS_CHARS),
              output: "",
              status: "running",
              ...timestampFields,
            };
            entries.push(tool);
            registerTool(toolCallId, tool);
          }
        }
        continue;
      }
      if (role === "toolResult") {
        const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
        if (toolCallId.length === 0) continue;
        const tool = takeTool(toolCallId);
        if (tool === undefined) continue;
        tool.output = boundHistoryText(
          contentText(message.content, true),
          MAX_CHAT_HISTORY_OUTPUT_CHARS,
        );
        tool.status = message.isError === true ? "error" : "done";
        continue;
      }
      continue;
    }
    if (record.type === "compaction") {
      const summary = typeof record.summary === "string" ? record.summary : "";
      entries.push({
        type: "compaction",
        id: `${base}:compaction`,
        summary: boundHistoryText(summary, MAX_CHAT_HISTORY_COMPACTION_CHARS),
        ...timestampFields,
      });
    }
  }

  const legacyMessages: ChatMessage[] = [];
  let messageIndex = 0;
  for (const item of chain) {
    if (item.record.type !== "message") continue;
    const message = item.record.message;
    const index = messageIndex;
    messageIndex += 1;
    if (!isRecord(message)) continue;
    const mapped = mapAgentMessage(message as AgentMessage, `message-${index}`);
    if (mapped !== null) legacyMessages.push(mapped);
  }

  return { entries, legacyMessages };
}

function parseSessionContent(raw: string): SessionHistoryReadResult {
  const parsed = parseLines(raw);
  const header = parsed.find(({ record }) => record.type === "session");
  if (header === undefined) return FALLBACK;
  const version = header.record.version === undefined ? 1 : header.record.version;
  if (
    typeof version !== "number"
    || !Number.isInteger(version)
    || !SUPPORTED_SESSION_VERSIONS.has(version)
  ) {
    return FALLBACK;
  }
  const records = parsed.filter(({ line, record }) => (
    line > header.line
    && record.type !== "session"
  ));
  const chain = version === 1 ? linearBranch(records) : activeBranch(records);
  const { entries, legacyMessages } = mapChain(chain);
  return { kind: "ok", entries, legacyMessages };
}

export class PiSessionHistory implements SessionHistoryReader {
  public constructor(private readonly paths: Pick<RuntimePaths, "sessionsDirectory">) {}

  public read(chatId: string): SessionHistoryReadResult {
    if (!SAFE_CHAT_ID.test(chatId)) return FALLBACK;
    let path: string | null;
    try {
      path = readSessionFile(this.paths, chatId);
    } catch {
      return FALLBACK;
    }
    if (path === null) return OK_EMPTY;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return FALLBACK;
    }
    if (raw.trim().length === 0) return OK_EMPTY;
    return parseSessionContent(raw);
  }
}
