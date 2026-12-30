import { closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { errorCode, errorMessage } from "../domain/errors.js";

interface Migration {
  version: number;
  sql?: string;
  migrate?: (database: DatabaseSync) => void;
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
  {
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS update_operations (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'running', 'succeeded', 'failed', 'interrupted', 'cancelled')),
        tunnel INTEGER NOT NULL CHECK (tunnel IN (0, 1)),
        package_root TEXT NOT NULL,
        chat_id TEXT NULL,
        session_id TEXT NULL,
        current_step TEXT NULL,
        runner_pid INTEGER NULL,
        runner_starttime TEXT NULL,
        runner_boot_id TEXT NULL,
        error_code TEXT NULL,
        error_message TEXT NULL,
        notice_delivery TEXT NULL CHECK (notice_delivery IS NULL OR notice_delivery IN ('delivered', 'chat_missing')),
        active_key TEXT NULL UNIQUE,
        created_at TEXT NOT NULL,
        started_at TEXT NULL,
        finished_at TEXT NULL
      );
      CREATE INDEX IF NOT EXISTS update_operations_created_idx
        ON update_operations (created_at DESC);
      CREATE INDEX IF NOT EXISTS update_operations_delivery_idx
        ON update_operations (notice_delivery, status, finished_at);
      CREATE TABLE IF NOT EXISTS update_steps (
        operation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled')),
        started_at TEXT NULL,
        finished_at TEXT NULL,
        exit_code INTEGER NULL,
        summary TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (operation_id, name)
      );
      CREATE TABLE IF NOT EXISTS chat_notices (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        operation_id TEXT NULL,
        UNIQUE (operation_id, chat_id)
      );
      CREATE INDEX IF NOT EXISTS chat_notices_chat_created_idx
        ON chat_notices (chat_id, created_at);
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS dream_locks (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        run_id TEXT NOT NULL,
        owner_host TEXT NOT NULL,
        owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
        owner_starttime TEXT NULL,
        owner_boot_id TEXT NULL,
        child_pid INTEGER NULL CHECK (child_pid IS NULL OR child_pid > 0),
        child_starttime TEXT NULL,
        child_boot_id TEXT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 7,
    migrate(database) {
      const columns = database.prepare("PRAGMA table_info(notifications)").all() as Array<{ name?: string }>;
      if (!columns.some((column) => column.name === "dedupe_key")) {
        database.exec("ALTER TABLE notifications ADD COLUMN dedupe_key TEXT NULL");
      }
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_key_idx
          ON notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS notifications_created_id_idx
          ON notifications (created_at DESC, id DESC);
      `);
    },
  },
  {
    version: 8,
    migrate(database) {
      const table = database.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_operations'",
      ).get();
      if (table === undefined) return;
      const columns = database.prepare("PRAGMA table_info(update_operations)").all() as Array<{ name?: string }>;
      const names = new Set(columns.map((column) => column.name));
      if (!names.has("kind")) {
        database.exec("ALTER TABLE update_operations ADD COLUMN kind TEXT NOT NULL DEFAULT 'restart'");
      }
      if (!names.has("previous_revision")) {
        database.exec("ALTER TABLE update_operations ADD COLUMN previous_revision TEXT NULL");
      }
      if (!names.has("current_revision")) {
        database.exec("ALTER TABLE update_operations ADD COLUMN current_revision TEXT NULL");
      }
    },
  },
  {
    version: 9,
    sql: "DROP TABLE IF EXISTS tasks",
  },
];

function currentVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function migrate(database: DatabaseSync, maxVersion = MIGRATIONS.length): void {
  let version = currentVersion(database);
  if (version > MIGRATIONS.length) {
    throw new Error(`Unsupported database schema version ${version}`);
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= version || migration.version > maxVersion) continue;
    database.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while this connection waited for the lock.
      version = currentVersion(database);
      if (version > MIGRATIONS.length) {
        throw new Error(`Unsupported database schema version ${version}`);
      }
      if (migration.version > version) {
        if (migration.sql !== undefined) database.exec(migration.sql);
        migration.migrate?.(database);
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

export interface OpenSqliteDatabaseOptions {
  busyTimeoutMs?: number;
  maxSchemaVersion?: number;
}

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_SQLITE_READ_ONLY_BUSY_TIMEOUT_MS = 1_000;

/**
 * Creates a new regular file exclusively with mode 0600 enforced through the descriptor, or
 * returns false when the path already exists.
 */
function createPrivateFile(path: string): boolean {
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
  return true;
}

/**
 * Pre-creates a missing database file exclusively with mode 0600 so SQLite opens an
 * already-private main file and derives its WAL/SHM sidecar permissions from that mode. Existing
 * regular files are left untouched; symlinks and non-regular paths fail loudly instead of being
 * followed.
 */
function ensureNewDatabaseFile(path: string): void {
  if (createPrivateFile(path)) return;
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`SQLite database path is not a regular file: ${path}`);
  }
}

export function openSqliteDatabase(path: string, options: OpenSqliteDatabaseOptions = {}): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs <= 0) {
    throw new RangeError("busyTimeoutMs must be a positive integer");
  }
  const maxSchemaVersion = options.maxSchemaVersion ?? MIGRATIONS.length;
  if (
    !Number.isSafeInteger(maxSchemaVersion)
    || maxSchemaVersion < 0
    || maxSchemaVersion > MIGRATIONS.length
  ) {
    throw new RangeError(`maxSchemaVersion must be an integer between 0 and ${MIGRATIONS.length}`);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  ensureNewDatabaseFile(path);
  const database = new DatabaseSync(path);
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    migrate(database, maxSchemaVersion);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export interface OpenReadOnlySqliteDatabaseOptions {
  busyTimeoutMs?: number;
}

/**
 * Opens an existing database without migrating or writing. Non-WAL databases use an immutable URI
 * so SQLite does not create -wal/-shm sidecars for a read-only inspection.
 */
export function openReadOnlySqliteDatabase(
  path: string,
  options: OpenReadOnlySqliteDatabaseOptions = {},
): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_READ_ONLY_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs <= 0) {
    throw new RangeError("busyTimeoutMs must be a positive integer");
  }
  let database: DatabaseSync;
  if (existsSync(`${path}-wal`)) {
    database = new DatabaseSync(path, { readOnly: true });
  } else {
    const url = pathToFileURL(path);
    url.searchParams.set("immutable", "1");
    database = new DatabaseSync(url, { readOnly: true });
  }
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export interface SqliteIntegrityInspection {
  ok: boolean;
  detail: string;
}

export function inspectSqliteIntegrity(path: string): SqliteIntegrityInspection {
  let database: DatabaseSync | null = null;
  try {
    database = openReadOnlySqliteDatabase(path);
    const rows = database.prepare("PRAGMA quick_check").all() as Record<string, unknown>[];
    const messages = rows
      .map((row) => {
        const value = Object.values(row)[0];
        return typeof value === "string" ? value : String(value ?? "");
      })
      .filter((message) => message.length > 0);
    if (messages.length === 1 && messages[0] === "ok") {
      return { ok: true, detail: "quick_check ok" };
    }
    return { ok: false, detail: messages.join("; ") || "quick_check returned no result" };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  } finally {
    database?.close();
  }
}

/**
 * Writes a consistent standalone SQLite snapshot to a new destination path using
 * VACUUM INTO. The destination is pre-created exclusively with mode 0600 so it is private from
 * creation even if VACUUM fails with a partial file. The source is opened read-only so closing
 * this connection does not checkpoint or delete an existing -wal/-shm pair when it is the last
 * connection (for example an offline CLI backup). SQLite can still create empty sidecars while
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
    if (!createPrivateFile(destinationPath)) {
      throw new Error(`SQLite snapshot destination already exists: ${destinationPath}`);
    }
    const escapedDestination = destinationPath.replaceAll("'", "''");
    database.exec(`VACUUM INTO '${escapedDestination}'`);
  } finally {
    database.close();
  }
}
