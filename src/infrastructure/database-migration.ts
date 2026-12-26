import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RuntimePaths } from "../domain/config.js";
import { ENGINE_SERVICE_UNIT } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { ProcessStatus } from "../application/ports.js";
import { SystemProcessLiveness, readEngineRecord } from "./process-liveness.js";
import { openSqliteDatabase } from "./sqlite-database.js";

export interface DatabaseMigrationOptions {
  engineRunning?: () => boolean;
}

export function legacyDatabasePath(paths: Pick<RuntimePaths, "home">): string {
  return join(paths.home, "tasks", "pi-kit.sqlite");
}

export function legacyTasksArchiveDirectory(paths: Pick<RuntimePaths, "archiveDirectory">): string {
  return join(paths.archiveDirectory, "legacy-tasks");
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertStateDirectory(stateDirectory: string): void {
  if (!pathExists(stateDirectory)) return;
  const stats = statSync(stateDirectory);
  if (!stats.isDirectory()) {
    throw new AppError(
      "database_migration_state_invalid",
      `Runtime state path ${stateDirectory} exists but is not a directory; move it aside before starting pi-kit`,
      500,
    );
  }
}

function assertRegularDatabase(path: string, label: string): void {
  if (!statSync(path).isFile()) {
    throw new AppError(
      "database_migration_path_invalid",
      `${label} database path ${path} exists but is not a regular file`,
      500,
    );
  }
}

function isSelfEngineStart(env: NodeJS.ProcessEnv, pid: number): boolean {
  return env.PI_KIT_ENGINE_PID?.trim() === String(pid);
}

function systemdEngineActiveSync(paths: RuntimePaths): boolean {
  if (!existsSync(paths.serviceFile)) return false;
  try {
    const result = spawnSync(
      "systemctl",
      ["--user", "is-active", ENGINE_SERVICE_UNIT],
      { encoding: "utf8", timeout: 5_000, env: process.env },
    );
    return result.status === 0 && result.stdout.trim() === "active";
  } catch {
    return false;
  }
}

function defaultEngineRunning(paths: RuntimePaths): boolean {
  const record = readEngineRecord(paths);
  if (record !== null) {
    let status: ProcessStatus;
    try {
      status = new SystemProcessLiveness().processStatus(
        record.pid,
        record.starttime,
        record.bootId,
      );
    } catch {
      return true;
    }
    if (status !== "dead") return true;
  }
  if (isSelfEngineStart(process.env, process.pid)) return false;
  return systemdEngineActiveSync(paths);
}

function ensureArchiveDirectory(paths: RuntimePaths): string {
  const archiveRoot = legacyTasksArchiveDirectory(paths);
  mkdirSync(paths.archiveDirectory, { recursive: true, mode: 0o700 });
  chmodSync(paths.archiveDirectory, 0o700);
  mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
  chmodSync(archiveRoot, 0o700);
  return archiveRoot;
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  const content = `${JSON.stringify(value, (_key, item: unknown) => (
    typeof item === "bigint" ? item.toString() : item
  ), 2)}\n`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function dumpLegacyTasksTable(legacyDb: string, paths: RuntimePaths): void {
  const legacy = new DatabaseSync(legacyDb);
  try {
    legacy.exec("PRAGMA busy_timeout = 5000");
    legacy.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const table = legacy.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'",
    ).get();
    if (table === undefined) return;
    const rows = legacy.prepare("SELECT * FROM tasks").all()
      .map((row) => ({ ...(row as Record<string, unknown>) }));
    const archiveRoot = ensureArchiveDirectory(paths);
    writeJsonAtomic(join(archiveRoot, "tasks-table.json"), rows);
  } finally {
    legacy.close();
  }
}

function archiveLegacyTaskDirectories(tasksDirectory: string, paths: RuntimePaths): void {
  const entries = readdirSync(tasksDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const source = join(tasksDirectory, entry.name);
    if (!existsSync(join(source, "issue.json")) || existsSync(join(source, "task.json"))) continue;
    const archiveRoot = ensureArchiveDirectory(paths);
    const target = join(archiveRoot, entry.name);
    if (pathExists(target)) {
      throw new AppError(
        "database_migration_archive_conflict",
        `Cannot archive legacy task directory ${source}: ${target} already exists`,
        409,
      );
    }
    renameSync(source, target);
  }
}

function cleanSidecarsBeforeRename(legacyDb: string): void {
  const wal = `${legacyDb}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0) {
    throw new AppError(
      "database_migration_wal_not_empty",
      `Legacy database WAL ${wal} is still non-empty after checkpoint; stop all database users and retry`,
      409,
    );
  }
  const journal = `${legacyDb}-journal`;
  if (existsSync(journal) && statSync(journal).size > 0) {
    throw new AppError(
      "database_migration_journal_not_empty",
      `Legacy database journal ${journal} is not empty; stop all database users and retry`,
      409,
    );
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    rmSync(`${legacyDb}${suffix}`, { force: true });
  }
}

/**
 * Moves a legacy `tasks/pi-kit.sqlite` runtime database to `state/pi-kit.sqlite` before any
 * repository connects to it. The operation is idempotent, refuses ambiguous states loudly, and
 * archives legacy task directories and the retired `tasks` table instead of deleting them.
 */
export function migrateDatabaseLocation(
  paths: RuntimePaths,
  options: DatabaseMigrationOptions = {},
): void {
  const stateDirectory = paths.stateDirectory;
  const stateDb = paths.databaseFile;
  const legacyDb = legacyDatabasePath(paths);
  assertStateDirectory(stateDirectory);
  const stateExists = pathExists(stateDb);
  const legacyExists = pathExists(legacyDb);
  if (stateExists && legacyExists) {
    throw new AppError(
      "database_migration_conflict",
      `Both legacy ${legacyDb} and new ${stateDb} databases exist; remove or archive one before starting pi-kit`,
      409,
    );
  }
  if (stateExists) {
    assertRegularDatabase(stateDb, "State");
    return;
  }
  if (!legacyExists) return;
  assertRegularDatabase(legacyDb, "Legacy");
  if ((options.engineRunning ?? (() => defaultEngineRunning(paths)))()) {
    throw new AppError(
      "database_migration_requires_engine_stopped",
      `Database migration from ${legacyDb} to ${stateDb} requires the pi-kit engine to be stopped. Stop pi-kit-engine.service and restart it (or restart the host) to migrate.`,
      409,
    );
  }

  const tasksDirectory = dirname(legacyDb);
  archiveLegacyTaskDirectories(tasksDirectory, paths);
  dumpLegacyTasksTable(legacyDb, paths);
  cleanSidecarsBeforeRename(legacyDb);

  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  chmodSync(stateDirectory, 0o700);
  chmodSync(legacyDb, 0o600);
  if (pathExists(stateDb)) {
    throw new AppError(
      "database_migration_conflict",
      `Both legacy ${legacyDb} and new ${stateDb} databases exist; remove or archive one before starting pi-kit`,
      409,
    );
  }
  renameSync(legacyDb, stateDb);
  chmodSync(stateDb, 0o600);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    rmSync(`${legacyDb}${suffix}`, { force: true });
  }
  // Apply pending schema migrations (including v9 dropping the archived legacy `tasks` table).
  const database = openSqliteDatabase(stateDb);
  database.close();
}
