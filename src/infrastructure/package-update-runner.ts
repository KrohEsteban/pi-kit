import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { CommandResult, ProcessRunner } from "../application/ports.js";
import {
  sanitizeHostEnvironment,
  systemdUserBusEnv,
} from "../application/host-environment.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  PI_KIT_PACKAGE_SOURCE,
  UPDATE_LOCK_TIMEOUT_MS,
  UPDATE_PACKAGE_UPDATE_TIMEOUT_MS,
  UPDATE_PREFLIGHT_TIMEOUT_MS,
  UPDATE_REVISION_TIMEOUT_MS,
  UPDATE_RUNNER_MARKER,
  boundDiagnostic,
} from "../domain/update.js";
import { inspectPackageLock } from "./package-lock.js";

export interface PackageUpdateRunnerOptions {
  execve?: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never;
  env?: NodeJS.ProcessEnv;
}

export function sanitizedUpdateEnv(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const pathValue = env.PATH?.trim();
  return sanitizeHostEnvironment({}, {
    PATH: pathValue !== undefined && pathValue.length > 0
      ? pathValue
      : "/usr/local/bin:/usr/bin:/bin",
    HOME: paths.userHome,
    PI_KIT_HOME: paths.home,
    PI_CODING_AGENT_DIR: paths.agentDirectory,
    ...systemdUserBusEnv(env),
  });
}

export function readPackageVersion(packageRoot: string): string {
  try {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
      version?: unknown;
    };
    if (typeof manifest.version === "string" && manifest.version.trim().length > 0) {
      return manifest.version.trim();
    }
  } catch {
    // Fall through to an explicit unknown marker rather than failing activation diagnostics.
  }
  return "unknown";
}

export function describeActivatedCli(packageRoot: string, revision: string | null): string {
  return `${UPDATE_RUNNER_MARKER} version=${readPackageVersion(packageRoot)} root=${packageRoot} revision=${revision ?? "-"}`;
}

function updateFailure(detail: string): AppError {
  return new AppError(
    "package_update_failed",
    boundDiagnostic(`pi update ${PI_KIT_PACKAGE_SOURCE} failed: ${detail}`, MAX_UPDATE_ERROR_CHARS),
    500,
  );
}

function preflightFailure(detail: string): AppError {
  return new AppError(
    "package_update_preflight_failed",
    boundDiagnostic(`package checkout preflight failed: ${detail}`, MAX_UPDATE_ERROR_CHARS),
    500,
  );
}

function notGitRepository(result: CommandResult): boolean {
  const diagnostic = `${result.stderr}\n${result.stdout}`;
  return /not a git repository/i.test(diagnostic);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function dirtiedPaths(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const pathPart = line.length > 3 ? line.slice(3) : line.trim();
    const arrow = pathPart.indexOf(" -> ");
    paths.push(arrow >= 0 ? pathPart.slice(arrow + 4) : pathPart);
  }
  return paths;
}

function restoreFailure(detail: string): AppError {
  return new AppError(
    "package_lock_restore_failed",
    boundDiagnostic(`package-lock restore failed: ${detail}`, MAX_UPDATE_ERROR_CHARS),
    500,
  );
}

export class PackageUpdateRunner {
  readonly #packageRoot: string;
  readonly #paths: RuntimePaths;
  readonly #runner: ProcessRunner;
  readonly #execve: ((file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never) | undefined;
  readonly #env: NodeJS.ProcessEnv;

  public constructor(
    packageRoot: string,
    paths: RuntimePaths,
    runner: ProcessRunner,
    options: PackageUpdateRunnerOptions = {},
  ) {
    this.#packageRoot = packageRoot;
    this.#paths = paths;
    this.#runner = runner;
    this.#execve = options.execve ?? process.execve;
    this.#env = options.env ?? process.env;
  }

  public sanitizedEnv(): Record<string, string> {
    return sanitizedUpdateEnv(this.#paths, this.#env);
  }

  public async readRevision(signal?: AbortSignal): Promise<string | null> {
    try {
      const result = await this.#runner.run(
        "git",
        ["-C", this.#packageRoot, "rev-parse", "HEAD"],
        UPDATE_REVISION_TIMEOUT_MS,
        {
          cwd: this.#paths.home,
          env: this.sanitizedEnv(),
          inheritEnv: false,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (result.code !== 0) return null;
      const revision = result.stdout.trim();
      return revision.length > 0 ? boundDiagnostic(revision, 120) : null;
    } catch {
      return null;
    }
  }

  public async preflightPackageUpdate(
    signal: AbortSignal = new AbortController().signal,
  ): Promise<void> {
    let rootResult: CommandResult;
    try {
      rootResult = await this.#runner.run(
        "git",
        ["-C", this.#packageRoot, "rev-parse", "--show-toplevel"],
        UPDATE_PREFLIGHT_TIMEOUT_MS,
        {
          cwd: this.#paths.home,
          env: this.sanitizedEnv(),
          inheritEnv: false,
          signal,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw preflightFailure(errorMessage(error));
    }
    if (rootResult.code !== 0) {
      if (notGitRepository(rootResult)) return;
      const detail = rootResult.stderr.trim()
        || rootResult.stdout.trim()
        || `git rev-parse --show-toplevel exited with ${rootResult.code}`;
      throw preflightFailure(detail);
    }
    const repoRoot = rootResult.stdout.trim();
    if (repoRoot.length === 0) {
      throw preflightFailure("git rev-parse --show-toplevel returned an empty path");
    }
    if (canonicalPath(repoRoot) !== canonicalPath(this.#packageRoot)) return;

    let result: CommandResult;
    try {
      result = await this.#runner.run(
        "git",
        ["-C", this.#packageRoot, "status", "--porcelain", "--untracked-files=normal"],
        UPDATE_PREFLIGHT_TIMEOUT_MS,
        {
          cwd: this.#paths.home,
          env: this.sanitizedEnv(),
          inheritEnv: false,
          signal,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw preflightFailure(errorMessage(error));
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim()
        || result.stdout.trim()
        || `git status exited with ${result.code}`;
      throw preflightFailure(detail);
    }
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length === 0) return;
    const paths = [...new Set(dirtiedPaths(result.stdout))];
    const visible = paths.slice(0, 5).join(", ");
    const extra = paths.length > 5 ? `, +${paths.length - 5} more` : "";
    const sample = boundDiagnostic(`${visible}${extra}`, 160);
    throw new AppError(
      "package_update_checkout_dirty",
      boundDiagnostic(
        `managed package checkout has local changes (${lines.length} ${lines.length === 1 ? "entry" : "entries"}: ${sample}); refusing to run pi update because it runs git reset --hard and git clean -fdx in that checkout. Commit, stash, or move the changes, and do not develop in the managed checkout.`,
        MAX_UPDATE_ERROR_CHARS,
      ),
      500,
    );
  }

  public async runPackageUpdate(signal: AbortSignal = new AbortController().signal): Promise<void> {
    await this.preflightPackageUpdate(signal);
    let result: CommandResult;
    try {
      result = await this.#runner.run(
        "pi",
        ["update", PI_KIT_PACKAGE_SOURCE],
        UPDATE_PACKAGE_UPDATE_TIMEOUT_MS,
        {
          cwd: this.#paths.home,
          env: this.sanitizedEnv(),
          inheritEnv: false,
          signal,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw updateFailure(errorMessage(error));
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim()
        || result.stdout.trim()
        || `pi update exited with ${result.code}`;
      throw updateFailure(detail);
    }
  }

  public async reconcileLockfile(signal: AbortSignal = new AbortController().signal): Promise<string> {
    const inspection = await inspectPackageLock(
      this.#runner,
      this.#packageRoot,
      UPDATE_LOCK_TIMEOUT_MS,
      { signal },
    );
    if (inspection.state === "clean") {
      return "package-lock.json clean";
    }
    if (inspection.state === "skipped") {
      return "package-lock check skipped: not a git checkout";
    }
    if (inspection.state === "error") {
      throw new AppError("package_lock_check_failed", inspection.detail, 500);
    }
    if (inspection.state === "mixed") {
      throw new AppError("package_lock_dirty", inspection.detail, 500);
    }
    if (inspection.state !== "lock_only" || inspection.root === undefined || inspection.lockPath === undefined) {
      throw new AppError(
        "package_lock_check_failed",
        "package-lock inspection did not return an exact restore path",
        500,
      );
    }
    let result: CommandResult;
    try {
      result = await this.#runner.run(
        "git",
        [
          "-C",
          inspection.root,
          "restore",
          "--source=HEAD",
          "--staged",
          "--worktree",
          "--",
          inspection.lockPath,
        ],
        UPDATE_LOCK_TIMEOUT_MS,
        {
          cwd: this.#paths.home,
          env: this.sanitizedEnv(),
          inheritEnv: false,
          signal,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw restoreFailure(errorMessage(error));
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim()
        || result.stdout.trim()
        || `git restore exited with ${result.code}`;
      throw restoreFailure(detail);
    }
    return "restored package-lock.json only";
  }

  public validateEntrypoint(): void {
    const entrypoint = resolve(this.#packageRoot, "bin", "pi-kit.mjs");
    if (!existsSync(entrypoint)) {
      throw new AppError(
        "update_activate_failed",
        `Updated CLI entrypoint is missing: ${entrypoint}`,
        500,
      );
    }
  }

  public activateCli(operationId: string): never {
    const entrypoint = resolve(this.#packageRoot, "bin", "pi-kit.mjs");
    if (!existsSync(entrypoint)) {
      throw new AppError(
        "update_activate_failed",
        `Updated CLI entrypoint is missing: ${entrypoint}`,
        500,
      );
    }
    if (typeof this.#execve !== "function") {
      throw new AppError(
        "update_activate_failed",
        "process.execve is unavailable; restart from an external terminal",
        500,
      );
    }
    try {
      this.#execve(
        process.execPath,
        [
          process.execPath,
          entrypoint,
          "internal",
          "update-activate",
          operationId,
        ],
        this.sanitizedEnv(),
      );
    } catch (error) {
      throw new AppError(
        "update_activate_failed",
        boundDiagnostic(
          `Failed to activate updated CLI: ${errorMessage(error)}`,
          MAX_UPDATE_ERROR_CHARS,
        ),
        500,
      );
    }
    throw new AppError(
      "update_activate_failed",
      "Updated CLI activation returned without replacing the process",
      500,
    );
  }
}
