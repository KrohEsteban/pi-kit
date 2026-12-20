import { isInEngineScope, type EngineScopeDeps } from "./engine-scope.js";

const CHAT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type UpdateOrigin =
  | { kind: "in-tree"; chatId: string | null; sessionId: string | null }
  | { kind: "terminal" };

export interface UpdateOriginDeps extends EngineScopeDeps {}

export function validUpdateChatId(value: unknown): string | null {
  if (typeof value !== "string" || !CHAT_ID_PATTERN.test(value)) return null;
  return value;
}

/**
 * Classifies the caller as an engine-managed process (chat, delegation child, bash tool) or an
 * external terminal. The environment marker, current cgroup, and `/proc` ancestry are checked
 * through the shared engine-scope detector.
 */
export function detectUpdateOrigin(deps: UpdateOriginDeps): UpdateOrigin {
  if (!isInEngineScope(deps)) return { kind: "terminal" };
  const chatId = validUpdateChatId(deps.env.PI_KIT_CHAT_ID);
  return {
    kind: "in-tree",
    chatId,
    sessionId: chatId,
  };
}
