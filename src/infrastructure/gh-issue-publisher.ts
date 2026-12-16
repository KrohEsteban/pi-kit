import type { CreatedIssue, CreatedPullRequest, GitHubClient, GitHubIssue, ProcessRunner } from "../application/ports.js";
import { AppError } from "../domain/errors.js";

export class GhIssuePublisher implements GitHubClient {
  public constructor(private readonly runner: ProcessRunner) {}

  public async createIssue(input: { repository: string; title: string; body: string }): Promise<CreatedIssue> {
    const output = await this.#gh(
      ["issue", "create", "--repo", input.repository, "--title", input.title, "--body-file", "-"],
      input.body,
    );
    return this.#parseNumberedUrl(output, "issues", "issue");
  }

  public async verifyRepositoryAccess(repository: string): Promise<void> {
    const auth = await this.runner.run("gh", ["auth", "status"], 30_000);
    if (auth.code !== 0) {
      const detail = auth.stderr.trim() || auth.stdout.trim() || "gh auth status failed";
      throw new AppError("gh_not_authenticated", `gh is not authenticated for repository ${repository}: ${detail}`, 409);
    }
    const access = await this.runner.run("gh", ["repo", "view", repository, "--json", "nameWithOwner"], 30_000);
    if (access.code !== 0) {
      const detail = access.stderr.trim() || access.stdout.trim() || "gh repo view failed";
      throw new AppError("gh_not_authenticated", `gh cannot access repository ${repository}: ${detail}`, 409);
    }
  }

  public async getIssue(repository: string, number: number): Promise<GitHubIssue> {
    const output = await this.#gh([
      "issue", "view", String(number), "--repo", repository, "--json", "title,body,state,url",
    ]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch {
      throw new AppError("github_failed", `Could not parse gh issue view output: ${output}`, 502);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new AppError("github_failed", "gh issue view returned an unexpected object", 502);
    }
    const issue = parsed as Record<string, unknown>;
    if (
      typeof issue.title !== "string" ||
      typeof issue.body !== "string" ||
      typeof issue.state !== "string" ||
      typeof issue.url !== "string"
    ) {
      throw new AppError("github_failed", "gh issue view is missing expected fields", 502);
    }
    return { number, title: issue.title, body: issue.body, state: issue.state, url: issue.url };
  }

  public async commentIssue(repository: string, number: number, body: string): Promise<void> {
    await this.#gh(["issue", "comment", String(number), "--repo", repository, "--body-file", "-"], body);
  }

  public async createPullRequest(input: {
    repository: string;
    base: string;
    head: string;
    title: string;
    body: string;
  }): Promise<CreatedPullRequest> {
    const output = await this.#gh(
      [
        "pr", "create", "--repo", input.repository, "--draft",
        "--base", input.base, "--head", input.head,
        "--title", input.title, "--body-file", "-",
      ],
      input.body,
    );
    return this.#parseNumberedUrl(output, "pull", "pull request");
  }

  public async commentPullRequest(repository: string, number: number, body: string): Promise<void> {
    await this.#gh(["pr", "comment", String(number), "--repo", repository, "--body-file", "-"], body);
  }

  public async markPullRequestReady(repository: string, number: number): Promise<void> {
    await this.#gh(["pr", "ready", String(number), "--repo", repository]);
  }

  async #gh(args: string[], stdin?: string): Promise<string> {
    const options = stdin === undefined ? {} : { stdin };
    const result = await this.runner.run("gh", args, 60_000, options);
    if (result.code !== 0) {
      throw new AppError(
        "github_failed",
        result.stderr.trim() || result.stdout.trim() || `gh ${args[0] ?? ""} failed`,
        502,
      );
    }
    return result.stdout.trim();
  }

  #parseNumberedUrl<T extends "issues" | "pull">(
    output: string,
    segment: T,
    label: string,
  ): T extends "issues" ? CreatedIssue : CreatedPullRequest {
    const url = output.split("\n").map((line) => line.trim()).find((line) => line.startsWith("https://")) ?? output;
    const match = new RegExp(`/${segment}/(\\d+)\\b`).exec(url);
    if (match?.[1] === undefined) {
      throw new AppError("github_failed", `Could not parse ${label} URL from gh output: ${output}`, 502);
    }
    return { number: Number.parseInt(match[1], 10), url } as T extends "issues" ? CreatedIssue : CreatedPullRequest;
  }
}
