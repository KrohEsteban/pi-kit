import type { ExtensionUiRequest, ExtensionUiResolvedReason } from "./extension-ui.js";

export const DEFAULT_CHAT_LIST_LIMIT = 30;
export const MAX_CHAT_LIST_LIMIT = 100;
export const MAX_CHAT_FILTER_CHARS = 200;

export type ChatRole = "user" | "assistant" | "tool";

export type PromptDisposition = "started" | "queued" | "handled";

export const DEFAULT_PROMPT_DISPOSITION: PromptDisposition = "started";

export interface PromptAcceptedResponse {
  accepted: true;
  disposition: PromptDisposition;
}

export function normalizePromptDisposition(value: unknown): PromptDisposition {
  if (value === "started" || value === "queued" || value === "handled") return value;
  return DEFAULT_PROMPT_DISPOSITION;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  busy: boolean;
}

export interface ChatContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ChatSnapshot {
  summary: ChatSummary;
  messages: ChatMessage[];
  notices: ChatNotice[];
  context: ChatContextUsage | null;
}

export interface ChatNotice {
  id: string;
  chatId: string;
  createdAt: string;
  level: "info" | "warning" | "error";
  title: string;
  body: string;
  operationId: string | null;
}

export interface ChatListCursor {
  updatedAt: string;
  id: string;
}

export interface ChatListQuery {
  limit?: unknown;
  cursor?: unknown;
  q?: unknown;
}

export interface ChatListPage {
  sessions: ChatSummary[];
  nextCursor: string | null;
}

export interface ImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

export type ToolEventStatus = "running" | "done" | "error";

export interface PiCommand {
  name: string;
  description: string;
  source: string;
}

export type ChatEvent =
  | { type: "status"; chatId: string; busy: boolean }
  | { type: "delta"; chatId: string; text: string }
  | { type: "thinking"; chatId: string; text: string }
  | {
    type: "tool";
    chatId: string;
    toolCallId: string;
    name: string;
    status: ToolEventStatus;
    args: string;
    output?: string;
    durationMs?: number;
  }
  | { type: "notice"; chatId: string; message: string; level: "info" | "warning" | "error"; noticeId?: string }
  | { type: "context"; chatId: string; tokens: number | null; contextWindow: number; percent: number | null }
  | {
    type: "compaction";
    chatId: string;
    phase: "start" | "end";
    reason: string;
    aborted?: boolean;
    errorMessage?: string;
  }
  | { type: "message"; chatId: string; message: ChatMessage }
  | { type: "ui_request"; chatId: string; request: ExtensionUiRequest }
  | { type: "ui_resolved"; chatId: string; requestId: string; reason: ExtensionUiResolvedReason }
  | { type: "error"; chatId: string; message: string };
