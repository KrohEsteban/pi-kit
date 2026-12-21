import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import { boundDiagnostic } from "../domain/update.js";

export interface BackupNotificationEvent {
  runId: string;
  status: "completed" | "failed";
  path: string | null;
  bytes: number | null;
  error: string | null;
}

const SECRETS_WARNING = "Backups contain credentials and runtime secrets; store them securely and remove old copies.";

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1)}…`;
}

export class BackupNotificationProducer implements NotificationProducer<BackupNotificationEvent> {
  public readonly source = "backup";

  public publish(event: BackupNotificationEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const completed = event.status === "completed";
    const title = truncate(
      boundDiagnostic(completed ? "Backup completed" : "Backup failed", MAX_NOTIFICATION_TITLE_CHARS),
      MAX_NOTIFICATION_TITLE_CHARS,
    );
    const summary = completed
      ? [
        "Backup archive created.",
        `Path: ${boundDiagnostic(event.path ?? "unknown", MAX_NOTIFICATION_BODY_CHARS)}`,
        `Bytes: ${event.bytes ?? 0}`,
      ]
      : [
        "Backup failed.",
        `Error: ${
          boundDiagnostic(
            (event.error ?? "").trim() || "Backup failed",
            MAX_NOTIFICATION_BODY_CHARS,
          )
        }`,
      ];
    const suffix = `\n${SECRETS_WARNING}`;
    const available = Math.max(1, MAX_NOTIFICATION_BODY_CHARS - suffix.length);
    const body = `${truncate(summary.join("\n"), available)}${suffix}`.slice(0, MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: completed ? "info" : "error",
      source: this.source,
      title,
      body,
      ref: "/operations",
      dedupeKey: `backup:${event.runId}:outcome`,
    });
  }
}
