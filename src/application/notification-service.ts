import { randomUUID } from "node:crypto";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_NOTIFICATION_LIST_LIMIT,
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_LIST_LIMIT,
  MAX_NOTIFICATION_REF_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  NOTIFICATION_LEVELS,
  NOTIFICATION_RETENTION_DAYS,
  decodeNotificationCursor,
  encodeNotificationCursor,
  validateNotificationDedupeKey,
  type NotificationDraft,
  type NotificationLevel,
  type NotificationPage,
  type NotificationPublisher,
  type NotificationQuery,
  type NotificationReadAllQuery,
  type NotificationRecord,
} from "../domain/notification.js";
import { classifyNotificationRef } from "../domain/notification-ref.js";
import type { NotificationRepository } from "../infrastructure/notification-repository.js";

const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DAY_MS = 86_400_000;

function isLevel(value: unknown): value is NotificationLevel {
  return typeof value === "string" && (NOTIFICATION_LEVELS as readonly string[]).includes(value);
}

function invalid(detail: string): AppError {
  return new AppError("invalid_notification", detail, 400);
}

function validateRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw invalid("ref must be a string or null");
  const ref = raw.trim();
  if (ref.length === 0) return null;
  if (ref.length > MAX_NOTIFICATION_REF_CHARS) {
    throw invalid(`ref must be at most ${MAX_NOTIFICATION_REF_CHARS} characters`);
  }
  if (classifyNotificationRef(ref) === null) {
    throw invalid("ref must be a same-origin relative path or an http(s) URL");
  }
  return ref;
}

function validateUnread(raw: unknown): void {
  if (raw !== undefined && typeof raw !== "boolean") {
    throw new AppError("invalid_notification_query", "unread must be a boolean", 400);
  }
}

function validateLevel(raw: unknown): NotificationLevel | undefined {
  if (raw === undefined) return undefined;
  if (!isLevel(raw)) {
    throw new AppError(
      "invalid_notification_level",
      `level must be one of ${NOTIFICATION_LEVELS.join(", ")}`,
      400,
    );
  }
  return raw;
}

export class NotificationService implements NotificationPublisher {
  readonly #repository: NotificationRepository;
  readonly #now: () => Date;

  public constructor(repository: NotificationRepository, now: () => Date = () => new Date()) {
    this.#repository = repository;
    this.#now = now;
  }

  public publish(draft: NotificationDraft): NotificationRecord {
    if (typeof draft !== "object" || draft === null) throw invalid("notification must be an object");
    if (!isLevel(draft.level)) {
      throw invalid(`level must be one of ${NOTIFICATION_LEVELS.join(", ")}`);
    }
    if (typeof draft.source !== "string" || !SOURCE_PATTERN.test(draft.source)) {
      throw invalid("source must be 1-64 lowercase letters, digits, '.', '_', or '-'");
    }
    if (typeof draft.title !== "string") throw invalid("title must be a string");
    const title = draft.title.trim();
    if (title.length === 0) throw invalid("title must not be empty");
    if (title.length > MAX_NOTIFICATION_TITLE_CHARS) {
      throw invalid(`title must be at most ${MAX_NOTIFICATION_TITLE_CHARS} characters`);
    }
    if (typeof draft.body !== "string" || draft.body.trim().length === 0) {
      throw invalid("body must not be empty");
    }
    if (draft.body.length > MAX_NOTIFICATION_BODY_CHARS) {
      throw invalid(`body must be at most ${MAX_NOTIFICATION_BODY_CHARS} characters`);
    }
    const ref = validateRef(draft.ref);
    const dedupeKey = validateNotificationDedupeKey(draft.dedupeKey);
    const record: NotificationRecord = {
      id: randomUUID(),
      createdAt: this.#now().toISOString(),
      level: draft.level,
      source: draft.source,
      title,
      body: draft.body,
      ref,
      readAt: null,
    };
    return this.#repository.insert(record, dedupeKey);
  }

  public list(query: NotificationQuery = {}): NotificationPage {
    validateUnread(query.unread);
    const level = validateLevel(query.level);
    let limit = DEFAULT_NOTIFICATION_LIST_LIMIT;
    if (query.limit !== undefined) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_NOTIFICATION_LIST_LIMIT) {
        throw new AppError(
          "invalid_notification_limit",
          `limit must be an integer between 1 and ${MAX_NOTIFICATION_LIST_LIMIT}`,
          400,
        );
      }
      limit = query.limit;
    }
    decodeNotificationCursor(query.cursor);
    const page = this.#repository.listPage({
      ...(query.unread === undefined ? {} : { unread: query.unread }),
      ...(level === undefined ? {} : { level }),
      limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
    const last = page.notifications.at(-1);
    const nextCursor = page.hasMore && last !== undefined
      ? encodeNotificationCursor({ v: 1, createdAt: last.createdAt, id: last.id })
      : null;
    return {
      notifications: page.notifications,
      unreadCount: this.#repository.countUnread(),
      nextCursor,
    };
  }

  public get(id: string): NotificationRecord {
    const record = this.#repository.find(id);
    if (record === null) throw new AppError("notification_not_found", "Notification not found", 404);
    return record;
  }

  public unreadCount(): number {
    return this.#repository.countUnread();
  }

  public markRead(id: string): NotificationRecord {
    const record = this.#repository.markRead(id, this.#now().toISOString());
    if (record === null) throw new AppError("notification_not_found", "Notification not found", 404);
    return record;
  }

  public purgeOlderThan(days: number = NOTIFICATION_RETENTION_DAYS): number {
    if (!Number.isFinite(days) || days < 0) {
      throw new AppError(
        "invalid_notification_retention",
        "retention days must be a finite non-negative number",
        400,
      );
    }
    if (days === 0) return 0;
    const cutoff = new Date(this.#now().getTime() - days * DAY_MS).toISOString();
    return this.#repository.deleteOlderThan(cutoff);
  }

  public markAllRead(query: NotificationReadAllQuery = {}): number {
    validateUnread(query.unread);
    const level = validateLevel(query.level);
    return this.#repository.markAllRead(this.#now().toISOString(), {
      ...(query.unread === undefined ? {} : { unread: query.unread }),
      ...(level === undefined ? {} : { level }),
    });
  }

  public close(): void {
    this.#repository.close();
  }
}
