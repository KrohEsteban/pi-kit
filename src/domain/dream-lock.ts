export const DREAM_LOCK_ID = 1;
export const DREAM_LOCK_POST_RUN_GRACE_MS = 60_000;
export const DREAM_LOCK_BUSY_TIMEOUT_MS = 1_000;

export const DREAM_LOCK_RECOVERY_HINT =
  "If no Dream run is active, confirm no Dream child process is still running and clear the lock with `pi-kit dream --recover-lock` or `/pi-kit dream --recover-lock`.";

export type DreamLockStatus = "active" | "stale" | "unverifiable";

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
  reason: string;
}

export interface DreamLockProbe {
  localHost: string;
  currentBootId: string | null;
  /** False when the host cannot read local process metadata (for example unavailable /proc). */
  procAvailable: boolean;
  nowMs: number;
  /** True alive, false definitely not running, null when liveness could not be verified. */
  isAlive(pid: number, starttime: string, bootId: string): boolean | null;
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

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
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
  if (record.childPid !== null && !isPositiveSafeInteger(record.childPid)) return null;
  if (!isNullableString(record.childStarttime)) return null;
  if (!isNullableString(record.childBootId)) return null;
  if (!isNonEmptyString(record.acquiredAt)) return null;
  if (!isNonEmptyString(record.expiresAt)) return null;
  return {
    runId: record.runId,
    ownerHost: record.ownerHost,
    ownerPid: record.ownerPid,
    ownerStarttime: record.ownerStarttime,
    ownerBootId: record.ownerBootId,
    childPid: record.childPid as number | null,
    childStarttime: record.childStarttime,
    childBootId: record.childBootId,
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

function safeAlive(
  probe: DreamLockProbe,
  pid: number,
  starttime: string,
  bootId: string,
): boolean | null {
  try {
    const alive = probe.isAlive(pid, starttime, bootId);
    return typeof alive === "boolean" ? alive : null;
  } catch {
    return null;
  }
}

/**
 * Classifies a persisted Dream lease without mutating it. Ambiguous ownership and unreadable
 * local process metadata fail closed as `unverifiable`; only proven-dead owners/children or an
 * expired orphan child lease become `stale`.
 */
export function classifyDreamLock(record: DreamLockRecord, probe: DreamLockProbe): DreamLockClassification {
  if (record.ownerHost !== probe.localHost) {
    return {
      status: "unverifiable",
      reason: `owner host ${record.ownerHost} differs from local host ${probe.localHost}`,
    };
  }
  if (!hasIdentity(record.ownerBootId)) {
    return { status: "unverifiable", reason: "owner boot id is missing" };
  }
  if (!hasIdentity(record.ownerStarttime)) {
    return { status: "unverifiable", reason: "owner starttime is missing" };
  }
  if (!hasIdentity(probe.currentBootId)) {
    return { status: "unverifiable", reason: "current boot id is unavailable" };
  }
  if (!probe.procAvailable) {
    return { status: "unverifiable", reason: "process liveness metadata is unavailable" };
  }
  if (record.ownerBootId !== probe.currentBootId) {
    return { status: "stale", reason: "owner boot id differs from the current boot" };
  }
  const ownerAlive = safeAlive(probe, record.ownerPid, record.ownerStarttime, record.ownerBootId);
  if (ownerAlive === null) {
    return { status: "unverifiable", reason: "owner liveness could not be verified" };
  }
  if (ownerAlive) {
    return { status: "active", reason: "owner process is alive" };
  }
  if (record.childPid === null) {
    return { status: "stale", reason: "owner process is not running and no child is recorded" };
  }
  if (!hasIdentity(record.childStarttime)) {
    return { status: "unverifiable", reason: "child starttime is missing" };
  }
  if (!hasIdentity(record.childBootId)) {
    return { status: "unverifiable", reason: "child boot id is missing" };
  }
  if (record.childBootId !== probe.currentBootId) {
    return { status: "stale", reason: "owner and child boot ids differ from the current boot" };
  }
  const childAlive = safeAlive(probe, record.childPid, record.childStarttime, record.childBootId);
  if (childAlive === null) {
    return { status: "unverifiable", reason: "child liveness could not be verified" };
  }
  if (!childAlive) {
    return { status: "stale", reason: "owner and child processes are not running" };
  }
  const expiresAtMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    return { status: "unverifiable", reason: "lease expiry timestamp is invalid" };
  }
  if (probe.nowMs < expiresAtMs) {
    return {
      status: "active",
      reason: `owner exited but Dream child ${record.childPid} is still alive within the lease window`,
    };
  }
  return { status: "stale", reason: "owner exited and the orphan child lease has expired" };
}
