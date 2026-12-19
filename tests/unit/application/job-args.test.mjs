import assert from "node:assert/strict";
import test from "node:test";
import { JOB_USAGE, parseJobArgs } from "../../../dist/presentation/job-args.js";

test("parses job add flags and verbs", () => {
  assert.deepEqual(
    parseJobArgs([
      "add",
      "--name", "Morning",
      "--kind", "cron",
      "--schedule", "0 7 * * *",
      "--message", "Summarize the day",
      "--chat", "chat-1",
    ]),
    {
      command: "add",
      options: {
        name: "Morning",
        kind: "cron",
        schedule: "0 7 * * *",
        message: "Summarize the day",
        chatId: "chat-1",
        enabled: true,
      },
    },
  );
  assert.equal(
    parseJobArgs(["add", "--name", "N", "--kind", "interval", "--schedule", "15m", "--message", "M", "--chat", "c", "--disabled"]).options.enabled,
    false,
  );
  assert.deepEqual(parseJobArgs(["list"]), { command: "list" });
  assert.deepEqual(parseJobArgs(["enable", "job-1"]), { command: "enable", jobId: "job-1" });
  assert.deepEqual(parseJobArgs(["disable", "job-1"]), { command: "disable", jobId: "job-1" });
  assert.deepEqual(parseJobArgs(["remove", "job-1"]), { command: "remove", jobId: "job-1" });
  assert.deepEqual(parseJobArgs(["history", "job-1"]), { command: "history", jobId: "job-1" });
  assert.deepEqual(parseJobArgs(["history", "job-1", "--limit", "5"]), {
    command: "history",
    jobId: "job-1",
    limit: 5,
  });
  assert.match(JOB_USAGE, /pi-kit job add/);
});

test("rejects invalid job CLI usage and typed kind/limit errors", () => {
  const cases = [
    [],
    ["unknown"],
    ["list", "extra"],
    ["add", "--name", "N"],
    ["add", "--name", "N", "--name", "M", "--kind", "cron", "--schedule", "0 7 * * *", "--message", "M", "--chat", "c"],
    ["add", "--name", "N", "--kind", "cron", "--schedule", "0 7 * * *", "--message", "M", "--chat", "c", "--bogus"],
    ["add", "--name", "N", "--kind", "cron", "--schedule", "0 7 * * *", "--message", "--chat", "c"],
    ["enable"],
    ["enable", "a", "b"],
    ["history", "job-1", "--limit", "abc"],
    ["history", "job-1", "--limit", "0"],
    ["history", "job-1", "--limit", "101"],
  ];
  for (const args of cases) {
    assert.throws(
      () => parseJobArgs(args),
      (error) => error.code === "invalid_job_usage",
      JSON.stringify(args),
    );
  }
  assert.throws(
    () => parseJobArgs(["add", "--name", "N", "--kind", "weekly", "--schedule", "0 7 * * *", "--message", "M", "--chat", "c"]),
    (error) => error.code === "invalid_job_kind",
  );
});
