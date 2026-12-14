import assert from "node:assert/strict";
import test from "node:test";
import { GhIssuePublisher } from "../../../dist/infrastructure/gh-issue-publisher.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "https://github.com/owner/demo/issues/42\n", stderr: "" };

  async run(command, args, timeoutMs, options) {
    this.calls.push({ command, args, timeoutMs, options });
    return this.result;
  }
}

test("creates an issue through gh and parses its number and url", async () => {
  const runner = new FakeRunner();
  const publisher = new GhIssuePublisher(runner);
  const issue = await publisher.createIssue({ repository: "owner/demo", title: "Task", body: "Brief body" });
  assert.deepEqual(issue, { number: 42, url: "https://github.com/owner/demo/issues/42" });
  const call = runner.calls[0];
  assert.equal(call.command, "gh");
  assert.deepEqual(call.args, ["issue", "create", "--repo", "owner/demo", "--title", "Task", "--body-file", "-"]);
  assert.equal(call.options.stdin, "Brief body");
});

test("fails loudly when gh fails or returns no issue url", async () => {
  const runner = new FakeRunner();
  const publisher = new GhIssuePublisher(runner);
  runner.result = { code: 1, stdout: "", stderr: "auth required\n" };
  await assert.rejects(() => publisher.createIssue({ repository: "o/r", title: "T", body: "B" }), /auth required/);
  runner.result = { code: 0, stdout: "unexpected output\n", stderr: "" };
  await assert.rejects(() => publisher.createIssue({ repository: "o/r", title: "T", body: "B" }), /Could not parse issue URL/);
});
