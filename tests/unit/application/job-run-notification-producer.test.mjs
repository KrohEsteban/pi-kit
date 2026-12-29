import assert from "node:assert/strict";
import test from "node:test";
import { JobRunNotificationProducer } from "../../../dist/application/job-run-notification-producer.js";
import { classifyNotificationRef } from "../../../dist/domain/notification-ref.js";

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

const BASE_EVENT = {
  runId: "run-1",
  jobId: "job-1",
  jobName: "Morning report",
  chatId: "chat-1",
  status: "succeeded",
  summary: "All clear",
  error: null,
  missedCount: 0,
  missedCapped: false,
  trigger: "scheduled",
  startedAt: "2026-12-14T11:55:00.000Z",
  finishedAt: "2026-12-14T11:56:00.000Z",
};

test("maps succeeded jobs to info notifications with a safe chat ref", () => {
  const producer = new JobRunNotificationProducer();
  assert.equal(producer.source, "job");
  const publisher = fakePublisher();
  const record = producer.publish(BASE_EVENT, publisher);
  assert.equal(publisher.published.length, 1);
  assert.equal(record.level, "info");
  assert.equal(record.source, "job");
  assert.equal(record.title, "Job succeeded: Morning report");
  assert.equal(record.ref, "/?chat=chat-1");
  assert.equal(classifyNotificationRef(record.ref), "internal");
  assert.equal(publisher.published[0].dedupeKey, "job:run-1:outcome");
  assert.match(record.body, /Run: run-1/);
  assert.match(record.body, /Job: Morning report \(job-1\)/);
  assert.match(record.body, /Chat: chat-1/);
  assert.match(record.body, /Summary: All clear/);
  assert.match(record.body, /Started: 2026-12-14T11:55:00\.000Z/);
  assert.match(record.body, /Finished: 2026-12-14T11:56:00\.000Z/);
  assert.doesNotMatch(record.body, /Catch-up policy/);
});

test("maps failed and catch-up jobs with error details and encoding", () => {
  const producer = new JobRunNotificationProducer();
  const publisher = fakePublisher();
  const failed = producer.publish({
    ...BASE_EVENT,
    chatId: "chat/1",
    status: "failed",
    summary: "",
    error: "chat_busy: This chat already has an active run",
    trigger: "catch_up",
    missedCount: 4,
  }, publisher);
  assert.equal(failed.level, "error");
  assert.equal(failed.source, "job");
  assert.equal(failed.title, "Job failed: Morning report");
  assert.equal(failed.ref, "/?chat=chat%2F1");
  assert.equal(classifyNotificationRef(failed.ref), "internal");
  assert.equal(publisher.published[0].dedupeKey, "job:run-1:outcome");
  assert.match(failed.body, /Job: Morning report \(job-1\)/);
  assert.match(failed.body, /Chat: chat\/1/);
  assert.match(failed.body, /Catch-up policy: run_once; skipped 4 missed occurrence\(s\)/);
  assert.match(failed.body, /Error: chat_busy: This chat already has an active run/);

  const late = producer.publish({
    ...BASE_EVENT,
    trigger: "catch_up",
    missedCount: 0,
  }, publisher);
  assert.match(late.body, /Catch-up policy: run_once; ran late/);
});

test("preserves the capped missed-occurrence marker in catch-up policy lines", () => {
  const producer = new JobRunNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    ...BASE_EVENT,
    trigger: "catch_up",
    missedCount: 1000,
    missedCapped: true,
  }, publisher);
  assert.match(record.body, /Catch-up policy: run_once; skipped 1000\+ missed occurrence\(s\)/);
});

test("truncates long titles and bodies while keeping metadata and limits", () => {
  const producer = new JobRunNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    ...BASE_EVENT,
    jobName: "n".repeat(300),
    summary: "s".repeat(5000),
  }, publisher);
  assert.ok(record.title.length <= 200);
  assert.ok(record.body.length <= 4000);
  assert.match(record.title, /…$/);
  assert.match(record.body, /…$/);
  assert.match(record.body, /Run: run-1/);
});

test("ignores unknown statuses without publishing", () => {
  const producer = new JobRunNotificationProducer();
  const publisher = fakePublisher();
  assert.equal(producer.publish({ ...BASE_EVENT, status: "skipped" }, publisher), null);
  assert.deepEqual(publisher.published, []);
});
