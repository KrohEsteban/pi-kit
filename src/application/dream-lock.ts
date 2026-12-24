import { randomUUID } from "node:crypto";
import { hostname as systemHostname } from "node:os";
import { AppError, errorMessage } from "../domain/errors.js";
import {
  DREAM_LOCK_POST_RUN_GRACE_MS,
  DREAM_LOCK_RECOVERY_HINT,
  classifyDreamLock,
  cloneDreamLockRecord,
  dreamLockExpiresAt,
  type DreamLockClassification,
  type DreamLockProbe,
  type DreamLockRecord,
} from "../domain/dream-lock.js";
import type { DreamLockChildIdentity, DreamLockStore, ProcessLiveness, ProcessStatus } from "./ports.js";


/**
 * Reads process liveness through the fail-closed ProcessLiveness contract. A missing or throwing
 * `processStatus` probe is unknown and never falls back to the boolean `isAlive` helper, which
 * cannot distinguish a proven-dead process from unverifiable metadata.
 */
export function probeProcessStatus(
  liveness: ProcessLiveness,
  pid: number,
  starttime: string | null,
  bootId: string | null,
): ProcessStatus {
  if (typeof liveness.processStatus !== "function") return "unknown";
  try {
    const status = liveness.processStatus(pid, starttime, bootId);
    return status === "alive" || status === "dead" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

export const DEFAULT_DREAM_LOCK_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_DREAM_LOCK_RELEASE_ATTEMPTS = 3;
export const DEFAULT_DREAM_LOCK_RELEASE_RETRY_DELAY_MS = 25;

export interface DreamLockManagerOptions {
  now?: () => Date;
  hostname?: string;
  timeoutMs?: number;
  postRunGraceMs?: number;
  runIdFactory?: () => string;
  releaseAttempts?: number;
  releaseRetryDelayMs?: number;
}

export interface DreamLeaseOptions {
  releaseAttempts?: number;
  releaseRetryDelayMs?: number;
  onReleased?: (lease: DreamLease) => void;
}

export interface DreamLockClassificationOptions {
  now?: () => Date;
  hostname?: string;
}

/**
 * Classifies a persisted lease using the shared liveness probe contract. Missing or failed
 * probes classify as unverifiable so callers fail closed instead of assuming the lease is stale.
 */
export function classifyDreamLockWithLiveness(
  record: DreamLockRecord,
  liveness: ProcessLiveness,
  options: DreamLockClassificationOptions = {},
): DreamLockClassification {
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  let currentBootId: string | null = null;
  let selfStarttime: string | null = null;
  try {
    currentBootId = liveness.currentBootId();
  } catch {
    currentBootId = null;
  }
  try {
    selfStarttime = liveness.selfStarttime();
  } catch {
    selfStarttime = null;
  }
  const probe: DreamLockProbe = {
    localHost: options.hostname ?? systemHostname(),
    currentBootId,
    procAvailable: currentBootId !== null && selfStarttime !== null,
    nowMs,
    isAlive: (pid, starttime, bootId) => {
      const status = probeProcessStatus(liveness, pid, starttime, bootId);
      if (status === "alive") return true;
      if (status === "dead") return false;
      return null;
    },
  };
  return classifyDreamLock(record, probe);
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface DreamLockRecoveryResult {
  recovered: boolean;
  owner: DreamLockRecord | null;
}

export function dreamLockUnavailableError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError(
    "dream_lock_unavailable",
    `Dream lock is unavailable or the shared SQLite database is busy; retry shortly: ${errorMessage(error)}`,
    503,
    1,
  );
}

function ownerLabel(record: DreamLockRecord | null): string {
  if (record === null) return "unknown owner";
  return `run ${record.runId} on ${record.ownerHost} pid ${record.ownerPid}`;
}

export function dreamRunningError(
  classification: DreamLockClassification,
  record: DreamLockRecord | null,
): AppError {
  if (classification.status === "unverifiable") {
    return new AppError(
      "dream_running",
      `Dream lock owner is unverifiable (${ownerLabel(record)}): ${classification.reason}. ${DREAM_LOCK_RECOVERY_HINT}`,
      409,
    );
  }
  return new AppError(
    "dream_running",
    `A Dream run is already active (${ownerLabel(record)}): ${classification.reason}`,
    409,
  );
}

/**
 * Owns lease acquisition and release for the single-row Dream lock. The lease is held for the
 * whole Dream operation and scoped by `runId` so a stale owner can never release a newer run.
 */
export class DreamLockManager {
  readonly #now: () => Date;
  readonly #hostname: string;
  readonly #timeoutMs: number;
  readonly #postRunGraceMs: number;
  readonly #runIdFactory: () => string;
  readonly #releaseAttempts: number;
  readonly #releaseRetryDelayMs: number;
  readonly #leases = new Set<DreamLease>();
  #closed = false;

  public constructor(
    private readonly store: DreamLockStore,
    private readonly liveness: ProcessLiveness,
    options: DreamLockManagerOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
    this.#hostname = options.hostname ?? systemHostname();
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_DREAM_LOCK_TIMEOUT_MS;
    if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0) {
      throw new AppError("invalid_dream_lock_timeout", "Dream lock timeout must be positive", 500);
    }
    this.#postRunGraceMs = options.postRunGraceMs ?? DREAM_LOCK_POST_RUN_GRACE_MS;
    if (!Number.isFinite(this.#postRunGraceMs) || this.#postRunGraceMs < 0) {
      throw new AppError("invalid_dream_lock_grace", "Dream lock post-run grace must be non-negative", 500);
    }
    this.#runIdFactory = options.runIdFactory ?? (() => randomUUID());
    this.#releaseAttempts = options.releaseAttempts ?? DEFAULT_DREAM_LOCK_RELEASE_ATTEMPTS;
    if (!Number.isSafeInteger(this.#releaseAttempts) || this.#releaseAttempts <= 0) {
      throw new AppError("invalid_dream_lock_release_attempts", "Dream lock release attempts must be a positive integer", 500);
    }
    this.#releaseRetryDelayMs = options.releaseRetryDelayMs ?? DEFAULT_DREAM_LOCK_RELEASE_RETRY_DELAY_MS;
    if (!Number.isFinite(this.#releaseRetryDelayMs) || this.#releaseRetryDelayMs < 0) {
      throw new AppError("invalid_dream_lock_release_delay", "Dream lock release retry delay must be non-negative", 500);
    }
  }

  public acquire(runId?: string): DreamLease {
    const resolvedRunId = runId ?? this.#runIdFactory();
    if (typeof resolvedRunId !== "string" || resolvedRunId.trim().length === 0) {
      throw new AppError("invalid_dream_run_id", "Dream run id must be a non-empty string", 500);
    }
    try {
      const snapshot = this.store.read();
      if (snapshot.status === "corrupt") {
        throw dreamRunningError({ status: "unverifiable", reason: snapshot.reason }, null);
      }
      if (snapshot.status === "record") {
        const existing = snapshot.record;
        const classification = this.#classify(existing);
        if (classification.status !== "stale") {
          throw dreamRunningError(classification, existing);
        }
      }
      const acquiredDate = this.#now();
      const acquiredAtMs = acquiredDate.getTime();
      const acquiredAt = acquiredDate.toISOString();
      const ownerStarttime = this.#readSelfStarttime();
      const ownerBootId = this.#readCurrentBootId();
      const record: DreamLockRecord = {
        runId: resolvedRunId,
        ownerHost: this.#hostname,
        ownerPid: process.pid,
        ownerStarttime,
        ownerBootId,
        childPid: null,
        childStarttime: null,
        childBootId: null,
        acquiredAt,
        expiresAt: dreamLockExpiresAt(acquiredAtMs, this.#timeoutMs, this.#postRunGraceMs),
      };
      const outcome = this.store.tryClaim(record, (candidate) => this.#classify(candidate));
      if (!outcome.acquired) {
        const classification = outcome.classification
          ?? { status: "active", reason: "another Dream run claimed the lock first" };
        throw dreamRunningError(classification, outcome.record);
      }
      const lease = new DreamLease(
        outcome.record ?? record,
        this.store,
        this.liveness,
        {
          releaseAttempts: this.#releaseAttempts,
          releaseRetryDelayMs: this.#releaseRetryDelayMs,
          onReleased: (released) => {
            this.#leases.delete(released);
          },
        },
      );
      this.#leases.add(lease);
      return lease;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw dreamLockUnavailableError(error);
    }
  }

  public recover(): DreamLockRecoveryResult {
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const snapshot = this.store.read();
        if (snapshot.status === "empty") return { recovered: false, owner: null };
        if (snapshot.status === "corrupt") {
          const cleared = this.store.clearCorrupt();
          if (cleared.status === "cleared") {
            return { recovered: true, owner: cleared.record };
          }
          continue;
        }
        const existing = snapshot.record;
        const classification = this.#classify(existing);
        if (classification.status === "active") {
          throw dreamRunningError(classification, existing);
        }
        const cleared = this.store.clear(existing.runId);
        if (cleared.status === "cleared") {
          return {
            recovered: true,
            owner: cloneDreamLockRecord(cleared.record ?? existing),
          };
        }
      }
      const latest = this.store.read();
      if (latest.status === "empty") return { recovered: false, owner: null };
      if (latest.status === "corrupt") {
        throw dreamLockUnavailableError(new Error("Dream lock changed during recovery; retry"));
      }
      const classification = this.#classify(latest.record);
      if (classification.status === "active") throw dreamRunningError(classification, latest.record);
      throw dreamLockUnavailableError(new Error("Dream lock changed during recovery; retry"));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw dreamLockUnavailableError(error);
    }
  }

  /**
   * Closes the store owned by this manager idempotently. Callers that share a store or manager
   * must coordinate lifecycle themselves and avoid closing a manager they do not own.
   */
  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const lease of [...this.#leases]) {
      lease.release();
    }
    this.#leases.clear();
    this.store.close();
  }

  #readCurrentBootId(): string | null {
    try {
      return this.liveness.currentBootId();
    } catch {
      return null;
    }
  }

  #readSelfStarttime(): string | null {
    try {
      return this.liveness.selfStarttime();
    } catch {
      return null;
    }
  }

  #classify(record: DreamLockRecord): DreamLockClassification {
    return classifyDreamLockWithLiveness(record, this.liveness, {
      now: this.#now,
      hostname: this.#hostname,
    });
  }
}

export class DreamLease {
  readonly runId: string;
  readonly #record: DreamLockRecord;
  readonly #store: DreamLockStore;
  readonly #liveness: ProcessLiveness;
  readonly #releaseAttempts: number;
  readonly #releaseRetryDelayMs: number;
  readonly #onReleased: ((lease: DreamLease) => void) | undefined;
  #released = false;

  public constructor(
    record: DreamLockRecord,
    store: DreamLockStore,
    liveness: ProcessLiveness,
    options: DreamLeaseOptions = {},
  ) {
    this.#record = cloneDreamLockRecord(record);
    this.runId = record.runId;
    this.#store = store;
    this.#liveness = liveness;
    this.#releaseAttempts = options.releaseAttempts ?? DEFAULT_DREAM_LOCK_RELEASE_ATTEMPTS;
    this.#releaseRetryDelayMs = options.releaseRetryDelayMs ?? DEFAULT_DREAM_LOCK_RELEASE_RETRY_DELAY_MS;
    this.#onReleased = options.onReleased;
  }

  public get released(): boolean {
    return this.#released;
  }

  public recordChild(pid: number): boolean {
    if (this.#released) return false;
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    let starttime: string | null = null;
    let bootId: string | null = null;
    try {
      starttime = typeof this.#liveness.readStarttime === "function"
        ? this.#liveness.readStarttime(pid)
        : null;
    } catch {
      starttime = null;
    }
    try {
      bootId = this.#liveness.currentBootId();
    } catch {
      bootId = null;
    }
    const child: DreamLockChildIdentity = { pid, starttime, bootId };
    try {
      const updated = this.#store.recordChild(this.runId, child);
      if (updated) {
        this.#record.childPid = pid;
        this.#record.childStarttime = starttime;
        this.#record.childBootId = bootId;
      }
      return updated;
    } catch (error) {
      throw dreamLockUnavailableError(error);
    }
  }

  public release(): void {
    if (this.#released) return;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < this.#releaseAttempts; attempt += 1) {
      try {
        this.#store.release(this.runId);
        this.#released = true;
        this.#onReleased?.(this);
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < this.#releaseAttempts) {
          sleepSync(this.#releaseRetryDelayMs * 2 ** attempt);
        }
      }
    }
    console.error(JSON.stringify({
      level: "error",
      code: "dream_lock_release_failed",
      message: errorMessage(lastError),
      runId: this.runId,
      attempts: this.#releaseAttempts,
    }));
  }

  public close(): void {
    this.release();
  }
}
