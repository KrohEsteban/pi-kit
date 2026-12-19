import type { DatabaseSync } from "node:sqlite";
import type { NotificationLevel, NotificationQuery, NotificationRecord } from "../domain/notification.js";
import { DEFAULT_NOTIFICATION_LIST_LIMIT } from "../domain/notification.js";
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

export class NotificationRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    this.#database = openSqliteDatabase(path);
  }

  public insert(record: NotificationRecord): void {
    this.#database.prepare(
      "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      record.id,
      record.createdAt,
      record.level,
      record.source,
      record.title,
      record.body,
      record.ref,
      record.readAt,
    );
  }

  public find(id: string): NotificationRecord | null {
    const row = this.#database.prepare(
      "SELECT id, created_at, level, source, title, body, ref, read_at FROM notifications WHERE id = ?",
    ).get(id) as unknown as NotificationRow | undefined;
    return row === undefined ? null : mapRow(row);
  }

  public list(query: NotificationQuery): NotificationRecord[] {
    const clauses: string[] = [];
    const parameters: Array<string | number> = [];
    if (query.unread === true) clauses.push("read_at IS NULL");
    if (query.level !== undefined) {
      clauses.push("level = ?");
      parameters.push(query.level);
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    parameters.push(query.limit ?? DEFAULT_NOTIFICATION_LIST_LIMIT);
    const rows = this.#database.prepare(
      `SELECT id, created_at, level, source, title, body, ref, read_at FROM notifications${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...parameters) as unknown as NotificationRow[];
    return rows.map(mapRow);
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

  public markAllRead(at: string): number {
    const result = this.#database.prepare(
      "UPDATE notifications SET read_at = ? WHERE read_at IS NULL",
    ).run(at);
    return Number(result.changes);
  }

  public close(): void {
    this.#database.close();
  }
}
