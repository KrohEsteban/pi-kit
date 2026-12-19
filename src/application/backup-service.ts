import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { ProcessRunner } from "./ports.js";

const MAX_BACKUP_DESTINATION_CHARS = 4096;
const BACKUP_TIMEOUT_MS = 300_000;

export interface BackupCreateOptions {
  signal?: AbortSignal;
}

export class BackupService {
  public constructor(
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly now: () => Date = () => new Date(),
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
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const parent = dirname(this.paths.home);
    const name = basename(this.paths.home);
    const result = await this.runner.run(
      "tar",
      ["-czf", target, "-C", parent, name],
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
  }
}
