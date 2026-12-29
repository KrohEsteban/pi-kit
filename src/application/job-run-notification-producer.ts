import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import {
  MAX_JOB_NAME_CHARS,
  catchUpPolicyLine,
  type JobTrigger,
} from "../domain/job.js";
import { truncateText } from "../domain/text.js";

export interface JobRunEvent {
  runId: string;
  jobId: string;
  jobName: string;
  chatId: string;
  status: "succeeded" | "failed";
  summary: string;
  error: string | null;
  missedCount: number;
  missedCapped: boolean;
  trigger: JobTrigger;
  startedAt: string;
  finishedAt: string;
}

export class JobRunNotificationProducer implements NotificationProducer<JobRunEvent> {
  public readonly source = "job";

  public publish(event: JobRunEvent, publisher: NotificationPublisher): NotificationRecord | null {
    if (event.status !== "succeeded" && event.status !== "failed") return null;
    const succeeded = event.status === "succeeded";
    const name = truncateText(event.jobName.trim() || "Unnamed job", MAX_JOB_NAME_CHARS);
    const title = truncateText(
      `${succeeded ? "Job succeeded" : "Job failed"}: ${name}`,
      MAX_NOTIFICATION_TITLE_CHARS,
    );
    const header: string[] = [
      `Run: ${event.runId}`,
      `Job: ${name} (${event.jobId})`,
      `Chat: ${event.chatId}`,
    ];
    if (event.trigger === "catch_up" || event.missedCount > 0) {
      header.push(catchUpPolicyLine(event.missedCount, event.missedCapped));
    }
    header.push(`Started: ${event.startedAt}`, `Finished: ${event.finishedAt}`);
    const detail = succeeded
      ? (event.summary.trim().length > 0 ? event.summary.trim() : "Turn completed without assistant text.")
      : (event.error !== null && event.error.trim().length > 0 ? event.error.trim() : "Job run failed");
    const prefix = `${header.join("\n")}\n${succeeded ? "Summary" : "Error"}: `;
    const available = Math.max(1, MAX_NOTIFICATION_BODY_CHARS - prefix.length);
    const body = `${prefix}${truncateText(detail, available)}`.slice(0, MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: succeeded ? "info" : "error",
      source: this.source,
      title,
      body,
      ref: `/?chat=${encodeURIComponent(event.chatId)}`,
      dedupeKey: `job:${event.runId}:outcome`,
    });
  }
}
