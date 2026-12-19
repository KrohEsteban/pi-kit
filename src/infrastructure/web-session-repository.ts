import type { DatabaseSync } from "node:sqlite";
import { openSqliteDatabase } from "./sqlite-database.js";

export interface LoginAttemptRecord {
  attemptedAt: number;
}

export interface RevokeAllResult {
  sessionsRevoked: number;
  attemptsCleared: number;
}

export class WebSessionRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    this.#database = openSqliteDatabase(path);
  }

  public insertSession(idHash: string, createdAt: number, expiresAt: number): void {
    this.#database.prepare(
      "INSERT INTO web_sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)",
    ).run(idHash, createdAt, expiresAt);
  }

  public findSession(idHash: string): { createdAt: number; expiresAt: number } | null {
    const row = this.#database.prepare(
      "SELECT created_at, expires_at FROM web_sessions WHERE id_hash = ?",
    ).get(idHash) as { created_at?: number | bigint; expires_at?: number | bigint } | undefined;
    if (row === undefined) return null;
    return {
      createdAt: Number(row.created_at ?? 0),
      expiresAt: Number(row.expires_at ?? 0),
    };
  }

  public deleteSession(idHash: string): boolean {
    const result = this.#database.prepare(
      "DELETE FROM web_sessions WHERE id_hash = ?",
    ).run(idHash);
    return Number(result.changes) > 0;
  }

  public deleteExpiredSessions(now: number): number {
    const result = this.#database.prepare(
      "DELETE FROM web_sessions WHERE expires_at <= ?",
    ).run(now);
    return Number(result.changes);
  }

  public countLoginAttemptsSince(keyHash: string, since: number): number[] {
    const rows = this.#database.prepare(
      "SELECT attempted_at FROM login_attempts WHERE key_hash = ? AND attempted_at > ? ORDER BY attempted_at ASC",
    ).all(keyHash, since) as unknown as Array<{ attempted_at: number | bigint }>;
    return rows.map((row) => Number(row.attempted_at));
  }

  public recordLoginAttempt(keyHash: string, attemptedAt: number): void {
    this.#database.prepare(
      "INSERT INTO login_attempts (key_hash, attempted_at) VALUES (?, ?)",
    ).run(keyHash, attemptedAt);
  }

  public clearLoginAttempts(keyHash: string): number {
    const result = this.#database.prepare(
      "DELETE FROM login_attempts WHERE key_hash = ?",
    ).run(keyHash);
    return Number(result.changes);
  }

  public deleteAttemptsBefore(before: number): number {
    const result = this.#database.prepare(
      "DELETE FROM login_attempts WHERE attempted_at <= ?",
    ).run(before);
    return Number(result.changes);
  }

  public revokeAll(): RevokeAllResult {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const sessions = this.#database.prepare("SELECT COUNT(*) AS count FROM web_sessions").get() as
        | { count?: number | bigint }
        | undefined;
      const attempts = this.#database.prepare("SELECT COUNT(*) AS count FROM login_attempts").get() as
        | { count?: number | bigint }
        | undefined;
      this.#database.prepare("DELETE FROM web_sessions").run();
      this.#database.prepare("DELETE FROM login_attempts").run();
      this.#database.exec("COMMIT");
      return {
        sessionsRevoked: Number(sessions?.count ?? 0),
        attemptsCleared: Number(attempts?.count ?? 0),
      };
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public close(): void {
    this.#database.close();
  }
}
