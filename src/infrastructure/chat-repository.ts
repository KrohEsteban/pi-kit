import type { DatabaseSync } from "node:sqlite";
import type { ChatListCursor, ChatNotice, ChatSummary } from "../domain/chat.js";
import { AppError } from "../domain/errors.js";
import { MAX_CHAT_NOTICES_PER_SNAPSHOT } from "../domain/update.js";
import { openSqliteDatabase } from "./sqlite-database.js";

interface ChatRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface ChatNoticeRow {
  id: string;
  chat_id: string;
  created_at: string;
  level: "info" | "warning" | "error";
  title: string;
  body: string;
  operation_id: string | null;
}

function mapNoticeRow(row: ChatNoticeRow): ChatNotice {
  return {
    id: row.id,
    chatId: row.chat_id,
    createdAt: row.created_at,
    level: row.level,
    title: row.title,
    body: row.body,
    operationId: row.operation_id,
  };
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

export interface ChatRepositoryOptions {
  maxSchemaVersion?: number;
}

export class ChatRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string, options: ChatRepositoryOptions = {}) {
    this.#database = openSqliteDatabase(path,
      options.maxSchemaVersion === undefined
        ? {}
        : { maxSchemaVersion: options.maxSchemaVersion });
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

  public listAll(): ChatSummary[] {
    const rows = this.#database.prepare(
      "SELECT id, title, created_at, updated_at FROM chats ORDER BY updated_at DESC, id DESC",
    ).all() as unknown as ChatRow[];
    return rows.map(mapRow);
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
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#database.prepare("DELETE FROM chats WHERE id = ?").run(id);
      this.#database.prepare("DELETE FROM chat_notices WHERE chat_id = ?").run(id);
      this.#database.exec("COMMIT");
      return Number(result.changes) > 0;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public listNotices(chatId: string, limit: number): ChatNotice[] {
    const boundedLimit = Math.min(limit, MAX_CHAT_NOTICES_PER_SNAPSHOT);
    const rows = this.#database.prepare(
      "SELECT id, chat_id, created_at, level, title, body, operation_id FROM chat_notices WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(chatId, boundedLimit) as unknown as ChatNoticeRow[];
    return rows.reverse().map(mapNoticeRow);
  }

  public insertNoticeIfAbsent(notice: ChatNotice): boolean {
    const result = this.#database.prepare(
      "INSERT INTO chat_notices (id, chat_id, created_at, level, title, body, operation_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id, chat_id) DO NOTHING",
    ).run(
      notice.id,
      notice.chatId,
      notice.createdAt,
      notice.level,
      notice.title,
      notice.body,
      notice.operationId,
    );
    return Number(result.changes) > 0;
  }

  public close(): void {
    this.#database.close();
  }
}
