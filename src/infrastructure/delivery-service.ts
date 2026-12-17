import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DirectoryLocks } from "../application/directory-locks.js";
import type { ProcessRunner } from "../application/ports.js";
import { AppError, errorMessage } from "../domain/errors.js";

export type DeliveryMode = "commit" | "push" | "pr";

export interface DeliveryRequest {
  directory: string;
  title: string;
  body: string;
  mode: DeliveryMode;
  branch: string | null;
}

export interface DeliveryResult {
  mode: DeliveryMode;
  directory: string;
  branch: string;
  baseBranch: string | null;
  commit: string;
  prUrl: string | null;
}

export function parseDeliveryRequest(input: unknown, home: string): DeliveryRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AppError("invalid_delivery", "Delivery request must be a JSON object", 400);
  }
  const record = input as Record<string, unknown>;
  if (typeof record.directory !== "string" || record.directory.trim() === "") {
    throw new AppError("invalid_directory", "directory must be a non-empty string", 400);
  }
  const directory = resolve(home, record.directory.trim());
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new AppError("invalid_directory", `Delivery target must be an existing directory: ${directory}`, 400);
  }
  if (typeof record.title !== "string" || record.title.trim() === "") {
    throw new AppError("invalid_delivery_title", "title must be a non-empty string", 400);
  }
  if (record.body !== undefined && typeof record.body !== "string") {
    throw new AppError("invalid_delivery_body", "body must be a string when present", 400);
  }
  if (record.mode !== undefined && !["commit", "push", "pr"].includes(record.mode as string)) {
    throw new AppError("invalid_delivery_mode", "mode must be commit, push, or pr", 400);
  }
  if (record.branch !== undefined && typeof record.branch !== "string") {
    throw new AppError("invalid_delivery_branch", "branch must be a string when present", 400);
  }
  const branch = typeof record.branch === "string" && record.branch.trim() !== "" ? record.branch.trim() : null;
  if (branch !== null && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes(".."))) {
    throw new AppError("invalid_delivery_branch", "branch must be a safe git branch name", 400);
  }
  return {
    directory,
    title: record.title.trim(),
    body: typeof record.body === "string" ? record.body.trim() : "",
    mode: (record.mode as DeliveryMode | undefined) ?? "pr",
    branch,
  };
}

export class DeliveryService {
  public constructor(
    private readonly runner: ProcessRunner,
    private readonly home: string,
    private readonly locks: DirectoryLocks = new DirectoryLocks(),
  ) {}

  public async deliver(input: unknown): Promise<DeliveryResult> {
    const request = parseDeliveryRequest(input, this.home);
    if (!this.locks.tryAcquire(request.directory)) {
      throw new AppError("directory_busy", `A delegated run or delivery is active for directory ${request.directory}`, 409);
    }
    try {
      return await this.#deliver(request);
    } finally {
      this.locks.release(request.directory);
    }
  }

  async #deliver(request: DeliveryRequest): Promise<DeliveryResult> {
    const inside = await this.#git(request.directory, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") throw new AppError("not_git_repo", "Delivery target must be a git repository", 409);
    const status = await this.#git(request.directory, ["status", "--porcelain"]);
    if (status.trim() === "") {
      throw new AppError("delivery_no_changes", "There are no working-tree changes to deliver", 409);
    }
    const currentBranch = await this.#git(request.directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (currentBranch === "HEAD" || currentBranch === "") {
      throw new AppError("detached_head", "Delivery target is on a detached HEAD", 409);
    }
    try {
      if (request.mode === "commit") {
        await this.#git(request.directory, ["add", "-A"]);
        await this.#git(request.directory, ["commit", "-m", request.title]);
        const commit = await this.#git(request.directory, ["rev-parse", "HEAD"]);
        return {
          mode: request.mode,
          directory: request.directory,
          branch: currentBranch,
          baseBranch: null,
          commit,
          prUrl: null,
        };
      }
      if (request.mode === "push") {
        await this.#git(request.directory, ["add", "-A"]);
        await this.#git(request.directory, ["commit", "-m", request.title]);
        await this.#git(request.directory, ["push", "-u", "origin", "HEAD"]);
        const commit = await this.#git(request.directory, ["rev-parse", "HEAD"]);
        return {
          mode: request.mode,
          directory: request.directory,
          branch: currentBranch,
          baseBranch: null,
          commit,
          prUrl: null,
        };
      }

      const baseBranch = currentBranch;
      const branch = request.branch ?? `feat/pi-kit-${randomBytes(3).toString("hex")}`;
      let switched = false;
      let primaryError: unknown;
      try {
        await this.#git(request.directory, ["switch", "-c", branch]);
        switched = true;
        await this.#git(request.directory, ["add", "-A"]);
        await this.#git(request.directory, ["commit", "-m", request.title]);
        await this.#git(request.directory, ["push", "-u", "origin", branch]);
        const pr = await this.runner.run("gh", [
          "pr", "create",
          "--base", baseBranch,
          "--head", branch,
          "--title", request.title,
          "--body", request.body.length > 0 ? request.body : request.title,
        ], 120_000, { cwd: request.directory });
        if (pr.code !== 0) {
          throw new AppError("gh_failed", `gh pr create: ${pr.stderr.trim() || pr.stdout.trim()}`, 500);
        }
        const prUrl = pr.stdout.split("\n").map((line) => line.trim()).find((line) => line.startsWith("http"));
        if (prUrl === undefined) {
          throw new AppError("pr_url_missing", `gh pr create did not return a pull request URL: ${pr.stdout.trim()}`, 500);
        }
        const commit = await this.#git(request.directory, ["rev-parse", "HEAD"]);
        return {
          mode: request.mode,
          directory: request.directory,
          branch,
          baseBranch,
          commit,
          prUrl,
        };
      } catch (error) {
        primaryError = error;
        throw error;
      } finally {
        if (switched) {
          try {
            await this.#git(request.directory, ["switch", baseBranch]);
          } catch (restoreError) {
            if (primaryError === undefined) {
              throw new AppError(
                "delivery_restore_failed",
                `Could not restore branch ${baseBranch}: ${errorMessage(restoreError)}`,
                500,
              );
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("delivery_failed", errorMessage(error), 500);
    }
  }

  async #git(directory: string, args: string[]): Promise<string> {
    const result = await this.runner.run("git", args, 120_000, { cwd: directory });
    if (result.code !== 0) {
      throw new AppError("git_failed", `git ${args.join(" ")}: ${result.stderr.trim() || result.stdout.trim()}`, 500);
    }
    return result.stdout.trim();
  }
}
