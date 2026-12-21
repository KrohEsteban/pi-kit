import type { ProcessRunner } from "../application/ports.js";
import { errorMessage } from "../domain/errors.js";
import { boundDiagnostic } from "../domain/update.js";

export const MAX_PACKAGE_LOCK_DETAIL_CHARS = 800;

export type PackageLockState = "clean" | "lock_only" | "mixed" | "skipped" | "error";

export interface PackageLockInspection {
  ok: boolean;
  state: PackageLockState;
  detail: string;
  root?: string;
  lockPath?: string;
  restoreCommand?: string;
}

interface PorcelainEntry {
  status: string;
  path: string;
}

function boundDetail(value: string): string {
  return boundDiagnostic(value, MAX_PACKAGE_LOCK_DETAIL_CHARS);
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function parsePorcelainStatus(output: string): PorcelainEntry[] {
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) continue;
    if (token.length < 4 || token[2] !== " ") {
      throw new Error("unexpected git status porcelain record");
    }
    const status = token.slice(0, 2);
    const path = token.slice(3);
    entries.push({ status, path });
    if (status.includes("R") || status.includes("C")) {
      index += 1;
      const originalPath = tokens[index];
      if (originalPath === undefined || originalPath.length === 0) {
        throw new Error("missing original path in git status porcelain record");
      }
    }
  }
  return entries;
}

function restoreCommandFor(root: string, lockPath: string): string {
  return `git -C ${posixSingleQuote(root)} restore --source=HEAD --staged --worktree -- ${posixSingleQuote(lockPath)}`;
}

function failed(error: unknown): PackageLockInspection {
  return {
    ok: false,
    state: "error",
    detail: boundDetail(`package-lock check failed: ${errorMessage(error)}`),
  };
}

/**
 * Read-only inspection of the package's tracked package-lock.json status. It never mutates
 * files: the only git commands are rev-parse and status, and any restore guidance is returned
 * as text for the operator to review and run deliberately.
 */
export async function inspectPackageLock(
  runner: ProcessRunner,
  packageRoot: string,
  timeoutMs: number,
  options: { signal?: AbortSignal } = {},
): Promise<PackageLockInspection> {
  const runGit = (args: string[]) => options.signal === undefined
    ? runner.run("git", args, timeoutMs)
    : runner.run("git", args, timeoutMs, { signal: options.signal });
  let rootResult;
  try {
    rootResult = await runGit(
      ["-C", packageRoot, "rev-parse", "--show-toplevel"],
    );
  } catch (error) {
    return failed(error);
  }
  if (rootResult.code !== 0) {
    return { ok: true, state: "skipped", detail: "skipped: not a git checkout" };
  }
  const root = rootResult.stdout.trim();
  if (root.length === 0) {
    return failed("git rev-parse --show-toplevel returned an empty path");
  }

  let prefixResult;
  try {
    prefixResult = await runGit(
      ["-C", packageRoot, "rev-parse", "--show-prefix"],
    );
  } catch (error) {
    return failed(error);
  }
  if (prefixResult.code !== 0) {
    const diagnostic = (prefixResult.stderr || prefixResult.stdout).trim()
      || `git rev-parse --show-prefix exited with code ${prefixResult.code}`;
    return failed(diagnostic);
  }
  const prefix = prefixResult.stdout.trim();
  const lockPath = `${prefix}package-lock.json`;

  let statusResult;
  try {
    statusResult = await runGit(
      ["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=no"],
    );
  } catch (error) {
    return failed(error);
  }
  if (statusResult.code !== 0) {
    const diagnostic = (statusResult.stderr || statusResult.stdout).trim()
      || `git status exited with code ${statusResult.code}`;
    return failed(diagnostic);
  }

  let entries: PorcelainEntry[];
  try {
    entries = parsePorcelainStatus(statusResult.stdout);
  } catch (error) {
    return failed(error);
  }

  const lockChanged = entries.some((entry) => entry.path === lockPath);
  const otherPaths = [...new Set(
    entries
      .filter((entry) => entry.path !== lockPath)
      .map((entry) => entry.path),
  )];
  if (!lockChanged) {
    return {
      ok: true,
      state: "clean",
      detail: "package-lock.json has no tracked changes",
      root,
      lockPath,
    };
  }

  const restoreCommand = restoreCommandFor(root, lockPath);
  if (otherPaths.length === 0) {
    const detail = `package-lock.json is modified (Pi npm peer/optional pruning). Restore only the lockfile, leaving package.json and other files untouched: ${restoreCommand}`;
    return {
      ok: false,
      state: "lock_only",
      detail: boundDetail(detail),
      root,
      lockPath,
      restoreCommand,
    };
  }

  const visible = otherPaths.slice(0, 3).join(", ");
  const extra = otherPaths.length > 3 ? `, +${otherPaths.length - 3} more` : "";
  const sample = boundDiagnostic(`${visible}${extra}`, 160);
  const detail = `package-lock.json modified alongside ${otherPaths.length} other tracked change${otherPaths.length === 1 ? "" : "s"} (${sample}); review and preserve intentional package.json/dependency changes; do not run a blanket checkout or reset. Only if the lock diff is solely Pi peer pruning, verify it and restore just the lock with: ${restoreCommand}`;
  return {
    ok: false,
    state: "mixed",
    detail: boundDetail(detail),
    root,
    lockPath,
    restoreCommand,
  };
}
