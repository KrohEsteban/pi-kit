import type { CreatedIssue, IssuePublisher, ProcessRunner } from "../application/ports.js";
import { AppError } from "../domain/errors.js";

export class GhIssuePublisher implements IssuePublisher {
  public constructor(private readonly runner: ProcessRunner) {}

  public async createIssue(input: { repository: string; title: string; body: string }): Promise<CreatedIssue> {
    const result = await this.runner.run(
      "gh",
      ["issue", "create", "--repo", input.repository, "--title", input.title, "--body-file", "-"],
      60_000,
      { stdin: input.body },
    );
    if (result.code !== 0) {
      throw new AppError(
        "issue_publish_failed",
        result.stderr.trim() || result.stdout.trim() || "gh issue create failed",
        502,
      );
    }
    const output = result.stdout.trim();
    const url = output.split("\n").map((line) => line.trim()).find((line) => line.startsWith("https://")) ?? output;
    const match = /\/issues\/(\d+)\b/.exec(url);
    if (match?.[1] === undefined) {
      throw new AppError("issue_publish_failed", `Could not parse issue URL from gh output: ${output}`, 502);
    }
    return { number: Number.parseInt(match[1], 10), url };
  }
}
