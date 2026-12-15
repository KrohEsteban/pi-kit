import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { ProcessRunner } from "./ports.js";

export class BackupService {
  public constructor(
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async create(destination?: string): Promise<{ path: string; bytes: number }> {
    const timestamp = this.now().toISOString().replace(/[:.]/g, "-");
    const target = resolve(destination ?? join(homedir(), "pi-kit-backups", `pi-kit-${timestamp}.tar.gz`));
    if (target === this.paths.home || target.startsWith(`${this.paths.home}${sep}`)) {
      throw new AppError("invalid_backup_path", "Backup destination must be outside PI_KIT_HOME", 400);
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const parent = dirname(this.paths.home);
    const name = basename(this.paths.home);
    const result = await this.runner.run("tar", ["-czf", target, "-C", parent, name], 300_000);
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
