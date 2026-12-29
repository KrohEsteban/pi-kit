import { randomUUID } from "node:crypto";
import { hostname as systemHostname } from "node:os";
import { AppError, errorMessage } from "../domain/errors.js";
import { defaultLogger, logError } from "./logger.js";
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
 * Reads process liveness through the ProcessLiveness contract. Missing, throwing, or
 * unrecognized probes report `unknown` so callers fail closed instead of assuming death.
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

export interface DreamLockManagerOptions {
  now?: () => Date;
  hostname?: string;
  timeoutMs?: number;
  postRunGraceMs?: number;
  runIdFactory?: () => string;
}

export interface DreamLeaseOptions {
  onReleased?: (lease: DreamLease) => void;
}

export interface DreamLockClassificationOptions {
  now?: () => Date;
  hostname?: string;
}

export function classifyDreamLockWithLiveness(
  record: DreamLockRecord,
  liveness: ProcessLiveness,
  options: DreamLockClassificationOptions = {},
): DreamLockClassification {
  const probe: DreamLockProbe = {
    localHost: options.hostname ?? systemHostname(),
    nowMs: (options.now ?? (() => new Date()))().getTime(),
    processStatus: (pid, starttime, bootId) => probeProcessStatus(liveness, pid, starttime, bootId),
  };
  return classifyDreamLock(record, probe);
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
  if (!classification.live) {
    return new AppError(
      "dream_running",
      `Dream lock state cannot be verified automatically (${ownerLabel(record)}): ${classification.reason}. ${DREAM_LOCK_RECOVERY_HINT}`,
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
  }

  public acquire(runId?: string): DreamLease {
    const resolvedRunId = runId ?? this.#runIdFactory();
    if (typeof resolvedRunId !== "string" || resolvedRunId.trim().length === 0) {
      throw new AppError("invalid_dream_run_id", "Dream run id must be a non-empty string", 500);
    }
    try {
      const snapshot = this.store.read();
      if (snapshot.status === "corrupt") {
        throw dreamRunningError({ status: "active", live: false, reason: snapshot.reason }, null);
      }
      if (snapshot.status === "record") {
        const existing = snapshot.record;
        const classification = this.#classify(existing);
        if (classification.status !== "stale") {
          throw dreamRunningError(classification, existing);
        }
      }
      const acquiredDate = this.#now();
      const acquiredAt = acquiredDate.toISOString();
      const record: DreamLockRecord = {
        runId: resolvedRunId,
        ownerHost: this.#hostname,
        ownerPid: process.pid,
        ownerStarttime: this.#readSelfStarttime(),
        ownerBootId: this.#readCurrentBootId(),
        childPid: null,
        childStarttime: null,
        childBootId: null,
        acquiredAt,
        expiresAt: dreamLockExpiresAt(acquiredDate.getTime(), this.#timeoutMs, this.#postRunGraceMs),
      };
      const outcome = this.store.tryClaim(record, (candidate) => this.#classify(candidate));
      if (!outcome.acquired) {
        const classification = outcome.classification
          ?? { status: "active", live: false, reason: "another Dream run claimed the lock first" };
        throw dreamRunningError(classification, outcome.record);
      }
      const lease = new DreamLease(
        outcome.record ?? record,
        this.store,
        this.liveness,
        {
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
      const snapshot = this.store.read();
      if (snapshot.status === "empty") return { recovered: false, owner: null };
      if (snapshot.status === "corrupt") {
        const cleared = this.store.clearCorrupt();
        if (cleared.status === "cleared") return { recovered: true, owner: null };
        if (cleared.status === "missing") return { recovered: false, owner: null };
        throw new Error("Dream lock changed during recovery; retry");
      }
      const existing = snapshot.record;
      const classification = this.#classify(existing);
      if (classification.live) throw dreamRunningError(classification, existing);
      const cleared = this.store.clear(existing.runId);
      if (cleared.status === "cleared") {
        return { recovered: true, owner: cloneDreamLockRecord(cleared.record ?? existing) };
      }
      if (cleared.status === "missing") return { recovered: false, owner: null };
      throw new Error("Dream lock changed during recovery; retry");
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
  readonly #store: DreamLockStore;
  readonly #liveness: ProcessLiveness;
  readonly #onReleased: ((lease: DreamLease) => void) | undefined;
  #released = false;

  public constructor(
    record: DreamLockRecord,
    store: DreamLockStore,
    liveness: ProcessLiveness,
    options: DreamLeaseOptions = {},
  ) {
    this.runId = record.runId;
    this.#store = store;
    this.#liveness = liveness;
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
      return this.#store.recordChild(this.runId, child);
    } catch (error) {
      throw dreamLockUnavailableError(error);
    }
  }

  public release(): void {
    if (this.#released) return;
    try {
      this.#store.release(this.runId);
      this.#released = true;
      this.#onReleased?.(this);
    } catch (error) {
      logError(defaultLogger, error, {
        code: "dream_lock_release_failed",
        runId: this.runId,
      });
    }
  }

  public close(): void {
    this.release();
  }
}
