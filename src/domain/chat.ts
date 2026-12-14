export type ChatRole = "user" | "assistant" | "tool";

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

export type ChatEvent =
  | { type: "status"; chatId: string; busy: boolean }
  | { type: "delta"; chatId: string; text: string }
  | { type: "message"; chatId: string; message: ChatMessage }
  | { type: "error"; chatId: string; message: string };
