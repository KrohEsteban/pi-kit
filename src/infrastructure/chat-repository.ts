import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ChatSummary } from "../domain/chat.js";
import { AppError } from "../domain/errors.js";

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

export class ChatRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(path);
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
  }

  public create(summary: ChatSummary): void {
    this.#database.prepare(
      "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run(summary.id, summary.title, summary.createdAt, summary.updatedAt);
  }

  public list(): ChatSummary[] {
    const rows = this.#database.prepare(
      "SELECT id, title, created_at, updated_at FROM chats ORDER BY updated_at DESC LIMIT 200",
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

  public close(): void {
    this.#database.close();
  }
}
