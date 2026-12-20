import { randomUUID } from "node:crypto";
import { AppError, errorMessage } from "../domain/errors.js";
import type { NotificationPublisher } from "../domain/notification.js";
import {
  MAX_OPERATION_SNAPSHOTS,
  type BackupOperationResult,
  type DreamOperationResult,
  type OperationError,
  type OperationEvent,
  type OperationKind,
  type OperationResult,
  type OperationSnapshot,
} from "../domain/operation.js";
import type { BackupService } from "./backup-service.js";
import { BackupNotificationProducer } from "./backup-notification-producer.js";
import type { DreamService } from "./dream-service.js";
import { DreamCompletionProducer } from "./dream-notification-producer.js";
import type { DreamLease } from "./dream-lock.js";

export interface OperationServiceOptions {
  now?: () => Date;
  notifications?: NotificationPublisher;
  onEvent?: (event: OperationEvent) => void;
}

interface ActiveOperation {
  id: string;
  kind: OperationKind;
  startedAt: string;
  controller: AbortController;
  done: Promise<void>;
}

function cloneResult(result: OperationResult | null): OperationResult | null {
  if (result === null) return null;
  if ("ran" in result) {
    return { ran: result.ran, processed: result.processed, cursor: result.cursor };
  }
  return { path: result.path, bytes: result.bytes };
}

function cloneSnapshot(snapshot: OperationSnapshot): OperationSnapshot {
  return {
    ...snapshot,
    progress: snapshot.progress === null ? null : { ...snapshot.progress },
    result: cloneResult(snapshot.result),
    error: snapshot.error === null ? null : { ...snapshot.error },
  };
}

function toOperationError(error: unknown, fallbackCode: string): OperationError {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  return { code: fallbackCode, message: errorMessage(error) };
}

export class OperationService {
  readonly #snapshots = new Map<string, OperationSnapshot>();
  readonly #active = new Map<OperationKind, ActiveOperation>();
  readonly #now: () => Date;
  readonly #notifications: NotificationPublisher | undefined;
  readonly #onEvent: ((event: OperationEvent) => void) | undefined;
  readonly #dreamCompletion = new DreamCompletionProducer();
  readonly #backupNotifications = new BackupNotificationProducer();

  public constructor(
    private readonly dream: DreamService,
    private readonly backup: BackupService,
    options: OperationServiceOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
    this.#notifications = options.notifications;
    this.#onEvent = options.onEvent;
  }

  public startDream(): OperationSnapshot {
    if (this.#active.has("dream")) {
      throw new AppError("dream_running", "A Dream run is already active", 409);
    }
    const lease = this.dream.acquireLease();
    let snapshotId: string | null = null;
    const controller = new AbortController();
    try {
      const snapshot = this.#createSnapshot("dream");
      snapshotId = snapshot.id;
      const active: ActiveOperation = {
        id: snapshot.id,
        kind: snapshot.kind,
        startedAt: snapshot.startedAt,
        controller,
        done: Promise.resolve(),
      };
      this.#active.set("dream", active);
      this.#save(snapshot);
      this.#emit(snapshot);
      active.done = this.#executeDream(snapshot.id, controller.signal, lease).finally(() => {
        if (this.#active.get("dream")?.id === snapshot.id) this.#active.delete("dream");
      });
      return cloneSnapshot(snapshot);
    } catch (error) {
      if (snapshotId !== null && this.#active.get("dream")?.id === snapshotId) {
        this.#active.delete("dream");
      }
      lease.release();
      throw error;
    }
  }

  public startBackup(destination?: string): OperationSnapshot {
    if (this.#active.has("backup")) {
      throw new AppError("backup_running", "A backup is already running", 409);
    }
    const target = this.backup.destinationPath(destination);
    const snapshot = this.#createSnapshot("backup");
    const controller = new AbortController();
    const active: ActiveOperation = {
      id: snapshot.id,
      kind: snapshot.kind,
      startedAt: snapshot.startedAt,
      controller,
      done: Promise.resolve(),
    };
    this.#active.set("backup", active);
    this.#save(snapshot);
    this.#emit(snapshot);
    active.done = this.#executeBackup(snapshot.id, target, controller.signal).finally(() => {
      if (this.#active.get("backup")?.id === snapshot.id) this.#active.delete("backup");
    });
    return cloneSnapshot(snapshot);
  }

  public list(): OperationSnapshot[] {
    return [...this.#snapshots.values()].reverse().map(cloneSnapshot);
  }

  public get(id: string): OperationSnapshot {
    const snapshot = this.#snapshots.get(id);
    if (snapshot === undefined) {
      throw new AppError("operation_not_found", "Operation not found", 404);
    }
    return cloneSnapshot(snapshot);
  }

  public async dispose(): Promise<void> {
    const active = [...this.#active.values()];
    for (const entry of active) entry.controller.abort();
    await Promise.allSettled(active.map((entry) => entry.done));
  }

  #createSnapshot(kind: OperationKind): OperationSnapshot {
    const startedAt = this.#now().toISOString();
    return {
      id: randomUUID(),
      kind,
      status: "running",
      startedAt,
      finishedAt: null,
      progress: null,
      result: null,
      error: null,
    };
  }

  #current(id: string): OperationSnapshot {
    const snapshot = this.#snapshots.get(id);
    if (snapshot !== undefined) return cloneSnapshot(snapshot);
    const active = [...this.#active.values()].find((entry) => entry.id === id);
    if (active === undefined) throw new Error(`Missing operation snapshot ${id}`);
    return {
      id,
      kind: active.kind,
      status: "running",
      startedAt: active.startedAt,
      finishedAt: null,
      progress: null,
      result: null,
      error: null,
    };
  }

  #save(snapshot: OperationSnapshot): void {
    const copy = cloneSnapshot(snapshot);
    this.#snapshots.set(copy.id, copy);
    const activeIds = new Set([...this.#active.values()].map((entry) => entry.id));
    while (this.#snapshots.size > MAX_OPERATION_SNAPSHOTS) {
      const oldest = [...this.#snapshots.keys()].find((id) => !activeIds.has(id));
      if (oldest === undefined) break;
      this.#snapshots.delete(oldest);
    }
  }

  #emit(snapshot: OperationSnapshot): void {
    this.#onEvent?.({ type: "operation", operation: cloneSnapshot(snapshot) });
  }

  #update(id: string, patch: Partial<OperationSnapshot>): OperationSnapshot {
    const next: OperationSnapshot = { ...this.#current(id), ...patch };
    this.#save(next);
    this.#emit(next);
    return next;
  }

  #publish(publish: (publisher: NotificationPublisher) => void): void {
    if (this.#notifications === undefined) return;
    try {
      publish(this.#notifications);
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(error),
      }));
    }
  }

  async #executeDream(id: string, signal: AbortSignal, lease: DreamLease): Promise<void> {
    try {
      const result = await this.dream.runWithLease(lease, (progress) => {
        this.#update(id, {
          progress: {
            message: progress.message,
            kind: progress.kind,
            elapsedMs: progress.elapsedMs,
          },
        });
      }, { signal });
      const mapped: DreamOperationResult = {
        ran: result.ran,
        processed: result.processed,
        cursor: result.cursor,
      };
      this.#update(id, {
        status: "completed",
        finishedAt: this.#now().toISOString(),
        progress: null,
        result: mapped,
        error: null,
      });
      this.#publish((publisher) => {
        this.#dreamCompletion.publish({
          ran: mapped.ran,
          processed: mapped.processed,
          cursor: mapped.cursor,
        }, publisher);
      });
    } catch (error) {
      this.#update(id, {
        status: "failed",
        finishedAt: this.#now().toISOString(),
        progress: null,
        result: null,
        error: toOperationError(error, "dream_failed"),
      });
    } finally {
      lease.release();
    }
  }

  async #executeBackup(id: string, target: string, signal: AbortSignal): Promise<void> {
    try {
      const result = await this.backup.create(target, { signal });
      const mapped: BackupOperationResult = { path: result.path, bytes: result.bytes };
      this.#update(id, {
        status: "completed",
        finishedAt: this.#now().toISOString(),
        progress: null,
        result: mapped,
        error: null,
      });
      this.#publish((publisher) => {
        this.#backupNotifications.publish({
          status: "completed",
          path: mapped.path,
          bytes: mapped.bytes,
          error: null,
        }, publisher);
      });
    } catch (error) {
      const failure = toOperationError(error, "backup_failed");
      this.#update(id, {
        status: "failed",
        finishedAt: this.#now().toISOString(),
        progress: null,
        result: null,
        error: failure,
      });
      this.#publish((publisher) => {
        this.#backupNotifications.publish({
          status: "failed",
          path: null,
          bytes: null,
          error: failure.message,
        }, publisher);
      });
    }
  }
}
