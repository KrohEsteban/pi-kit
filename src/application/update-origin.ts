import type { EngineRecord } from "../domain/update.js";

const CHAT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const ENGINE_PID_PATTERN = /^[1-9][0-9]*$/;
const MAX_ANCESTOR_HOPS = 64;

export type UpdateOrigin =
  | { kind: "in-tree"; chatId: string | null; sessionId: string | null }
  | { kind: "terminal" };

export interface UpdateOriginDeps {
  env: NodeJS.ProcessEnv;
  currentPid: number;
  liveness: {
    currentBootId(): string | null;
    isAlive(pid: number, starttime: string | null, bootId: string | null): boolean;
    readParentPid(pid: number): number | null;
  };
  readEngineRecord(): EngineRecord | null;
}

export function validUpdateChatId(value: unknown): string | null {
  if (typeof value !== "string" || !CHAT_ID_PATTERN.test(value)) return null;
  return value;
}

function hasEngineEnvMarker(env: NodeJS.ProcessEnv): boolean {
  const raw = env.PI_KIT_ENGINE_PID?.trim();
  return raw !== undefined && ENGINE_PID_PATTERN.test(raw);
}

function hasEngineAncestor(deps: UpdateOriginDeps): boolean {
  const record = deps.readEngineRecord();
  if (record === null) return false;
  const currentBootId = deps.liveness.currentBootId();
  if (currentBootId === null || record.bootId !== currentBootId) return false;
  let engineAlive: boolean;
  try {
    engineAlive = deps.liveness.isAlive(record.pid, record.starttime, record.bootId);
  } catch {
    return false;
  }
  if (!engineAlive) return false;
  if (!Number.isSafeInteger(deps.currentPid) || deps.currentPid <= 0) return false;
  if (deps.currentPid === record.pid) return true;
  const seen = new Set<number>();
  let pid = deps.currentPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (seen.has(pid)) return false;
    seen.add(pid);
    let parent: number | null;
    try {
      parent = deps.liveness.readParentPid(pid);
    } catch {
      return false;
    }
    if (parent === null || parent <= 1 || parent === pid) return false;
    if (parent === record.pid) return true;
    pid = parent;
  }
  return false;
}

/**
 * Classifies the caller as an engine-managed process (chat, delegation child, bash tool) or an
 * external terminal. The environment marker is checked first; `/proc` ancestry covers children
 * that scrubbed their environment.
 */
export function detectUpdateOrigin(deps: UpdateOriginDeps): UpdateOrigin {
  const inTree = hasEngineEnvMarker(deps.env) || hasEngineAncestor(deps);
  if (!inTree) return { kind: "terminal" };
  const chatId = validUpdateChatId(deps.env.PI_KIT_CHAT_ID);
  return {
    kind: "in-tree",
    chatId,
    sessionId: chatId,
  };
}
