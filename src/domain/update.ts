export const UPDATE_KINDS = ["restart", "update"] as const;
export type UpdateOperationKind = (typeof UPDATE_KINDS)[number];

export const RESTART_STEPS = ["refresh-links", "compose-up", "restart-engine", "verify"] as const;
export const CODE_UPDATE_STEPS = [
  "stop-engine",
  "package-update",
  "reconcile-lockfile",
  "reload-cli",
  "refresh-links",
  "compose-up",
  "start-engine",
  "verify",
] as const;
export type UpdateStepName = (typeof RESTART_STEPS)[number] | (typeof CODE_UPDATE_STEPS)[number];

export function stepsForKind(kind: UpdateOperationKind): readonly UpdateStepName[] {
  return kind === "update" ? CODE_UPDATE_STEPS : RESTART_STEPS;
}

export const PI_KIT_PACKAGE_SOURCE = "git:github.com/KrohEsteban/pi-kit";
export const UPDATE_RUNNER_MARKER = "pi-kit-update-activate-v1";

export const UPDATE_OPERATION_STATUSES = [
  "scheduled",
  "running",
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
] as const;
export type UpdateOperationStatus = (typeof UPDATE_OPERATION_STATUSES)[number];

export const TERMINAL_UPDATE_STATUSES = [
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
] as const;
export type TerminalUpdateStatus = (typeof TERMINAL_UPDATE_STATUSES)[number];

export const UPDATE_STEP_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type UpdateStepStatus = (typeof UPDATE_STEP_STATUSES)[number];

export type UpdateNoticeDelivery = "delivered" | "chat_missing";

export const UPDATE_ACTIVE_KEY = "update";
export const MAX_UPDATE_STEP_SUMMARY_CHARS = 500;
export const MAX_UPDATE_ERROR_CHARS = 500;
export const MAX_UPDATE_NOTICE_BODY_CHARS = 2_000;
export const MAX_CHAT_NOTICES_PER_SNAPSHOT = 50;
export const UPDATE_VERIFY_TIMEOUT_MS = 90_000;
export const UPDATE_VERIFY_INTERVAL_MS = 1_000;
export const UPDATE_WEB_SERVICE_PROBE_INTERVAL_MS = 10_000;
export const UPDATE_SCHEDULED_GRACE_MS = 30_000;
export const UPDATE_DELIVERY_POLL_INTERVAL_MS = 2_000;
export const UPDATE_DELIVERY_BATCH_LIMIT = 20;
export const UPDATE_DISPATCH_TIMEOUT_MS = 30_000;
export const UPDATE_DISPATCH_PROBE_TIMEOUT_MS = 10_000;
export const UPDATE_PACKAGE_UPDATE_TIMEOUT_MS = 20 * 60_000;
export const UPDATE_ENGINE_STOP_TIMEOUT_MS = 60_000;
export const UPDATE_ENGINE_STOP_POLL_INTERVAL_MS = 1_000;
export const UPDATE_REVISION_TIMEOUT_MS = 30_000;
export const UPDATE_PREFLIGHT_TIMEOUT_MS = 30_000;
export const UPDATE_LOCK_TIMEOUT_MS = 30_000;
export const MAX_DOCTOR_UPDATE_DETAIL_CHARS = 1024;

export interface UpdateRunnerIdentity {
  pid: number;
  starttime: string | null;
  bootId: string | null;
}

export interface UpdateOperationRecord {
  id: string;
  kind: UpdateOperationKind;
  status: UpdateOperationStatus;
  tunnel: boolean;
  previousRevision: string | null;
  currentRevision: string | null;
  packageRoot: string;
  chatId: string | null;
  sessionId: string | null;
  currentStep: string | null;
  runnerPid: number | null;
  runnerStarttime: string | null;
  runnerBootId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  noticeDelivery: UpdateNoticeDelivery | null;
  activeKey: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface UpdateStepRecord {
  operationId: string;
  name: string;
  position: number;
  status: UpdateStepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  summary: string;
}

export interface UpdateOperationSnapshot {
  operation: UpdateOperationRecord;
  steps: UpdateStepRecord[];
}

export interface EngineRecord {
  version: 1;
  pid: number;
  bootId: string;
  starttime: string | null;
  startedAt: string;
}

export function isTerminalUpdateStatus(status: string): status is TerminalUpdateStatus {
  return (TERMINAL_UPDATE_STATUSES as readonly string[]).includes(status);
}

export function isValidEngineRecord(value: unknown): value is EngineRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 1
    && typeof record.pid === "number"
    && Number.isSafeInteger(record.pid)
    && record.pid > 0
    && typeof record.bootId === "string"
    && record.bootId.length > 0
    && (record.starttime === null || typeof record.starttime === "string")
    && typeof record.startedAt === "string"
    && record.startedAt.length > 0
  );
}

const URL_USERINFO_PATTERN = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s@]+)@/g;
const SECRET_ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|KEY))=([^\s"'`]+)/gi;
const BEARER_PATTERN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;

/**
 * Sanitizes an untrusted diagnostic for durable storage and logs: collapses whitespace and
 * control characters, removes URL userinfo and secret-looking assignments, and bounds length.
 */
export function boundDiagnostic(
  value: unknown,
  maxChars: number = MAX_UPDATE_STEP_SUMMARY_CHARS,
): string {
  const limit = Math.max(1, Math.trunc(maxChars));
  const normalized = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(URL_USERINFO_PATTERN, "$1[redacted]@")
    .replace(SECRET_ASSIGNMENT_PATTERN, "$1=[redacted]")
    .replace(BEARER_PATTERN, "$1 [redacted]");
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 1)}…`;
}

/**
 * Sanitizes each line of a multi-line notice body and bounds the joined result.
 */
export function boundNoticeBody(lines: readonly string[]): string {
  const joined = lines
    .map((line) => boundDiagnostic(line, MAX_UPDATE_STEP_SUMMARY_CHARS))
    .filter((line) => line.length > 0)
    .join("\n");
  if (joined.length <= MAX_UPDATE_NOTICE_BODY_CHARS) return joined;
  return `${joined.slice(0, MAX_UPDATE_NOTICE_BODY_CHARS - 1)}…`;
}
