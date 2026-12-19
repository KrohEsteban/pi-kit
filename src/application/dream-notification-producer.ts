import {
  MAX_NOTIFICATION_BODY_CHARS,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";

export type DreamFailureCode = "dream_failed" | "dream_timeout" | "dream_stalled";

export interface DreamFailureEvent {
  runId: string;
  code: DreamFailureCode;
  message: string;
  startedAt: string;
}

const TITLES: Record<DreamFailureCode, string> = {
  dream_failed: "Dream run failed",
  dream_timeout: "Dream run timed out",
  dream_stalled: "Dream run stalled",
};

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1)}…`;
}

export class DreamFailureProducer implements NotificationProducer<DreamFailureEvent> {
  public readonly source = "dream";

  public publish(event: DreamFailureEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const title = TITLES[event.code];
    if (title === undefined) return null;
    const runId = event.runId.slice(0, 120);
    const suffix = `\nRun artifacts: agent-runs/${runId}\nStarted: ${event.startedAt.slice(0, 80)}`;
    const message = event.message.trim().length > 0 ? event.message.trim() : "Dream run failed";
    const available = Math.max(1, MAX_NOTIFICATION_BODY_CHARS - suffix.length);
    const body = `${truncate(message, available)}${suffix}`.slice(0, MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: "error",
      source: this.source,
      title,
      body,
      ref: null,
    });
  }
}
