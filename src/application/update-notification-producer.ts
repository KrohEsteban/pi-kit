import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationLevel,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  MAX_UPDATE_NOTICE_BODY_CHARS,
  boundDiagnostic,
  boundNoticeBody,
  type UpdateOperationRecord,
  type UpdateStepRecord,
} from "../domain/update.js";

export interface UpdateNoticeMetadata {
  title: string;
  level: NotificationLevel;
}

export interface UpdateOperationNotificationEvent {
  operation: UpdateOperationRecord;
  steps: UpdateStepRecord[];
  chatExists: boolean;
}

export interface ExternalUpdateRestartEvent {
  invocationId: string;
  status: "succeeded" | "failed";
  engineRestarted: boolean;
  tunnel: boolean;
  error: string | null;
}

export function updateNoticeMetadata(status: UpdateOperationRecord["status"]): UpdateNoticeMetadata {
  if (status === "succeeded") return { title: "Host update succeeded", level: "info" };
  if (status === "failed") return { title: "Host update failed", level: "error" };
  if (status === "interrupted") return { title: "Host update interrupted", level: "warning" };
  return { title: "Host update cancelled", level: "warning" };
}

export function updateDiagnosticLines(
  operation: UpdateOperationRecord,
  steps: UpdateStepRecord[],
): string[] {
  const lines = [
    `Kind: ${operation.kind}`,
    ...steps.map((step) => {
      const summary = step.summary.length > 0 ? ` - ${step.summary}` : "";
      return `${step.name}: ${step.status}${summary}`;
    }),
  ];
  if (operation.errorCode !== null || operation.errorMessage !== null) {
    const parts = [operation.errorCode ?? "unknown", operation.errorMessage ?? ""].filter(
      (part) => part.length > 0,
    );
    lines.push(`error: ${parts.join(" ")}`);
  }
  return lines;
}

export function updateDiagnosticBody(
  operation: UpdateOperationRecord,
  steps: UpdateStepRecord[],
): string {
  return boundNoticeBody(updateDiagnosticLines(operation, steps)).slice(0, MAX_UPDATE_NOTICE_BODY_CHARS);
}

export function updateNotificationRef(chatId: string | null, chatExists: boolean): string {
  if (!chatExists || chatId === null || chatId.length === 0) return "/operations";
  return `/?chat=${encodeURIComponent(chatId)}`;
}

function boundedTitle(title: string): string {
  return boundDiagnostic(title, MAX_NOTIFICATION_TITLE_CHARS).slice(0, MAX_NOTIFICATION_TITLE_CHARS);
}

function operationBody(operation: UpdateOperationRecord, steps: UpdateStepRecord[]): string {
  return boundNoticeBody([
    `Status: ${operation.status}`,
    `Operation: ${operation.id}`,
    ...updateDiagnosticLines(operation, steps),
  ]).slice(0, MAX_NOTIFICATION_BODY_CHARS);
}

export class UpdateOperationNotificationProducer
implements NotificationProducer<UpdateOperationNotificationEvent> {
  public readonly source = "update";

  public publish(
    event: UpdateOperationNotificationEvent,
    publisher: NotificationPublisher,
  ): NotificationRecord | null {
    const metadata = updateNoticeMetadata(event.operation.status);
    return publisher.publish({
      level: metadata.level,
      source: this.source,
      title: boundedTitle(metadata.title),
      body: operationBody(event.operation, event.steps),
      ref: updateNotificationRef(event.operation.chatId, event.chatExists),
      dedupeKey: `update:${event.operation.id}:outcome`,
    });
  }
}

export class ExternalUpdateNotificationProducer
implements NotificationProducer<ExternalUpdateRestartEvent> {
  public readonly source = "update";

  public publish(
    event: ExternalUpdateRestartEvent,
    publisher: NotificationPublisher,
  ): NotificationRecord | null {
    const succeeded = event.status === "succeeded";
    const metadata = updateNoticeMetadata(event.status);
    const lines = [
      `Status: ${event.status}`,
      `Invocation: ${boundDiagnostic(event.invocationId, 120)}`,
    ];
    if (succeeded) {
      lines.push(event.engineRestarted ? "Engine: restarted" : "Engine: inactive, restart skipped. Run pi-kit service install if the unit is missing, then start it with systemctl --user start pi-kit-engine.service or pi-kit start.");
      lines.push(event.tunnel ? "Compose: started with tunnel" : "Compose: started");
    } else {
      lines.push(`Error: ${boundDiagnostic(event.error ?? "Host update failed", MAX_UPDATE_ERROR_CHARS)}`);
    }
    return publisher.publish({
      level: succeeded && !event.engineRestarted ? "warning" : metadata.level,
      source: this.source,
      title: boundedTitle(metadata.title),
      body: boundNoticeBody(lines).slice(0, MAX_NOTIFICATION_BODY_CHARS),
      ref: "/operations",
      dedupeKey: `update:external:${event.invocationId}:outcome`,
    });
  }
}
