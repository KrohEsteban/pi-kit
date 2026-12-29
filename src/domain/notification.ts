import { AppError } from "./errors.js";

export const NOTIFICATION_LEVELS = ["info", "warning", "error"] as const;

export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

export const DEFAULT_NOTIFICATION_LIST_LIMIT = 50;
export const MAX_NOTIFICATION_LIST_LIMIT = 200;
export const DEFAULT_NOTIFICATION_TOOL_LIMIT = 20;
export const MAX_NOTIFICATION_TOOL_LIMIT = 50;
export const MAX_NOTIFICATION_TITLE_CHARS = 200;
export const MAX_NOTIFICATION_BODY_CHARS = 4000;
export const MAX_NOTIFICATION_REF_CHARS = 2048;
export const MAX_NOTIFICATION_DEDUPE_KEY_CHARS = 200;
export const MAX_NOTIFICATION_CURSOR_CHARS = 512;
export const NOTIFICATION_RETENTION_DAYS = 30;

const DEDUPE_KEY_PATTERN = /^[A-Za-z0-9:._-]+$/;

export interface NotificationDraft {
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref?: string | null;
  dedupeKey?: string;
}

export interface NotificationRecord {
  id: string;
  createdAt: string;
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref: string | null;
  readAt: string | null;
}

export interface NotificationQuery {
  unread?: boolean;
  level?: NotificationLevel;
  limit?: number;
  cursor?: unknown;
}

export interface NotificationReadAllQuery {
  unread?: boolean;
  level?: NotificationLevel;
}

export interface NotificationPage {
  notifications: NotificationRecord[];
  unreadCount: number;
  nextCursor: string | null;
}

export interface NotificationCursor {
  v: 1;
  createdAt: string;
  id: string;
}

export interface NotificationPublisher {
  publish(input: NotificationDraft): NotificationRecord;
}

export interface NotificationProducer<Event> {
  readonly source: string;
  publish(event: Event, publisher: NotificationPublisher): NotificationRecord | null;
}

export function validateNotificationDedupeKey(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > MAX_NOTIFICATION_DEDUPE_KEY_CHARS
    || !DEDUPE_KEY_PATTERN.test(raw)
  ) {
    throw new AppError(
      "invalid_notification",
      `dedupeKey must be 1-${MAX_NOTIFICATION_DEDUPE_KEY_CHARS} characters of letters, digits, '.', '_', ':', or '-'`,
      400,
    );
  }
  return raw;
}

function invalidCursor(message = "cursor is invalid"): AppError {
  return new AppError("invalid_notification_cursor", message, 400);
}

export function encodeNotificationCursor(cursor: NotificationCursor): string {
  return Buffer.from(
    JSON.stringify({ v: 1, createdAt: cursor.createdAt, id: cursor.id }),
    "utf8",
  ).toString("base64url");
}

export function decodeNotificationCursor(raw: unknown): NotificationCursor | null {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > MAX_NOTIFICATION_CURSOR_CHARS
    || !/^[A-Za-z0-9_-]+$/.test(raw)
  ) {
    throw invalidCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalidCursor();
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1
    || typeof record.createdAt !== "string"
    || record.createdAt.length === 0
    || record.createdAt.length > 64
    || typeof record.id !== "string"
    || record.id.length === 0
    || record.id.length > 128
  ) {
    throw invalidCursor();
  }
  return { v: 1, createdAt: record.createdAt, id: record.id };
}
