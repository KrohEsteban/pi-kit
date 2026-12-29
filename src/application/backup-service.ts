import { randomUUID } from "node:crypto";
import fs, {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { defaultLogger, logError } from "./logger.js";
import type { NotificationPublisher } from "../domain/notification.js";
import { snapshotSqliteDatabase } from "../infrastructure/sqlite-database.js";
import { BackupNotificationProducer } from "./backup-notification-producer.js";
import type { ProcessRunner } from "./ports.js";

const MAX_BACKUP_DESTINATION_CHARS = 4096;
const BACKUP_TIMEOUT_MS = 300_000;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function fsyncFile(path: string): void {
  const descriptor = fs.openSync(path, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function fsyncDirectoryBestEffort(directory: string): void {
  try {
    const descriptor = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    // Directory fsync is best effort on filesystems that do not support it.
  }
}

export interface BackupCreateOptions {
  signal?: AbortSignal;
  runId?: string;
}

export type BackupStagingCleanup = (path: string) => void;

export class BackupService {
  readonly #producer = new BackupNotificationProducer();

  public constructor(
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly cleanupStaging: BackupStagingCleanup = (path) => {
      rmSync(path, { recursive: true, force: true });
    },
    private readonly notifications?: NotificationPublisher,
  ) {}

  public destinationPath(destination?: string): string {
    let trimmed: string | undefined;
    if (destination !== undefined) {
      if (typeof destination !== "string") {
        throw new AppError("invalid_backup_path", "Backup destination cannot be empty", 400);
      }
      trimmed = destination.trim();
      if (trimmed.length === 0) {
        throw new AppError("invalid_backup_path", "Backup destination cannot be empty", 400);
      }
      if (trimmed.length > MAX_BACKUP_DESTINATION_CHARS) {
        throw new AppError(
          "invalid_backup_path",
          `Backup destination exceeds ${MAX_BACKUP_DESTINATION_CHARS} characters`,
          400,
        );
      }
      if (trimmed.includes("\0")) {
        throw new AppError("invalid_backup_path", "Backup destination contains an invalid character", 400);
      }
    }
    const timestamp = this.now().toISOString().replace(/[:.]/g, "-");
    const target = resolve(
      trimmed ?? join(this.paths.userHome, "pi-kit-backups", `pi-kit-${timestamp}.tar.gz`),
    );
    if (target === this.paths.home || target.startsWith(`${this.paths.home}${sep}`)) {
      throw new AppError("invalid_backup_path", "Backup destination must be outside PI_KIT_HOME", 400);
    }
    return target;
  }

  #publish(event: Parameters<BackupNotificationProducer["publish"]>[0]): void {
    if (this.notifications === undefined) return;
    try {
      this.#producer.publish(event, this.notifications);
    } catch (error) {
      logError(defaultLogger, error, { code: "notification_publish_failed" });
    }
  }

  public async create(
    destination?: string,
    options: BackupCreateOptions = {},
  ): Promise<{ path: string; bytes: number }> {
    const target = this.destinationPath(destination);
    if (isAborted(options.signal)) {
      throw new Error("Command aborted");
    }
    const runId = options.runId ?? randomUUID();
    const home = this.paths.home;
    const temp = join(dirname(target), `.pi-kit-backup-${process.pid}-${randomUUID()}.tmp`);
    let tempCreated = false;
    let committed = false;
    let result: { path: string; bytes: number };
    try {
      try {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        const descriptor = openSync(temp, "wx", 0o600);
        tempCreated = true;
        try {
          fchmodSync(descriptor, 0o600);
        } finally {
          closeSync(descriptor);
        }
        const stagingRoot = mkdtempSync(join(tmpdir(), "pi-kit-backup-"));
        try {
          chmodSync(stagingRoot, 0o700);
          const resolvedStaging = resolve(stagingRoot);
          if (resolvedStaging === home || resolvedStaging.startsWith(`${home}${sep}`)) {
            throw new AppError("backup_failed", "Backup staging directory must be outside PI_KIT_HOME", 500);
          }
          const stagedName = basename(home);
          const stagedHome = join(stagingRoot, stagedName);
          const snapshotPath = join(stagingRoot, "pi-kit.sqlite");
          try {
            let snapshotTaken = false;
            if (existsSync(this.paths.databaseFile)) {
              snapshotSqliteDatabase(this.paths.databaseFile, snapshotPath);
              snapshotTaken = true;
            }
            const databaseRelative = relative(home, this.paths.databaseFile);
            const excluded = new Set([
              databaseRelative,
              `${databaseRelative}-wal`,
              `${databaseRelative}-shm`,
              `${databaseRelative}-journal`,
            ]);
            cpSync(home, stagedHome, {
              recursive: true,
              preserveTimestamps: true,
              verbatimSymlinks: true,
              filter: (source) => {
                if (isAborted(options.signal)) {
                  throw new Error("Command aborted");
                }
                const resolvedSource = resolve(source);
                if (resolvedSource === resolvedStaging || resolvedSource.startsWith(`${resolvedStaging}${sep}`)) {
                  return false;
                }
                const sourceRelative = relative(home, source);
                if (excluded.has(sourceRelative)) return false;
                if (sourceRelative !== "" && basename(source).endsWith(".tmp")) return false;
                return true;
              },
            });
            if (snapshotTaken) {
              const stagedDatabase = join(stagedHome, databaseRelative);
              const stagedDatabaseDirectory = dirname(stagedDatabase);
              mkdirSync(stagedDatabaseDirectory, { recursive: true, mode: 0o700 });
              chmodSync(stagedDatabaseDirectory, 0o700);
              renameSync(snapshotPath, stagedDatabase);
              chmodSync(stagedDatabase, 0o600);
            }
          } catch (error) {
            if (isAborted(options.signal) || errorMessage(error) === "Command aborted") throw error;
            throw new AppError("backup_failed", `Failed to stage backup: ${errorMessage(error)}`, 500);
          }
          const pull = await this.runner.run(
            "tar",
            ["-czf", temp, "-C", stagingRoot, stagedName],
            BACKUP_TIMEOUT_MS,
            options.signal === undefined ? {} : { signal: options.signal },
          );
          if (pull.code !== 0) {
            throw new AppError("backup_failed", pull.stderr.trim() || pull.stdout.trim() || "tar failed", 500);
          }
          let tempBytes = 0;
          if (existsSync(temp)) {
            try {
              tempBytes = statSync(temp).size;
            } catch (error) {
              throw new AppError(
                "backup_failed",
                `Failed to inspect backup archive: ${errorMessage(error)}`,
                500,
              );
            }
          }
          if (tempBytes <= 0) {
            throw new AppError(
              "backup_failed",
              `Backup file was not created or is empty: ${target}`,
              500,
            );
          }
          if (isAborted(options.signal)) {
            throw new Error("Command aborted");
          }
          try {
            chmodSync(temp, 0o600);
            const bytes = statSync(temp).size;
            fsyncFile(temp);
            fs.renameSync(temp, target);
            committed = true;
            fsyncDirectoryBestEffort(dirname(target));
            result = { path: target, bytes };
          } catch (error) {
            throw new AppError("backup_failed", `Failed to finalize backup: ${errorMessage(error)}`, 500);
          }
        } finally {
          try {
            this.cleanupStaging(stagingRoot);
          } catch (error) {
            logError(defaultLogger, error, { code: "backup_staging_cleanup_failed" });
          }
        }
      } catch (error) {
        this.#publish({
          runId,
          status: "failed",
          path: null,
          bytes: null,
          error: errorMessage(error),
        });
        throw error;
      }
      this.#publish({
        runId,
        status: "completed",
        path: result.path,
        bytes: result.bytes,
        error: null,
      });
      return result;
    } finally {
      if (tempCreated && !committed) {
        try {
          rmSync(temp, { force: true });
        } catch (error) {
          logError(defaultLogger, error, { code: "backup_temp_cleanup_failed" });
        }
      }
    }
  }
}
