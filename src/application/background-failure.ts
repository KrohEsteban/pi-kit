import { errorCode, errorMessage, errorStack } from "../domain/errors.js";
import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import { boundDiagnostic } from "../domain/update.js";
import { defaultLogger, errorLogEntry, type ErrorLogContext, type Logger } from "./logger.js";

const BACKGROUND_FAILURE_REF = "/operations";
const MAX_BACKGROUND_ERROR_CHARS = 500;
const BENIGN_FAILURE_CODES = new Set(["chat_not_found", "ENOENT"]);

const FAILURE_TITLES: Record<string, string> = {
  job_tick_failed: "Job scheduler tick failed",
  job_claim_failed: "Job claim failed",
  update_tick_failed: "Update poll failed",
  retention_failed: "Retention janitor failed",
  notifications_purge_failed: "Notification purge failed",
};

export interface ReportBackgroundFailureOptions {
  source: string;
  failureClass: string;
  error: unknown;
  logger?: Logger;
  notifications?: NotificationPublisher;
  now?: () => Date;
  context?: ErrorLogContext;
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, 0);
  return `${value.slice(0, maxChars - 1)}…`;
}

export function isBenignBackgroundFailure(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && BENIGN_FAILURE_CODES.has(code);
}

export function backgroundFailureDedupeKey(failureClass: string, at: Date): string {
  return `background:${failureClass}:${at.toISOString().slice(0, 10)}`;
}

export function logFailureWithStack(
  logger: Logger,
  error: unknown,
  context: ErrorLogContext = {},
): void {
  const entry = errorLogEntry(error, context);
  if (entry.stack === undefined) {
    const stack = errorStack(error);
    if (stack !== undefined) entry.stack = stack;
  }
  logger(entry);
}

export function reportBackgroundFailure(
  options: ReportBackgroundFailureOptions,
): NotificationRecord | null {
  const logger = options.logger ?? defaultLogger;
  logFailureWithStack(logger, options.error, {
    ...(options.context ?? {}),
    event: options.failureClass,
  });
  if (isBenignBackgroundFailure(options.error) || options.notifications === undefined) return null;
  const at = (options.now ?? (() => new Date()))();
  const day = at.toISOString().slice(0, 10);
  const failureTitle = FAILURE_TITLES[options.failureClass] ?? `Background failure: ${options.failureClass}`;
  const title = truncate(
    boundDiagnostic(failureTitle, MAX_NOTIFICATION_TITLE_CHARS),
    MAX_NOTIFICATION_TITLE_CHARS,
  );
  const message = boundDiagnostic(errorMessage(options.error), MAX_BACKGROUND_ERROR_CHARS)
    || "Unknown background failure";
  const body = [
    `Source: ${options.source}`,
    `Failure class: ${options.failureClass}`,
    `UTC day: ${day}`,
    `Error: ${message}`,
    "This warning is deduplicated per failure class and UTC day; the full stack trace is in the engine logs.",
  ].join("\n").slice(0, MAX_NOTIFICATION_BODY_CHARS);
  const dedupeKey = backgroundFailureDedupeKey(options.failureClass, at);
  try {
    return options.notifications.publish({
      level: "warning",
      source: options.source,
      title,
      body,
      ref: BACKGROUND_FAILURE_REF,
      dedupeKey,
    });
  } catch (error) {
    logFailureWithStack(logger, error, {
      code: "notification_publish_failed",
      source: options.source,
      failure_class: options.failureClass,
    });
    return null;
  }
}
