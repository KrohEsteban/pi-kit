import assert from "node:assert/strict";
import test from "node:test";
import { BackupNotificationProducer } from "../../../dist/application/backup-notification-producer.js";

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

test("maps completed and failed backups to notifications with dedupe keys and the secrets warning", () => {
  const producer = new BackupNotificationProducer();
  assert.equal(producer.source, "backup");
  const completedPublisher = fakePublisher();
  const completed = producer.publish({
    runId: "run-1",
    status: "completed",
    path: "/safe/backup.tar.gz",
    bytes: 12_345,
    error: null,
  }, completedPublisher);
  assert.equal(completed.level, "info");
  assert.equal(completed.source, "backup");
  assert.equal(completed.title, "Backup completed");
  assert.equal(completed.ref, "/operations");
  assert.equal(completedPublisher.published[0].dedupeKey, "backup:run-1:outcome");
  assert.match(completed.body, /Path: \/safe\/backup\.tar\.gz/);
  assert.match(completed.body, /Bytes: 12345/);
  assert.match(completed.body, /credentials and runtime secrets/);

  const failedPublisher = fakePublisher();
  const failed = producer.publish({
    runId: "run-2",
    status: "failed",
    path: null,
    bytes: null,
    error: "disk full",
  }, failedPublisher);
  assert.equal(failed.level, "error");
  assert.equal(failed.source, "backup");
  assert.equal(failed.title, "Backup failed");
  assert.equal(failed.ref, "/operations");
  assert.equal(failedPublisher.published[0].dedupeKey, "backup:run-2:outcome");
  assert.match(failed.body, /Error: disk full/);
  assert.match(failed.body, /credentials and runtime secrets/);
});

test("truncates and sanitizes long backup errors while preserving the secrets warning", () => {
  const producer = new BackupNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    runId: "run-long",
    status: "failed",
    path: null,
    bytes: null,
    error: `TOKEN=super-secret ${"x".repeat(5_000)}`,
  }, publisher);
  assert.ok(record.title.length <= 200);
  assert.ok(record.body.length <= 4000);
  assert.match(record.body, /…/);
  assert.match(record.body, /credentials and runtime secrets/);
  assert.ok(!record.body.includes("super-secret"));
  assert.match(record.body, /TOKEN=\[redacted\]/);
});
