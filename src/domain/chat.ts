export type ChatRole = "user" | "assistant" | "tool";

export type PromptDisposition = "started" | "queued" | "handled";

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

export interface ChatSnapshot {
  summary: ChatSummary;
  messages: ChatMessage[];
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
  | { type: "notice"; chatId: string; message: string; level: "info" | "warning" | "error" }
  | { type: "message"; chatId: string; message: ChatMessage }
  | { type: "error"; chatId: string; message: string };
