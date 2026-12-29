export const DREAM_LOCK_ID = 1;
export const DREAM_LOCK_POST_RUN_GRACE_MS = 60_000;
export const DREAM_LOCK_BUSY_TIMEOUT_MS = 1_000;

export const DREAM_LOCK_RECOVERY_HINT =
  "If no Dream run is active, confirm no Dream child process is still running and clear the lock with `pi-kit dream --recover-lock` or `/pi-kit dream --recover-lock`.";

export type DreamLockStatus = "active" | "stale";
export type DreamLockProcessStatus = "alive" | "dead" | "unknown";

export const DREAM_LOCK_CORRUPT_REASON = "persisted Dream lock row is malformed or corrupt";

export interface DreamLockRecord {
  runId: string;
  ownerHost: string;
  ownerPid: number;
  ownerStarttime: string | null;
  ownerBootId: string | null;
  childPid: number | null;
  childStarttime: string | null;
  childBootId: string | null;
  acquiredAt: string;
  expiresAt: string;
}

export interface DreamLockClassification {
  status: DreamLockStatus;
  /** True only when the owner or orphan child is proven alive; unreadable locks remain active but not live. */
  live: boolean;
  reason: string;
}

export interface DreamLockProbe {
  localHost: string;
  nowMs: number;
  processStatus(
    pid: number,
    starttime: string | null,
    bootId: string | null,
  ): DreamLockProcessStatus;
}

export interface DreamLockClaimOutcome {
  acquired: boolean;
  record: DreamLockRecord | null;
  classification: DreamLockClassification | null;
}

export type DreamLockReadResult =
  | { status: "empty" }
  | { status: "record"; record: DreamLockRecord }
  | { status: "corrupt"; reason: string };

export type DreamLockClearResult =
  | { status: "cleared"; record: DreamLockRecord | null }
  | { status: "missing" }
  | { status: "changed" };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === "string";
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validateDreamLockRecord(value: unknown): DreamLockRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isNonEmptyString(record.runId)) return null;
  if (!isNonEmptyString(record.ownerHost)) return null;
  if (!isPositiveSafeInteger(record.ownerPid)) return null;
  if (!isNullableString(record.ownerStarttime)) return null;
  if (!isNullableString(record.ownerBootId)) return null;
  if (record.childPid !== null && record.childPid !== undefined && !isPositiveSafeInteger(record.childPid)) {
    return null;
  }
  if (!isNullableString(record.childStarttime)) return null;
  if (!isNullableString(record.childBootId)) return null;
  if (!isNonEmptyString(record.acquiredAt)) return null;
  if (!isNonEmptyString(record.expiresAt)) return null;
  return {
    runId: record.runId,
    ownerHost: record.ownerHost,
    ownerPid: record.ownerPid,
    ownerStarttime: record.ownerStarttime ?? null,
    ownerBootId: record.ownerBootId ?? null,
    childPid: (record.childPid ?? null) as number | null,
    childStarttime: record.childStarttime ?? null,
    childBootId: record.childBootId ?? null,
    acquiredAt: record.acquiredAt,
    expiresAt: record.expiresAt,
  };
}

export function cloneDreamLockRecord(record: DreamLockRecord): DreamLockRecord {
  return { ...record };
}

export function dreamLockExpiresAt(
  acquiredAtMs: number,
  timeoutMs: number,
  postRunGraceMs = DREAM_LOCK_POST_RUN_GRACE_MS,
): string {
  if (!Number.isFinite(acquiredAtMs)) throw new RangeError("acquiredAtMs must be finite");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be positive");
  if (!Number.isFinite(postRunGraceMs) || postRunGraceMs < 0) {
    throw new RangeError("postRunGraceMs must be non-negative");
  }
  return new Date(acquiredAtMs + timeoutMs + postRunGraceMs).toISOString();
}

function hasIdentity(value: string | null): value is string {
  return value !== null && value.trim().length > 0;
}

function activeUnknown(reason: string): DreamLockClassification {
  return { status: "active", live: false, reason };
}

function stale(reason: string): DreamLockClassification {
  return { status: "stale", live: false, reason };
}

function probeStatus(
  probe: DreamLockProbe,
  pid: number,
  starttime: string | null,
  bootId: string | null,
): DreamLockProcessStatus {
  try {
    const status = probe.processStatus(pid, starttime, bootId);
    return status === "alive" || status === "dead" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Classifies a persisted Dream lease without mutating it. A proven-alive owner or orphan child
 * keeps the lease active; a proven-dead owner/child is stale; unreadable, foreign, or incomplete
 * identity fails closed as active with `live: false` so normal runs cannot steal it and explicit
 * recovery can clear it.
 */
export function classifyDreamLock(record: DreamLockRecord, probe: DreamLockProbe): DreamLockClassification {
  if (record.ownerHost !== probe.localHost) {
    return activeUnknown(`owner host ${record.ownerHost} differs from local host ${probe.localHost}`);
  }
  if (!hasIdentity(record.ownerBootId)) return activeUnknown("owner boot id is missing");
  if (!hasIdentity(record.ownerStarttime)) return activeUnknown("owner starttime is missing");
  const ownerStatus = probeStatus(probe, record.ownerPid, record.ownerStarttime, record.ownerBootId);
  if (ownerStatus === "unknown") return activeUnknown("owner liveness could not be verified");
  if (ownerStatus === "alive") {
    return { status: "active", live: true, reason: "owner process is alive" };
  }
  if (record.childPid === null) {
    return stale("owner process is not running and no child is recorded");
  }
  if (!hasIdentity(record.childBootId)) return activeUnknown("child boot id is missing");
  if (!hasIdentity(record.childStarttime)) return activeUnknown("child starttime is missing");
  const childStatus = probeStatus(probe, record.childPid, record.childStarttime, record.childBootId);
  if (childStatus === "unknown") return activeUnknown("child liveness could not be verified");
  if (childStatus === "dead") return stale("owner and child processes are not running");
  const expiresAtMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return activeUnknown("lease expiry timestamp is invalid");
  if (probe.nowMs < expiresAtMs) {
    return {
      status: "active",
      live: true,
      reason: `owner exited but Dream child ${record.childPid} is still alive within the lease window`,
    };
  }
  return stale("owner exited and the orphan child lease has expired");
}
