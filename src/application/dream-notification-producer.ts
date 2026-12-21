import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationLevel,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import { boundDiagnostic } from "../domain/update.js";

export type DreamFailureCode =
  | "dream_failed"
  | "dream_timeout"
  | "dream_stalled"
  | "dream_cancelled";

export interface DreamFailureEvent {
  runId: string;
  code: DreamFailureCode;
  message: string;
  startedAt: string;
}

export interface DreamCompletionEvent {
  runId: string;
  ran: boolean;
  processed: number;
  cursor: number;
}

const TITLES: Record<DreamFailureCode, string> = {
  dream_failed: "Dream run failed",
  dream_timeout: "Dream run timed out",
  dream_stalled: "Dream run stalled",
  dream_cancelled: "Dream run cancelled",
};

const LEVELS: Record<DreamFailureCode, NotificationLevel> = {
  dream_failed: "error",
  dream_timeout: "error",
  dream_stalled: "error",
  dream_cancelled: "warning",
};

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1)}…`;
}

function dedupeKey(runId: string): string {
  return `dream:${runId}:outcome`;
}

function boundedTitle(title: string): string {
  return truncate(boundDiagnostic(title, MAX_NOTIFICATION_TITLE_CHARS), MAX_NOTIFICATION_TITLE_CHARS);
}

export class DreamFailureProducer implements NotificationProducer<DreamFailureEvent> {
  public readonly source = "dream";

  public publish(event: DreamFailureEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const title = TITLES[event.code];
    if (title === undefined) return null;
    const runId = boundDiagnostic(event.runId, 120) || "unknown";
    const startedAt = boundDiagnostic(event.startedAt, 80) || "unknown";
    const suffix = `\nRun artifacts: agent-runs/${runId}\nStarted: ${startedAt}`;
    const cleaned = boundDiagnostic(
      event.message.trim().length > 0 ? event.message : "Dream run failed",
      MAX_NOTIFICATION_BODY_CHARS,
    ) || "Dream run failed";
    const available = Math.max(1, MAX_NOTIFICATION_BODY_CHARS - suffix.length);
    const message = truncate(cleaned, available);
    const body = `${message}${suffix}`.slice(0, MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: LEVELS[event.code],
      source: this.source,
      title: boundedTitle(title),
      body,
      ref: "/operations",
      dedupeKey: dedupeKey(event.runId),
    });
  }
}

export class DreamCompletionProducer implements NotificationProducer<DreamCompletionEvent> {
  public readonly source = "dream";

  public publish(event: DreamCompletionEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const title = event.ran ? "Dream completed" : "Dream did not run";
    const lines = event.ran
      ? [
        "Dream consolidated pending memory.",
        "Ran: true",
        `Processed: ${event.processed}`,
        `Cursor: ${event.cursor}`,
      ]
      : [
        "Dream did not run because there were no pending memory entries or staging proposals.",
        "Ran: false",
        `Processed: ${event.processed}`,
        `Cursor: ${event.cursor}`,
      ];
    return publisher.publish({
      level: "info",
      source: this.source,
      title: boundedTitle(title),
      body: lines.join("\n").slice(0, MAX_NOTIFICATION_BODY_CHARS),
      ref: "/operations",
      dedupeKey: dedupeKey(event.runId),
    });
  }
}
