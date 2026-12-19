import type { DatabaseSync } from "node:sqlite";
import type { ChatListCursor, ChatSummary } from "../domain/chat.js";
import { AppError } from "../domain/errors.js";
import { openSqliteDatabase } from "./sqlite-database.js";

interface ChatRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

function mapRow(row: ChatRow): ChatSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    busy: false,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export interface ChatListPageOptions {
  limit: number;
  q?: string;
  after?: ChatListCursor;
}

export interface ChatListPageResult {
  rows: ChatSummary[];
  hasMore: boolean;
}

export class ChatRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    this.#database = openSqliteDatabase(path);
  }

  public create(summary: ChatSummary): void {
    this.#database.prepare(
      "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run(summary.id, summary.title, summary.createdAt, summary.updatedAt);
  }

  public listPage(options: ChatListPageOptions): ChatListPageResult {
    const conditions: string[] = [];
    const parameters: (string | number)[] = [];
    if (options.q !== undefined) {
      conditions.push("title LIKE ? ESCAPE '\\'");
      parameters.push(`%${escapeLike(options.q)}%`);
    }
    if (options.after !== undefined) {
      conditions.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      parameters.push(options.after.updatedAt, options.after.updatedAt, options.after.id);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.#database.prepare(
      `SELECT id, title, created_at, updated_at FROM chats${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).all(...parameters, options.limit + 1) as unknown as ChatRow[];
    const hasMore = rows.length > options.limit;
    return { rows: rows.slice(0, options.limit).map(mapRow), hasMore };
  }

  public find(id: string): ChatSummary | null {
    const row = this.#database.prepare(
      "SELECT id, title, created_at, updated_at FROM chats WHERE id = ?",
    ).get(id) as unknown as ChatRow | undefined;
    return row === undefined ? null : mapRow(row);
  }

  public require(id: string): ChatSummary {
    const summary = this.find(id);
    if (summary === null) throw new AppError("chat_not_found", "Chat not found", 404);
    return summary;
  }

  public touch(id: string, timestamp: string, title?: string): void {
    this.#database.prepare(
      "UPDATE chats SET updated_at = ?, title = COALESCE(?, title) WHERE id = ?",
    ).run(timestamp, title ?? null, id);
  }

  public rename(id: string, title: string, timestamp: string): ChatSummary | null {
    const result = this.#database.prepare(
      "UPDATE chats SET title = ?, updated_at = ? WHERE id = ?",
    ).run(title, timestamp, id);
    if (Number(result.changes) === 0) return null;
    return this.find(id);
  }

  public delete(id: string): boolean {
    const result = this.#database.prepare("DELETE FROM chats WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  public close(): void {
    this.#database.close();
  }
}
