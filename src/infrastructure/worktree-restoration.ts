import type { ProcessRunner } from "../application/ports.js";
import { AppError } from "../domain/errors.js";

const GIT_TIMEOUT_MS = 120_000;

function detail(result: { stdout: string; stderr: string; code: number }): string {
  return result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
}

/**
 * Returns the project checkout to its captured base branch and leaves it clean.
 * Only safe when the checkout is still on the task branch: everything uncommitted or untracked
 * (non-ignored) was created after preflight verified a clean worktree, so it is removed before
 * switching. Fails loudly with repository, branch and status when the checkout was changed
 * externally. Reusable by cancellation and startup recovery paths.
 */
export async function restoreBaseBranch(
  runner: ProcessRunner,
  cwd: string,
  baseBranch: string,
  branch: string,
): Promise<void> {
  const branchResult = await runner.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], GIT_TIMEOUT_MS, { cwd });
  if (branchResult.code !== 0) {
    throw new AppError(
      "restore_unsafe",
      `Cannot restore repository ${cwd}: could not read the current branch (${detail(branchResult)})`,
      409,
    );
  }
  const currentBranch = branchResult.stdout.trim();
  const statusResult = await runner.run("git", ["status", "--porcelain"], GIT_TIMEOUT_MS, { cwd });
  if (statusResult.code !== 0) {
    throw new AppError(
      "restore_unsafe",
      `Cannot restore repository ${cwd} on branch ${currentBranch || "detached HEAD"}: could not read the worktree status (${detail(statusResult)})`,
      409,
    );
  }
  const status = statusResult.stdout.trim();
  const location = `repository ${cwd} on branch ${currentBranch || "detached HEAD"}`;
  if (currentBranch !== branch) {
    throw new AppError(
      "restore_unsafe",
      `Cannot restore ${location}: expected the task branch ${branch}; status: ${status || "clean"}`,
      409,
    );
  }

  if (status !== "") {
    const reset = await runner.run("git", ["reset", "--hard", "HEAD"], GIT_TIMEOUT_MS, { cwd });
    if (reset.code !== 0) {
      throw new AppError(
        "restore_unsafe",
        `Cannot restore ${location}: git reset --hard failed (${detail(reset)}); status: ${status}`,
        409,
      );
    }
    const clean = await runner.run("git", ["clean", "-fd"], GIT_TIMEOUT_MS, { cwd });
    if (clean.code !== 0) {
      throw new AppError(
        "restore_unsafe",
        `Cannot restore ${location}: git clean -fd failed (${detail(clean)}); status: ${status}`,
        409,
      );
    }
  }

  const switched = await runner.run("git", ["switch", baseBranch], GIT_TIMEOUT_MS, { cwd });
  if (switched.code !== 0) {
    throw new AppError(
      "restore_unsafe",
      `Cannot restore ${location} to base branch ${baseBranch} (${detail(switched)}); status: ${status || "clean"}`,
      409,
    );
  }
  const after = await runner.run("git", ["status", "--porcelain"], GIT_TIMEOUT_MS, { cwd });
  if (after.code !== 0 || after.stdout.trim() !== "") {
    throw new AppError(
      "restore_unsafe",
      `Restored repository ${cwd} to branch ${baseBranch} but the worktree is not clean (${after.code === 0 ? after.stdout.trim() : detail(after)})`,
      409,
    );
  }
}
