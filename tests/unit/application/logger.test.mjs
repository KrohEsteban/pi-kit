import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import { errorLogEntry, logError, logFailureWithStack } from "../../../dist/application/logger.js";

test("errorLogEntry keeps code/event and adds stack for unexpected errors but not AppError", () => {
  const unexpected = new Error("unexpected failure");
  const entry = errorLogEntry(unexpected, {
    event: "runtime_dispose_failed",
    request_id: "req-1",
  });
  assert.equal(entry.level, "error");
  assert.equal(entry.event, "runtime_dispose_failed");
  assert.equal(entry.request_id, "req-1");
  assert.equal(entry.message, "unexpected failure");
  assert.match(entry.stack, /Error: unexpected failure/);

  const expected = new AppError("invalid_request", "bad request", 400);
  const appEntry = errorLogEntry(expected, { code: expected.code, request_id: "req-2" });
  assert.equal(appEntry.level, "error");
  assert.equal(appEntry.code, "invalid_request");
  assert.equal(appEntry.request_id, "req-2");
  assert.equal(appEntry.message, "bad request");
  assert.equal("stack" in appEntry, false);

  const collected = [];
  logError((record) => collected.push(record), unexpected, {
    code: "notification_publish_failed",
    runId: "run-1",
    message: "bounded failure",
  });
  assert.deepEqual(collected, [{
    level: "error",
    code: "notification_publish_failed",
    runId: "run-1",
    message: "bounded failure",
    stack: entry.stack,
  }]);
});

test("logFailureWithStack adds a bounded stack even for AppError failures", () => {
  const collected = [];
  const expected = new AppError("invalid_request", "bad request", 400);
  logFailureWithStack((record) => collected.push(record), expected, {
    code: "history_append_failed",
  });
  assert.equal(collected.length, 1);
  assert.equal(collected[0].level, "error");
  assert.equal(collected[0].code, "history_append_failed");
  assert.equal(collected[0].message, "bad request");
  assert.match(collected[0].stack, /invalid_request|bad request/);
});

test("installProcessErrorHandlers logs stack and exits 1 for uncaught exceptions and rejections", () => {
  const moduleUrl = pathToFileURL(resolve("dist/application/logger.js")).href;
  const scenarios = [
    {
      event: "uncaught_exception",
      message: "uncaught boom",
      body: `setTimeout(() => { throw new Error("uncaught boom"); }, 0);`,
    },
    {
      event: "unhandled_rejection",
      message: "rejection boom",
      body: `Promise.reject(new Error("rejection boom"));`,
    },
  ];
  for (const scenario of scenarios) {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { installProcessErrorHandlers } from ${JSON.stringify(moduleUrl)};\n`
          + `installProcessErrorHandlers();\n${scenario.body}`,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(result.status, 1, `${scenario.event}: ${result.stderr}`);
    const entry = JSON.parse(result.stderr.trim());
    assert.equal(entry.level, "error");
    assert.equal(entry.event, scenario.event);
    assert.match(entry.message, new RegExp(scenario.message));
    assert.match(entry.stack, new RegExp(scenario.message));
  }
});
