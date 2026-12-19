import { randomUUID } from "node:crypto";
import type { ChatEvent, ChatNotice } from "../domain/chat.js";
import { AppError, errorMessage } from "../domain/errors.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  MAX_UPDATE_NOTICE_BODY_CHARS,
  UPDATE_DELIVERY_BATCH_LIMIT,
  UPDATE_SCHEDULED_GRACE_MS,
  boundDiagnostic,
  boundNoticeBody,
  type UpdateOperationRecord,
  type UpdateStepRecord,
} from "../domain/update.js";
import type { ProcessLiveness, UpdateDispatcher, UpdateStore } from "./ports.js";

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
  log?: (record: Record<string, unknown>) => void;
  scheduledGraceMs?: number;
  deliveryBatchLimit?: number;
}

export interface ScheduleUpdateInput {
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
const DISPATCH_HINT =
  "Ensure a systemd user session is available; run pi-kit service install, start pi-kit-engine.service, or run pi-kit restart from an external terminal";

function dispatchFailureMessage(detail: string): string {
  const prefix = "Failed to dispatch detached update transaction: ";
  const suffix = `. ${DISPATCH_HINT}`;
  const maxDetail = Math.max(1, MAX_UPDATE_ERROR_CHARS - prefix.length - suffix.length);
  return `${prefix}${boundDiagnostic(detail, maxDetail)}${suffix}`;
}

function noticeMetadata(status: UpdateOperationRecord["status"]): {
  title: string;
  level: ChatNotice["level"];
} {
  if (status === "succeeded") return { title: "Host update succeeded", level: "info" };
  if (status === "failed") return { title: "Host update failed", level: "error" };
  if (status === "interrupted") return { title: "Host update interrupted", level: "warning" };
  return { title: "Host update cancelled", level: "warning" };
}

function noticeBody(operation: UpdateOperationRecord, steps: UpdateStepRecord[]): string {
  const lines = steps.map((step) => {
    const summary = step.summary.length > 0 ? ` - ${step.summary}` : "";
    return `${step.name}: ${step.status}${summary}`;
  });
  if (operation.errorCode !== null || operation.errorMessage !== null) {
    const parts = [operation.errorCode ?? "unknown", operation.errorMessage ?? ""].filter(
      (part) => part.length > 0,
    );
    lines.push(`error: ${parts.join(" ")}`);
  }
  return boundNoticeBody(lines).slice(0, MAX_UPDATE_NOTICE_BODY_CHARS);
}

export function buildUpdateNotice(
  operation: UpdateOperationRecord,
  steps: UpdateStepRecord[],
  id: string,
  createdAt: string,
): ChatNotice {
  const { title, level } = noticeMetadata(operation.status);
  return {
    id,
    chatId: operation.chatId ?? "",
    createdAt,
    level,
    title,
    body: noticeBody(operation, steps),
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
    this.#log = options.log ?? (() => {});
    this.#scheduledGraceMs = options.scheduledGraceMs ?? UPDATE_SCHEDULED_GRACE_MS;
    this.#deliveryBatchLimit = options.deliveryBatchLimit ?? UPDATE_DELIVERY_BATCH_LIMIT;
  }

  public async schedule(input: ScheduleUpdateInput): Promise<ScheduledUpdateResult> {
    let engineActive = false;
    try {
      engineActive = await this.#dispatcher.engineActive();
    } catch {
      engineActive = false;
    }
    if (!engineActive) {
      throw new AppError("update_dispatch_unavailable", PREFLIGHT_MESSAGE, 503);
    }
    const operationId = randomUUID();
    const store = this.#openUpdates();
    store.insertScheduled({
      operationId,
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
      try {
        store.skipPendingSteps(operationId, failedAt, "Skipped: dispatch failed");
        store.finishOperation(operationId, {
          status: "failed",
          errorCode: "update_dispatch_unavailable",
          errorMessage: message,
          finishedAt: failedAt,
        });
      } catch (recordError) {
        this.#log({
          level: "error",
          event: "update_dispatch_record_failed",
          operationId,
          message: boundDiagnostic(errorMessage(recordError), MAX_UPDATE_ERROR_CHARS),
        });
      }
      this.#log({
        level: "error",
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

  public async deliverOutcomes(): Promise<void> {
    if (this.#delivering) return;
    this.#delivering = true;
    try {
      const store = this.#openUpdates();
      const operations = store.listPendingDelivery(this.#deliveryBatchLimit);
      if (operations.length === 0) return;
      const chats = this.#openChats();
      for (const operation of operations) {
        if (operation.chatId === null) continue;
        if (chats.find(operation.chatId) === null) {
          store.markNoticeDelivery(operation.id, "chat_missing");
          continue;
        }
        const notice = buildUpdateNotice(
          operation,
          store.listSteps(operation.id),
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
