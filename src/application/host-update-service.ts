import { randomUUID } from "node:crypto";
import type { ChatEvent, ChatNotice } from "../domain/chat.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { defaultLogger, logError } from "./logger.js";
import { publishOrLog } from "./notification-publish.js";
import type { NotificationPublisher } from "../domain/notification.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  UPDATE_DELIVERY_BATCH_LIMIT,
  UPDATE_SCHEDULED_GRACE_MS,
  boundDiagnostic,
  type UpdateOperationKind,
  type UpdateOperationRecord,
  type UpdateStepRecord,
} from "../domain/update.js";
import type { ProcessLiveness, UpdateDispatcher, UpdateStore } from "./ports.js";
import {
  UpdateOperationNotificationProducer,
  updateDiagnosticBody,
  updateNoticeMetadata,
} from "./update-notification-producer.js";

export interface ChatNoticeStore {
  find(id: string): unknown | null;
  insertNoticeIfAbsent(notice: ChatNotice): boolean;
}

export interface HostUpdateServiceOptions {
  packageRoot: string;
  openUpdates: () => UpdateStore;
  openChats: () => ChatNoticeStore;
  dispatcher: UpdateDispatcher;
  liveness: ProcessLiveness;
  broadcast: (event: ChatEvent) => void;
  now?: () => Date;
  /** Structured log sink; defaults to defaultLogger (JSON lines on stderr). */
  log?: (record: Record<string, unknown>) => void;
  scheduledGraceMs?: number;
  deliveryBatchLimit?: number;
  notifications?: NotificationPublisher;
}

export interface ScheduleUpdateInput {
  kind?: UpdateOperationKind;
  tunnel: boolean;
  chatId: string | null;
  sessionId: string | null;
}

export interface ScheduledUpdateResult {
  operationId: string;
  scheduled: true;
  tunnel: boolean;
}

const PREFLIGHT_MESSAGE =
  "In-chat restart requires the active pi-kit-engine.service systemd user unit. Run \"pi-kit service install\" and start pi-kit-engine.service, or run \"pi-kit restart\" from an external terminal.";
const UPDATE_PREFLIGHT_MESSAGE =
  "In-chat update requires the active pi-kit-engine.service systemd user unit and a working systemd-run dispatcher. Run \"pi-kit service install\" and start pi-kit-engine.service, or run \"pi update git:github.com/KrohEsteban/pi-kit\" then \"pi-kit restart [--tunnel]\" from an external terminal.";
const UPDATE_PROBE_MESSAGE =
  "In-chat update requires a working systemd-run dispatcher to detach the update transaction. Run \"pi update git:github.com/KrohEsteban/pi-kit\" then \"pi-kit restart [--tunnel]\" from an external terminal.";
const DISPATCH_HINT =
  "Ensure a systemd user session is available; run pi-kit service install, start pi-kit-engine.service, or run pi-kit restart from an external terminal";

function dispatchFailureMessage(detail: string): string {
  const prefix = "Failed to dispatch detached update transaction: ";
  const suffix = `. ${DISPATCH_HINT}`;
  const maxDetail = Math.max(1, MAX_UPDATE_ERROR_CHARS - prefix.length - suffix.length);
  return `${prefix}${boundDiagnostic(detail, maxDetail)}${suffix}`;
}

export function buildUpdateNotice(
  operation: UpdateOperationRecord,
  steps: UpdateStepRecord[],
  id: string,
  createdAt: string,
): ChatNotice {
  const { title, level } = updateNoticeMetadata(operation.status);
  return {
    id,
    chatId: operation.chatId ?? "",
    createdAt,
    level,
    title,
    body: updateDiagnosticBody(operation, steps),
    operationId: operation.id,
  };
}

export class HostUpdateService {
  readonly #packageRoot: string;
  readonly #openUpdates: () => UpdateStore;
  readonly #openChats: () => ChatNoticeStore;
  readonly #dispatcher: UpdateDispatcher;
  readonly #liveness: ProcessLiveness;
  readonly #broadcast: (event: ChatEvent) => void;
  readonly #now: () => Date;
  readonly #log: (record: Record<string, unknown>) => void;
  readonly #scheduledGraceMs: number;
  readonly #deliveryBatchLimit: number;
  readonly #notifications: NotificationPublisher | undefined;
  readonly #operationProducer = new UpdateOperationNotificationProducer();
  #delivering = false;
  #reconciling = false;

  public constructor(options: HostUpdateServiceOptions) {
    this.#packageRoot = options.packageRoot;
    this.#openUpdates = options.openUpdates;
    this.#openChats = options.openChats;
    this.#dispatcher = options.dispatcher;
    this.#liveness = options.liveness;
    this.#broadcast = options.broadcast;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? defaultLogger;
    this.#scheduledGraceMs = options.scheduledGraceMs ?? UPDATE_SCHEDULED_GRACE_MS;
    this.#deliveryBatchLimit = options.deliveryBatchLimit ?? UPDATE_DELIVERY_BATCH_LIMIT;
    this.#notifications = options.notifications;
  }

  public async schedule(input: ScheduleUpdateInput): Promise<ScheduledUpdateResult> {
    const kind = input.kind ?? "restart";
    let engineActive = false;
    try {
      engineActive = await this.#dispatcher.engineActive();
    } catch {
      engineActive = false;
    }
    if (!engineActive) {
      throw new AppError(
        "update_dispatch_unavailable",
        kind === "update" ? UPDATE_PREFLIGHT_MESSAGE : PREFLIGHT_MESSAGE,
        503,
      );
    }
    if (kind === "update") {
      let dispatchAvailable = false;
      try {
        dispatchAvailable = await this.#dispatcher.updateDispatchAvailable();
      } catch {
        dispatchAvailable = false;
      }
      if (!dispatchAvailable) {
        throw new AppError("update_dispatch_unavailable", UPDATE_PROBE_MESSAGE, 503);
      }
    }
    const operationId = randomUUID();
    const store = this.#openUpdates();
    store.insertScheduled({
      operationId,
      kind,
      tunnel: input.tunnel,
      packageRoot: this.#packageRoot,
      chatId: input.chatId,
      sessionId: input.sessionId,
      createdAt: this.#now().toISOString(),
    });
    try {
      await this.#dispatcher.detachUpdateTransaction(operationId);
    } catch (error) {
      const message = error instanceof AppError && error.code === "update_dispatch_unavailable"
        ? boundDiagnostic(error.message, MAX_UPDATE_ERROR_CHARS)
        : dispatchFailureMessage(errorMessage(error));
      const failedAt = this.#now().toISOString();
      let recorded = false;
      try {
        store.skipPendingSteps(operationId, failedAt, "Skipped: dispatch failed");
        store.finishOperation(operationId, {
          status: "failed",
          errorCode: "update_dispatch_unavailable",
          errorMessage: message,
          finishedAt: failedAt,
        });
        recorded = true;
      } catch (recordError) {
        logError(this.#log, recordError, {
          event: "update_dispatch_record_failed",
          operationId,
          message: boundDiagnostic(errorMessage(recordError), MAX_UPDATE_ERROR_CHARS),
        });
      }
      if (recorded && this.#notifications !== undefined) {
        try {
          this.#mirrorDispatchFailure(store, operationId);
        } catch (deliveryError) {
          logError(this.#log, deliveryError, {
            event: "update_delivery_failed",
            operationId,
            message: boundDiagnostic(errorMessage(deliveryError), MAX_UPDATE_ERROR_CHARS),
          });
        }
      }
      logError(this.#log, error, {
        event: "update_dispatch_failed",
        operationId,
        code: "update_dispatch_unavailable",
        message,
      });
      throw new AppError("update_dispatch_unavailable", message, 503);
    }
    return { operationId, scheduled: true, tunnel: input.tunnel };
  }

  public async reconcileInFlight(): Promise<void> {
    if (this.#reconciling) return;
    this.#reconciling = true;
    try {
      const nowMs = this.#now().getTime();
      const store = this.#openUpdates();
      for (const operation of store.listInFlight()) {
        let reason: string | null = null;
        if (operation.status === "running") {
          const alive = operation.runnerPid !== null
            && this.#liveness.isAlive(
              operation.runnerPid,
              operation.runnerStarttime,
              operation.runnerBootId,
            );
          if (!alive) reason = "Interrupted: update runner is no longer running";
        } else {
          const createdMs = Date.parse(operation.createdAt);
          if (!Number.isFinite(createdMs) || nowMs - createdMs > this.#scheduledGraceMs) {
            reason = "Interrupted: scheduled update did not start";
          }
        }
        if (reason === null) continue;
        const finishedAt = this.#now().toISOString();
        const message = boundDiagnostic(reason, MAX_UPDATE_ERROR_CHARS);
        store.skipRunningAndPendingSteps(operation.id, finishedAt, "Skipped: update interrupted");
        store.finishOperation(operation.id, {
          status: "interrupted",
          errorCode: "update_interrupted",
          errorMessage: message,
          finishedAt,
        });
        this.#log({
          level: "warning",
          event: "update_interrupted",
          operationId: operation.id,
          message,
        });
      }
    } finally {
      this.#reconciling = false;
    }
  }

  #mirrorDispatchFailure(store: UpdateStore, operationId: string): void {
    if (this.#notifications === undefined) return;
    const operation = store.findById(operationId);
    if (operation === null) return;
    const steps = store.listSteps(operationId);
    const chatExists = operation.chatId !== null
      && this.#openChats().find(operation.chatId) !== null;
    // Mirror the durable notification now, but leave chat notice delivery pending so the engine's
    // delivery tick (with its SSE broadcast) can emit and mark the chat notice exactly once.
    this.#mirror(operation, steps, chatExists);
  }

  #mirror(
    operation: UpdateOperationRecord,
    steps: UpdateStepRecord[],
    chatExists: boolean,
  ): boolean {
    if (this.#notifications === undefined) return true;
    const notifications = this.#notifications;
    const result = publishOrLog(
      () => this.#operationProducer.publish({ operation, steps, chatExists }, notifications),
      {
        logger: this.#log,
        failureField: "event",
        context: (error) => ({
          operationId: operation.id,
          message: boundDiagnostic(errorMessage(error), MAX_UPDATE_ERROR_CHARS),
        }),
      },
    );
    return result.ok;
  }

  public async deliverOutcomes(): Promise<void> {
    if (this.#delivering) return;
    this.#delivering = true;
    try {
      const store = this.#openUpdates();
      const operations = store.listPendingDelivery(this.#deliveryBatchLimit);
      if (operations.length === 0) return;
      const chats = this.#openChats();
      for (const operation of operations) {
        const steps = store.listSteps(operation.id);
        const chatExists = operation.chatId !== null && chats.find(operation.chatId) !== null;
        if (!this.#mirror(operation, steps, chatExists)) continue;
        if (operation.chatId === null) {
          store.markNoticeDelivery(operation.id, "delivered");
          continue;
        }
        if (!chatExists) {
          store.markNoticeDelivery(operation.id, "chat_missing");
          continue;
        }
        const notice = buildUpdateNotice(
          operation,
          steps,
          randomUUID(),
          this.#now().toISOString(),
        );
        const inserted = chats.insertNoticeIfAbsent(notice);
        if (inserted) {
          this.#broadcast({
            type: "notice",
            chatId: notice.chatId,
            message: `${notice.title}\n${notice.body}`,
            level: notice.level,
            noticeId: notice.id,
          });
        }
        store.markNoticeDelivery(operation.id, "delivered");
      }
    } finally {
      this.#delivering = false;
    }
  }
}
