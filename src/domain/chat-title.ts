import { AppError } from "./errors.js";

export const DEFAULT_CHAT_TITLE = "New chat";
export const MAX_CHAT_TITLE_CHARS = 200;
export const MAX_DERIVED_CHAT_TITLE_CHARS = 80;

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/;
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/g;

function invalidTitle(): AppError {
  return new AppError(
    "invalid_chat_title",
    `Chat title must be a non-empty string of at most ${MAX_CHAT_TITLE_CHARS} characters without control characters`,
    400,
  );
}

export function validateChatTitle(raw: unknown): string {
  if (typeof raw !== "string" || CONTROL_CHARACTER.test(raw)) throw invalidTitle();
  const title = raw.trim();
  if (title.length === 0 || title.length > MAX_CHAT_TITLE_CHARS) throw invalidTitle();
  return title;
}

export function deriveChatTitle(prompt: string, fallback: string = DEFAULT_CHAT_TITLE): string {
  const normalized = prompt.replace(CONTROL_CHARACTERS, " ").trim();
  if (normalized.length === 0) return fallback;
  const title = normalized.slice(0, MAX_DERIVED_CHAT_TITLE_CHARS).trim();
  return title.length > 0 ? title : fallback;
}
