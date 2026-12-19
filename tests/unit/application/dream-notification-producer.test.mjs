import assert from "node:assert/strict";
import test from "node:test";
import { DreamCompletionProducer, DreamFailureProducer } from "../../../dist/application/dream-notification-producer.js";

function fakePublisher() {
  const published = [];
  return {
    published,
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `id-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
}

test("maps Dream terminal failures to error notifications with run artifacts", () => {
  const producer = new DreamFailureProducer();
  assert.equal(producer.source, "dream");
  const cases = [
    ["dream_failed", "Dream run failed"],
    ["dream_timeout", "Dream run timed out"],
    ["dream_stalled", "Dream run stalled"],
  ];
  for (const [code, title] of cases) {
    const publisher = fakePublisher();
    const record = producer.publish({
      runId: "run-123",
      code,
      message: "process failed with exit code 1",
      startedAt: "2026-12-14T11:55:00.000Z",
    }, publisher);
    assert.equal(publisher.published.length, 1);
    assert.equal(record.level, "error");
    assert.equal(record.source, "dream");
    assert.equal(record.title, title);
    assert.match(record.body, /process failed with exit code 1/);
    assert.match(record.body, /agent-runs\/run-123/);
    assert.match(record.body, /2026-12-14T11:55:00\.000Z/);
    assert.equal(record.ref, null);
  }
});

test("truncates long failure messages while keeping body limits and run reference", () => {
  const producer = new DreamFailureProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    runId: "run-long",
    code: "dream_timeout",
    message: "x".repeat(5000),
    startedAt: "2026-12-14T11:55:00.000Z",
  }, publisher);
  assert.ok(record.body.length <= 4000);
  assert.match(record.body, /agent-runs\/run-long/);
  assert.match(record.body, /…/);
});

test("ignores unknown failure events without publishing", () => {
  const producer = new DreamFailureProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    runId: "run-1",
    code: "dream_cancelled",
    message: "cancelled",
    startedAt: "2026-12-14T11:55:00.000Z",
  }, publisher);
  assert.equal(record, null);
  assert.deepEqual(publisher.published, []);
});

test("maps Dream completion and no-op results to info notifications", () => {
  const producer = new DreamCompletionProducer();
  assert.equal(producer.source, "dream");
  const completedPublisher = fakePublisher();
  const completed = producer.publish({ ran: true, processed: 2, cursor: 2 }, completedPublisher);
  assert.equal(completed.level, "info");
  assert.equal(completed.source, "dream");
  assert.equal(completed.title, "Dream completed");
  assert.equal(completed.ref, "/operations");
  assert.match(completed.body, /Ran: true/);
  assert.match(completed.body, /Processed: 2/);
  assert.match(completed.body, /Cursor: 2/);

  const noopPublisher = fakePublisher();
  const noop = producer.publish({ ran: false, processed: 0, cursor: 2 }, noopPublisher);
  assert.equal(noop.level, "info");
  assert.equal(noop.source, "dream");
  assert.equal(noop.title, "Dream did not run");
  assert.equal(noop.ref, "/operations");
  assert.match(noop.body, /Ran: false/);
  assert.match(noop.body, /Processed: 0/);
  assert.match(noop.body, /Cursor: 2/);
});
