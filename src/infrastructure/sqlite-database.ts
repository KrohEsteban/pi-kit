import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface Migration {
  version: number;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        ref TEXT NULL,
        read_at TEXT NULL
      );
      CREATE INDEX IF NOT EXISTS notifications_read_created_idx
        ON notifications (read_at, created_at DESC);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'interval', 'once')),
        schedule_value TEXT NOT NULL,
        message TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT NULL,
        next_run_at TEXT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (enabled, next_run_at);
      CREATE TABLE IF NOT EXISTS job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up')),
        scheduled_for TEXT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
        missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0),
        summary TEXT NOT NULL DEFAULT '',
        error TEXT NULL
      );
      CREATE INDEX IF NOT EXISTS job_runs_job_started_idx
        ON job_runs (job_id, started_at DESC);
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS web_sessions (
        id_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS web_sessions_expires_idx
        ON web_sessions (expires_at);
      CREATE TABLE IF NOT EXISTS login_attempts (
        key_hash TEXT NOT NULL,
        attempted_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_attempts_key_time_idx
        ON login_attempts (key_hash, attempted_at);
    `,
  },
];

function currentVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function migrate(database: DatabaseSync): void {
  let version = currentVersion(database);
  if (version > MIGRATIONS.length) {
    throw new Error(`Unsupported database schema version ${version}`);
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue;
    database.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while this connection waited for the lock.
      version = currentVersion(database);
      if (version > MIGRATIONS.length) {
        throw new Error(`Unsupported database schema version ${version}`);
      }
      if (migration.version > version) {
        database.exec(migration.sql);
        database.exec(`PRAGMA user_version = ${migration.version}`);
        version = migration.version;
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}

export function openSqliteDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    migrate(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Writes a consistent standalone SQLite snapshot to a new destination path using
 * VACUUM INTO. The source is opened read-only so closing this connection does not
 * checkpoint or delete an existing -wal/-shm pair when it is the last connection
 * (for example an offline CLI backup). SQLite can still create empty sidecars while
 * reading a database that has none; the main database file and existing WAL content
 * are not modified.
 */
export function snapshotSqliteDatabase(sourcePath: string, destinationPath: string): void {
  if (!existsSync(sourcePath)) {
    throw new Error(`SQLite database does not exist: ${sourcePath}`);
  }
  mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const escapedDestination = destinationPath.replaceAll("'", "''");
    database.exec(`VACUUM INTO '${escapedDestination}'`);
  } finally {
    database.close();
  }
  chmodSync(destinationPath, 0o600);
}
