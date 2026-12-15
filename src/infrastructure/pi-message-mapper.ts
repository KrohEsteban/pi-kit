import type { ChatMessage, ChatRole } from "../domain/chat.js";

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
}

export interface AgentMessage {
  role?: string;
  content?: string | ContentBlock[];
  stopReason?: string;
  errorMessage?: string;
}

const MAX_MESSAGE_LENGTH = 20_000;

function textFromContent(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.flatMap((block) => {
    if (block.type === "text" && typeof block.text === "string") return [block.text];
    if (block.type === "image") return ["[image]"];
    if (block.type === "toolCall" && typeof block.name === "string") return [`[tool: ${block.name}]`];
    return [];
  }).join("\n");
}

export function mapAgentMessage(message: AgentMessage, id: string): ChatMessage | null {
  const roles: Record<string, ChatRole> = { user: "user", assistant: "assistant", toolResult: "tool" };
  const role = roles[message.role ?? ""];
  if (role === undefined) return null;
  const text = textFromContent(message).trim();
  if (text.length === 0) return null;
  return {
    id,
    role,
    text: text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}\n[truncated]` : text,
  };
}
