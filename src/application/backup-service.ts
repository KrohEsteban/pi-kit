import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { snapshotSqliteDatabase } from "../infrastructure/sqlite-database.js";
import type { ProcessRunner } from "./ports.js";

const MAX_BACKUP_DESTINATION_CHARS = 4096;
const BACKUP_TIMEOUT_MS = 300_000;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface BackupCreateOptions {
  signal?: AbortSignal;
}

export type BackupStagingCleanup = (path: string) => void;

export class BackupService {
  public constructor(
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly cleanupStaging: BackupStagingCleanup = (path) => {
      rmSync(path, { recursive: true, force: true });
    },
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
    const target = resolve(trimmed ?? join(homedir(), "pi-kit-backups", `pi-kit-${timestamp}.tar.gz`));
    if (target === this.paths.home || target.startsWith(`${this.paths.home}${sep}`)) {
      throw new AppError("invalid_backup_path", "Backup destination must be outside PI_KIT_HOME", 400);
    }
    return target;
  }

  public async create(
    destination?: string,
    options: BackupCreateOptions = {},
  ): Promise<{ path: string; bytes: number }> {
    const target = this.destinationPath(destination);
    if (isAborted(options.signal)) {
      throw new Error("Command aborted");
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const home = this.paths.home;
    const stagingRoot = mkdtempSync(join(tmpdir(), "pi-kit-backup-"));
    chmodSync(stagingRoot, 0o700);
    try {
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
          const stagedTasks = join(stagedHome, "tasks");
          mkdirSync(stagedTasks, { recursive: true, mode: 0o700 });
          chmodSync(stagedTasks, 0o700);
          const stagedDatabase = join(stagedTasks, basename(this.paths.databaseFile));
          renameSync(snapshotPath, stagedDatabase);
          chmodSync(stagedDatabase, 0o600);
        }
      } catch (error) {
        if (isAborted(options.signal) || errorMessage(error) === "Command aborted") throw error;
        throw new AppError("backup_failed", `Failed to stage backup: ${errorMessage(error)}`, 500);
      }
      const result = await this.runner.run(
        "tar",
        ["-czf", target, "-C", stagingRoot, stagedName],
        BACKUP_TIMEOUT_MS,
        options.signal === undefined ? {} : { signal: options.signal },
      );
      if (result.code !== 0) {
        throw new AppError("backup_failed", result.stderr.trim() || result.stdout.trim() || "tar failed", 500);
      }
      if (!existsSync(target)) {
        throw new AppError("backup_failed", `Backup file was not created: ${target}`, 500);
      }
      chmodSync(target, 0o600);
      return { path: target, bytes: statSync(target).size };
    } finally {
      try {
        this.cleanupStaging(stagingRoot);
      } catch (error) {
        console.error(JSON.stringify({
          level: "error",
          code: "backup_staging_cleanup_failed",
          message: errorMessage(error),
        }));
      }
    }
  }
}
