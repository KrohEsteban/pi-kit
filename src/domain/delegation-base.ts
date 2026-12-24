import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { AppError } from "./errors.js";

export const DELEGATION_BASE_SCHEMA_VERSION = 1;
export const MAX_DELEGATION_BASE_ENTRIES = 256;
export const MAX_DELEGATION_BASE_FILE_BYTES = 262_144;

const TASK_FINGERPRINT_PREFIX = "pi-kit-delegation-task-v1\n";
const BASE_CONTEXT_KEY_PREFIX = "pi-kit-delegation-base-v1";
const DELEGATED_SESSIONS_SUBDIRECTORY = "delegated";
const SESSION_ROLE = /^[a-z][a-z0-9_-]{0,63}$/;
const SHA_256_HEX = /^[0-9a-f]{64}$/;
const BASE_SHA_HEX = /^[0-9a-fA-F]{7,64}$/;
const RECORD_FIELDS = ["contextKey", "taskFingerprint", "baseSha", "updatedAt"] as const;

export interface DelegationBaseRecord {
  contextKey: string;
  taskFingerprint: string;
  baseSha: string;
  updatedAt: string;
}

export interface DelegationBaseContextInput {
  chatId: string;
  directory: string;
  task: string;
}

export interface DelegationSessionInput {
  role: string;
  chatId: string;
  directory: string;
  task: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Normalizes a task with NFC, trimmed edges, and single spaces while preserving case. */
export function normalizeDelegationTask(task: string): string {
  return task.normalize("NFC").trim().replace(/\s+/gu, " ");
}

/** Returns the lowercase SHA-256 fingerprint of the normalized task. */
export function delegationTaskFingerprint(task: string): string {
  return sha256Hex(`${TASK_FINGERPRINT_PREFIX}${normalizeDelegationTask(task)}`);
}

/** Returns the lowercase SHA-256 key for a chat, resolved directory, and normalized task. */
export function delegationBaseContextKey(input: DelegationBaseContextInput): string {
  const fingerprint = delegationTaskFingerprint(input.task);
  return sha256Hex(JSON.stringify([
    BASE_CONTEXT_KEY_PREFIX,
    input.chatId,
    resolve(input.directory),
    fingerprint,
  ]));
}

/**
 * Deterministic per-task delegated session id: role, chat, resolved directory, and normalized
 * task fingerprint. Continuations with the same task (new feedback) keep the id; a new task,
 * chat, directory, or role gets a fresh session.
 */
export function delegationSessionId(input: DelegationSessionInput): string {
  const fingerprint = delegationTaskFingerprint(input.task);
  return sha256Hex([
    input.role,
    input.chatId,
    resolve(input.directory),
    fingerprint,
  ].join("|"));
}

/** Returns the role-scoped delegated sessions directory under the runtime sessions root. */
export function delegatedSessionDirectory(sessionsDirectory: string, role: string): string {
  if (!SESSION_ROLE.test(role)) {
    throw new AppError("invalid_delegation_session", `Invalid delegated session role: ${role}`, 500);
  }
  const root = resolve(sessionsDirectory);
  const base = resolve(root, DELEGATED_SESSIONS_SUBDIRECTORY);
  const directory = resolve(base, role);
  if (!directory.startsWith(`${base}${sep}`)) {
    throw new AppError("invalid_delegation_session", "Delegated session directory escapes sessions", 500);
  }
  return directory;
}

export function isValidDelegationBaseContextKey(value: unknown): value is string {
  return typeof value === "string" && SHA_256_HEX.test(value);
}

export function isValidDelegationTaskFingerprint(value: unknown): value is string {
  return typeof value === "string" && SHA_256_HEX.test(value);
}

export function isValidDelegationBaseSha(value: unknown): value is string {
  return typeof value === "string" && BASE_SHA_HEX.test(value);
}

export function isValidDelegationBaseTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * Validates a persisted base record and returns a clean copy with only schema fields, or null
 * when any field is invalid or an unexpected field would carry raw task/directory/chat data.
 */
export function validateDelegationBaseRecord(value: unknown): DelegationBaseRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== RECORD_FIELDS.length) return null;
  for (const field of RECORD_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) return null;
  }
  if (!isValidDelegationBaseContextKey(record.contextKey)) return null;
  if (!isValidDelegationTaskFingerprint(record.taskFingerprint)) return null;
  if (!isValidDelegationBaseSha(record.baseSha)) return null;
  if (!isValidDelegationBaseTimestamp(record.updatedAt)) return null;
  return {
    contextKey: record.contextKey,
    taskFingerprint: record.taskFingerprint,
    baseSha: record.baseSha,
    updatedAt: record.updatedAt,
  };
}

/**
 * Filters invalid records, collapses duplicate context keys to the latest entry, and bounds the
 * result to the newest MAX_DELEGATION_BASE_ENTRIES entries.
 */
export function sanitizeDelegationBaseRecords(value: unknown): DelegationBaseRecord[] {
  if (!Array.isArray(value)) return [];
  const byKey = new Map<string, DelegationBaseRecord>();
  for (const item of value) {
    const record = validateDelegationBaseRecord(item);
    if (record === null) continue;
    byKey.delete(record.contextKey);
    byKey.set(record.contextKey, record);
  }
  return [...byKey.values()].slice(-MAX_DELEGATION_BASE_ENTRIES);
}
