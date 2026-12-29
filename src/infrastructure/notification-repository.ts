import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_NOTIFICATION_LIST_LIMIT,
  NOTIFICATION_LEVELS,
  decodeNotificationCursor,
  type NotificationLevel,
  type NotificationQuery,
  type NotificationReadAllQuery,
  type NotificationRecord,
} from "../domain/notification.js";
import { openSqliteDatabase } from "./sqlite-database.js";

interface NotificationRow {
  id: string;
  created_at: string;
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref: string | null;
  read_at: string | null;
}

export interface NotificationListPage {
  notifications: NotificationRecord[];
  hasMore: boolean;
}

function mapRow(row: NotificationRow): NotificationRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    level: row.level,
    source: row.source,
    title: row.title,
    body: row.body,
    ref: row.ref,
    readAt: row.read_at,
  };
}

function isLevel(value: unknown): value is NotificationLevel {
  return typeof value === "string" && (NOTIFICATION_LEVELS as readonly string[]).includes(value);
}

const NOTIFICATION_COLUMNS = "id, created_at, level, source, title, body, ref, read_at";

export class NotificationRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    this.#database = openSqliteDatabase(path);
  }

  public insert(record: NotificationRecord, dedupeKey: string | null = null): NotificationRecord {
    const result = this.#database.prepare(
      `INSERT INTO notifications (${NOTIFICATION_COLUMNS}, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
    ).run(
      record.id,
      record.createdAt,
      record.level,
      record.source,
      record.title,
      record.body,
      record.ref,
      record.readAt,
      dedupeKey,
    );
    if (Number(result.changes) > 0) return record;
    if (dedupeKey !== null) {
      const existing = this.findByDedupeKey(dedupeKey);
      if (existing !== null) return existing;
    }
    throw new Error("Failed to insert notification");
  }

  public find(id: string): NotificationRecord | null {
    const row = this.#database.prepare(
      `SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE id = ?`,
    ).get(id) as unknown as NotificationRow | undefined;
    return row === undefined ? null : mapRow(row);
  }

  public findByDedupeKey(dedupeKey: string): NotificationRecord | null {
    const row = this.#database.prepare(
      `SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE dedupe_key = ?`,
    ).get(dedupeKey) as unknown as NotificationRow | undefined;
    return row === undefined ? null : mapRow(row);
  }

  public listPage(query: NotificationQuery): NotificationListPage {
    const clauses: string[] = [];
    const parameters: Array<string | number> = [];
    if (query.unread === true) clauses.push("read_at IS NULL");
    if (query.level !== undefined) {
      if (!isLevel(query.level)) {
        throw new AppError(
          "invalid_notification_level",
          `level must be one of ${NOTIFICATION_LEVELS.join(", ")}`,
          400,
        );
      }
      clauses.push("level = ?");
      parameters.push(query.level);
    }
    const cursor = decodeNotificationCursor(query.cursor);
    if (cursor !== null) {
      clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
      parameters.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    const limit = query.limit ?? DEFAULT_NOTIFICATION_LIST_LIMIT;
    const rows = this.#database.prepare(
      `SELECT ${NOTIFICATION_COLUMNS} FROM notifications${where}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...parameters, limit + 1) as unknown as NotificationRow[];
    return {
      notifications: rows.slice(0, limit).map(mapRow),
      hasMore: rows.length > limit,
    };
  }

  public list(query: NotificationQuery): NotificationRecord[] {
    return this.listPage(query).notifications;
  }

  public countUnread(): number {
    const row = this.#database.prepare(
      "SELECT COUNT(*) AS count FROM notifications WHERE read_at IS NULL",
    ).get() as { count?: number | bigint } | undefined;
    return Number(row?.count ?? 0);
  }

  public markRead(id: string, at: string): NotificationRecord | null {
    this.#database.prepare(
      "UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL",
    ).run(at, id);
    return this.find(id);
  }

  public deleteOlderThan(cutoff: string): number {
    const result = this.#database.prepare(
      "DELETE FROM notifications WHERE created_at < ?",
    ).run(cutoff);
    return Number(result.changes);
  }

  public markAllRead(at: string, query: NotificationReadAllQuery = {}): number {
    if (query.unread !== undefined && typeof query.unread !== "boolean") {
      throw new AppError("invalid_notification_query", "unread must be a boolean", 400);
    }
    if (query.level !== undefined && !isLevel(query.level)) {
      throw new AppError(
        "invalid_notification_level",
        `level must be one of ${NOTIFICATION_LEVELS.join(", ")}`,
        400,
      );
    }
    const clauses = ["read_at IS NULL"];
    const parameters: string[] = [];
    if (query.level !== undefined) {
      clauses.push("level = ?");
      parameters.push(query.level);
    }
    const result = this.#database.prepare(
      `UPDATE notifications SET read_at = ? WHERE ${clauses.join(" AND ")}`,
    ).run(at, ...parameters);
    return Number(result.changes);
  }

  public close(): void {
    this.#database.close();
  }
}
