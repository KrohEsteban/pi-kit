import assert from "node:assert/strict";
import test from "node:test";
import { publishOrLog } from "../../../dist/application/notification-publish.js";
import { AppError } from "../../../dist/domain/errors.js";

test("returns the publish result when publishing succeeds", () => {
  const result = publishOrLog(() => ({ id: "n-1" }));
  assert.deepEqual(result, { ok: true, value: { id: "n-1" } });
});

test("logs notification_publish_failed with context and stack and never throws", () => {
  const logs = [];
  const result = publishOrLog(
    () => {
      throw new Error("notification store offline");
    },
    {
      logger: (entry) => logs.push(entry),
      context: { runId: "run-1" },
    },
  );
  assert.deepEqual(result, { ok: false });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "error");
  assert.equal(logs[0].code, "notification_publish_failed");
  assert.equal(logs[0].runId, "run-1");
  assert.equal(logs[0].message, "notification store offline");
  assert.match(logs[0].stack, /Error: notification store offline/);
});

test("supports the event marker, error-derived context, and AppError stacks", () => {
  const logs = [];
  const result = publishOrLog(
    () => {
      throw new AppError("invalid_notification", "bad draft", 400);
    },
    {
      logger: (entry) => logs.push(entry),
      failureField: "event",
      includeAppErrorStack: true,
      context: (error) => ({ message: `wrapped: ${String(error.message)}` }),
    },
  );
  assert.deepEqual(result, { ok: false });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "notification_publish_failed");
  assert.equal("code" in logs[0], false);
  assert.equal(logs[0].message, "wrapped: bad draft");
  assert.match(logs[0].stack, /invalid_notification|bad draft/);
});
