import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { DreamLockChildIdentity, DreamLockStore } from "../application/ports.js";
import {
  DREAM_LOCK_BUSY_TIMEOUT_MS,
  DREAM_LOCK_CORRUPT_REASON,
  DREAM_LOCK_ID,
  cloneDreamLockRecord,
  validateDreamLockRecord,
  type DreamLockClaimOutcome,
  type DreamLockClassification,
  type DreamLockClearResult,
  type DreamLockReadResult,
  type DreamLockRecord,
} from "../domain/dream-lock.js";
import { openSqliteDatabase } from "./sqlite-database.js";

const DREAM_LOCK_COLUMNS = [
  "run_id",
  "owner_host",
  "owner_pid",
  "owner_starttime",
  "owner_boot_id",
  "child_pid",
  "child_starttime",
  "child_boot_id",
  "acquired_at",
  "expires_at",
].join(", ");

interface DreamLockRow {
  run_id: unknown;
  owner_host: unknown;
  owner_pid: unknown;
  owner_starttime: unknown;
  owner_boot_id: unknown;
  child_pid: unknown;
  child_starttime: unknown;
  child_boot_id: unknown;
  acquired_at: unknown;
  expires_at: unknown;
}

function rowToRecord(row: DreamLockRow): DreamLockRecord | null {
  return validateDreamLockRecord({
    runId: row.run_id,
    ownerHost: row.owner_host,
    ownerPid: row.owner_pid,
    ownerStarttime: row.owner_starttime,
    ownerBootId: row.owner_boot_id,
    childPid: row.child_pid,
    childStarttime: row.child_starttime,
    childBootId: row.child_boot_id,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  });
}

export interface DreamLockRepositoryOptions {
  busyTimeoutMs?: number;
}

/**
 * Reads the shared Dream lease without migrating, creating, or modifying the database. Missing
 * databases or pre-Dream-lock schemas report an empty lease so read-only callers stay side-effect free.
 */
export function readDreamLockReadOnly(databaseFile: string): DreamLockReadResult {
  if (!existsSync(databaseFile)) return { status: "empty" };
  let database: DatabaseSync | null = null;
  try {
    if (existsSync(`${databaseFile}-wal`)) {
      database = new DatabaseSync(databaseFile, { readOnly: true });
    } else {
      const url = pathToFileURL(databaseFile);
      url.searchParams.set("immutable", "1");
      database = new DatabaseSync(url, { readOnly: true });
    }
    database.exec("PRAGMA busy_timeout = 1000");
    let row: DreamLockRow | undefined;
    try {
      row = database.prepare(
        `SELECT ${DREAM_LOCK_COLUMNS} FROM dream_locks WHERE id = ?`,
      ).get(DREAM_LOCK_ID) as unknown as DreamLockRow | undefined;
    } catch (error) {
      if (error instanceof Error && /no such table:\s*dream_locks/i.test(error.message)) {
        return { status: "empty" };
      }
      throw error;
    }
    if (row === undefined) return { status: "empty" };
    const record = rowToRecord(row);
    return record === null
      ? { status: "corrupt", reason: DREAM_LOCK_CORRUPT_REASON }
      : { status: "record", record };
  } finally {
    database?.close();
  }
}

export class DreamLockRepository implements DreamLockStore {
  readonly #database: DatabaseSync;
  #closed = false;

  public constructor(path: string, options: DreamLockRepositoryOptions = {}) {
    this.#database = openSqliteDatabase(path, {
      busyTimeoutMs: options.busyTimeoutMs ?? DREAM_LOCK_BUSY_TIMEOUT_MS,
    });
  }

  public read(): DreamLockReadResult {
    const row = this.#database.prepare(
      `SELECT ${DREAM_LOCK_COLUMNS} FROM dream_locks WHERE id = ?`,
    ).get(DREAM_LOCK_ID) as unknown as DreamLockRow | undefined;
    if (row === undefined) return { status: "empty" };
    const record = rowToRecord(row);
    return record === null
      ? { status: "corrupt", reason: DREAM_LOCK_CORRUPT_REASON }
      : { status: "record", record };
  }

  public tryClaim(
    record: DreamLockRecord,
    classifyExisting: (existing: DreamLockRecord) => DreamLockClassification,
  ): DreamLockClaimOutcome {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(
        `SELECT ${DREAM_LOCK_COLUMNS} FROM dream_locks WHERE id = ?`,
      ).get(DREAM_LOCK_ID) as unknown as DreamLockRow | undefined;
      if (row !== undefined) {
        const existing = rowToRecord(row);
        if (existing === null) {
          this.#database.exec("ROLLBACK");
          return {
            acquired: false,
            record: null,
            classification: {
              status: "active",
              live: false,
              reason: DREAM_LOCK_CORRUPT_REASON,
            },
          };
        }
        const classification = classifyExisting(existing);
        if (classification.status !== "stale") {
          this.#database.exec("ROLLBACK");
          return {
            acquired: false,
            record: cloneDreamLockRecord(existing),
            classification,
          };
        }
      }
      this.#database.prepare("DELETE FROM dream_locks WHERE id = ?").run(DREAM_LOCK_ID);
      this.#database.prepare(
        `INSERT INTO dream_locks (
          id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
          child_pid, child_starttime, child_boot_id, acquired_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        DREAM_LOCK_ID,
        record.runId,
        record.ownerHost,
        record.ownerPid,
        record.ownerStarttime,
        record.ownerBootId,
        record.childPid,
        record.childStarttime,
        record.childBootId,
        record.acquiredAt,
        record.expiresAt,
      );
      this.#database.exec("COMMIT");
      return {
        acquired: true,
        record: cloneDreamLockRecord(record),
        classification: null,
      };
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Ignore rollback failures; preserve the original database error.
      }
      throw error;
    }
  }

  public recordChild(runId: string, child: DreamLockChildIdentity): boolean {
    const result = this.#database.prepare(
      `UPDATE dream_locks
        SET child_pid = ?, child_starttime = ?, child_boot_id = ?
        WHERE id = ? AND run_id = ?`,
    ).run(
      child.pid,
      child.starttime,
      child.bootId,
      DREAM_LOCK_ID,
      runId,
    );
    return Number(result.changes) > 0;
  }

  public release(runId: string): boolean {
    const result = this.#database.prepare(
      "DELETE FROM dream_locks WHERE id = ? AND run_id = ?",
    ).run(DREAM_LOCK_ID, runId);
    return Number(result.changes) > 0;
  }

  public clear(runId: string): DreamLockClearResult {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(
        `SELECT ${DREAM_LOCK_COLUMNS} FROM dream_locks WHERE id = ?`,
      ).get(DREAM_LOCK_ID) as unknown as DreamLockRow | undefined;
      if (row === undefined) {
        this.#database.exec("ROLLBACK");
        return { status: "missing" };
      }
      const existing = rowToRecord(row);
      if (existing === null || existing.runId !== runId) {
        this.#database.exec("ROLLBACK");
        return { status: "changed" };
      }
      const result = this.#database.prepare(
        "DELETE FROM dream_locks WHERE id = ? AND run_id = ?",
      ).run(DREAM_LOCK_ID, runId);
      this.#database.exec("COMMIT");
      return Number(result.changes) > 0
        ? { status: "cleared", record: cloneDreamLockRecord(existing) }
        : { status: "missing" };
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Ignore rollback failures; preserve the original database error.
      }
      throw error;
    }
  }

  public clearCorrupt(): DreamLockClearResult {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(
        `SELECT ${DREAM_LOCK_COLUMNS} FROM dream_locks WHERE id = ?`,
      ).get(DREAM_LOCK_ID) as unknown as DreamLockRow | undefined;
      if (row === undefined) {
        this.#database.exec("ROLLBACK");
        return { status: "missing" };
      }
      if (rowToRecord(row) !== null) {
        this.#database.exec("ROLLBACK");
        return { status: "changed" };
      }
      const result = this.#database.prepare(
        "DELETE FROM dream_locks WHERE id = ?",
      ).run(DREAM_LOCK_ID);
      this.#database.exec("COMMIT");
      return Number(result.changes) > 0
        ? { status: "cleared", record: null }
        : { status: "missing" };
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Ignore rollback failures; preserve the original database error.
      }
      throw error;
    }
  }

  /** Closes the owned SQLite connection idempotently. */
  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }
}
