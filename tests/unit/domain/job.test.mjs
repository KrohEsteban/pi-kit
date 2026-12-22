import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  MAX_JOB_MESSAGE_CHARS,
  MAX_JOB_NAME_CHARS,
  catchUpPolicyLine,
  countMissedOccurrences,
  nextOccurrence,
  parseJobSchedule,
  parseStoredJobSchedule,
  serializeJobSchedule,
  truncateText,
  validateJobMessage,
  validateJobName,
} from "../../../dist/domain/job.js";
import { MAX_PROMPT_CHARS } from "../../../dist/domain/prompt.js";

function local(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

test("parses and canonicalizes interval durations within bounds", () => {
  assert.deepEqual(parseJobSchedule("interval", "90s"), { kind: "interval", intervalSeconds: 90 });
  assert.equal(serializeJobSchedule(parseJobSchedule("interval", "15m")), "900");
  assert.equal(serializeJobSchedule(parseJobSchedule("interval", "2h")), "7200");
  assert.equal(serializeJobSchedule(parseJobSchedule("interval", "365d")), "31536000");
  for (const invalid of ["0s", "59s", "366d", "1w", "1.5m", "abc", ""]) {
    assert.throws(
      () => parseJobSchedule("interval", invalid),
      (error) => error.code === "invalid_job_schedule",
      invalid,
    );
  }
  assert.throws(
    () => parseJobSchedule("interval", "900"),
    (error) => error.code === "invalid_job_schedule"
      && /must look like 60s, 15m, 2h, or 365d/.test(error.message),
  );
});

test("parses stored canonical interval seconds separately from user input", () => {
  assert.deepEqual(parseStoredJobSchedule("interval", "900"), { kind: "interval", intervalSeconds: 900 });
  assert.deepEqual(parseStoredJobSchedule("cron", "0 7 * * 1"), { kind: "cron", expression: "0 7 * * 1" });
  assert.equal(
    serializeJobSchedule(parseStoredJobSchedule("once", "2026-12-31T21:00:00.000Z")),
    "2026-12-31T21:00:00.000Z",
  );
  assert.throws(
    () => parseJobSchedule("interval", "900"),
    (error) => error.code === "invalid_job_schedule",
  );
  for (const invalid of ["15m", "59", "0", "366d", ""]) {
    assert.throws(
      () => parseStoredJobSchedule("interval", invalid),
      (error) => error.code === "invalid_job_schedule",
      invalid,
    );
  }
});

test("parses canonical cron schedules and rejects invalid kinds", () => {
  const schedule = parseJobSchedule("cron", "  0   7 * * 1 ");
  assert.deepEqual(schedule, { kind: "cron", expression: "0 7 * * 1" });
  assert.equal(serializeJobSchedule(schedule), "0 7 * * 1");
  assert.throws(
    () => parseJobSchedule("weekly", "* * * * *"),
    (error) => error.code === "invalid_job_kind",
  );
});

test("parses one-shot timestamps with explicit offsets into UTC", () => {
  const schedule = parseJobSchedule("once", "2026-12-31T23:00:00+02:00");
  assert.equal(schedule.kind, "once");
  assert.equal(schedule.runAt.toISOString(), "2026-12-31T21:00:00.000Z");
  assert.equal(serializeJobSchedule(schedule), "2026-12-31T21:00:00.000Z");
  assert.equal(
    serializeJobSchedule(parseJobSchedule("once", "2026-12-31T21:00:00.250Z")),
    "2026-12-31T21:00:00.250Z",
  );
  for (const invalid of [
    "2026-12-31T23:00:00",
    "2026-12-31",
    "2026-02-30T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:00:00+24:00",
    "not-a-date",
  ]) {
    assert.throws(
      () => parseJobSchedule("once", invalid),
      (error) => error.code === "invalid_job_schedule",
      invalid,
    );
  }
});

test("computes next occurrences for cron, interval, and one-shot schedules", () => {
  const base = local(2026, 1, 5, 12, 0);
  assert.equal(
    nextOccurrence({ kind: "interval", intervalSeconds: 90 }, base)?.getTime(),
    base.getTime() + 90_000,
  );
  const runAt = new Date("2026-12-31T21:00:00.000Z");
  assert.equal(
    nextOccurrence({ kind: "once", runAt }, new Date("2026-12-31T20:00:00.000Z"))?.getTime(),
    runAt.getTime(),
  );
  assert.equal(nextOccurrence({ kind: "once", runAt }, runAt), null);
  const cronNext = nextOccurrence({ kind: "cron", expression: "0 13 * * *" }, base);
  assert.equal(cronNext?.getTime(), local(2026, 1, 5, 13, 0).getTime());
});

test("counts missed occurrences for interval schedules with cap", () => {
  const schedule = { kind: "interval", intervalSeconds: 60 };
  const due = new Date("2026-01-05T12:00:00.000Z");
  assert.deepEqual(
    countMissedOccurrences(schedule, due, new Date("2026-01-05T12:00:30.000Z")),
    { count: 0, capped: false },
  );
  assert.deepEqual(
    countMissedOccurrences(schedule, due, new Date("2026-01-05T12:05:00.000Z")),
    { count: 5, capped: false },
  );
  assert.deepEqual(
    countMissedOccurrences(schedule, due, new Date("2026-01-05T12:05:00.000Z"), 2),
    { count: 2, capped: true },
  );
  assert.deepEqual(
    countMissedOccurrences({ kind: "once", runAt: due }, due, new Date("2026-01-05T13:00:00.000Z")),
    { count: 0, capped: false },
  );
});

test("validates names, messages, policy lines, and truncation", () => {
  assert.equal(validateJobName("  Morning  "), "Morning");
  assert.equal(validateJobMessage("  hello  "), "hello");
  assert.throws(() => validateJobName(" "), (error) => error.code === "invalid_job_name");
  assert.throws(() => validateJobName("x".repeat(MAX_JOB_NAME_CHARS + 1)), (error) => error.code === "invalid_job_name");
  assert.throws(() => validateJobMessage(""), (error) => error.code === "invalid_job_message");
  assert.throws(
    () => validateJobMessage("x".repeat(MAX_JOB_MESSAGE_CHARS + 1)),
    (error) => error.code === "invalid_job_message",
  );
  assert.equal(MAX_JOB_MESSAGE_CHARS, MAX_PROMPT_CHARS);
  const source = readFileSync(resolve("src/domain/job.ts"), "utf8");
  assert.match(source, /MAX_JOB_MESSAGE_CHARS = MAX_PROMPT_CHARS/);
  assert.doesNotMatch(source, /32_000|32000/);
  assert.equal(catchUpPolicyLine(3), "Catch-up policy: run_once; skipped 3 missed occurrence(s)");
  assert.equal(catchUpPolicyLine(1000, true), "Catch-up policy: run_once; skipped 1000+ missed occurrence(s)");
  assert.equal(catchUpPolicyLine(0), "Catch-up policy: run_once; ran late");
  assert.equal(truncateText("abcdef", 4), "abc…");
  assert.equal(truncateText("abc", 10), "abc");
  assert.equal(truncateText("abc", 0), "");
});
