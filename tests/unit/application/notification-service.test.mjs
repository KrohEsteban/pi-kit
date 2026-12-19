import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NotificationService } from "../../../dist/application/notification-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { classifyNotificationRef } from "../../../dist/domain/notification-ref.js";
import { NotificationRepository } from "../../../dist/infrastructure/notification-repository.js";

function fixture(t, now = () => new Date("2026-12-14T12:00:00.000Z")) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-test-"));
  const service = new NotificationService(new NotificationRepository(join(root, "tasks", "pi-kit.sqlite")), now);
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  return service;
}

function expectAppError(code, httpStatus = 400) {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.httpStatus, httpStatus);
    return true;
  };
}

test("publishes validated notifications with trimmed titles and safe references", (t) => {
  const service = fixture(t);
  const record = service.publish({
    level: "warning",
    source: "orchestrator",
    title: "  Check this  ",
    body: "Something happened",
    ref: " /?chat=abc ",
  });
  assert.match(record.id, /^[0-9a-f-]{36}$/);
  assert.equal(record.createdAt, "2026-12-14T12:00:00.000Z");
  assert.equal(record.level, "warning");
  assert.equal(record.source, "orchestrator");
  assert.equal(record.title, "Check this");
  assert.equal(record.body, "Something happened");
  assert.equal(record.ref, "/?chat=abc");
  assert.equal(record.readAt, null);

  assert.equal(service.publish({
    level: "info",
    source: "dream.v1",
    title: "Absolute URL",
    body: "Body",
    ref: "https://example.com/report",
  }).ref, "https://example.com/report");
  assert.equal(service.publish({
    level: "error",
    source: "dream",
    title: "Empty ref",
    body: "Body",
    ref: "",
  }).ref, null);
  assert.equal(service.publish({
    level: "info",
    source: "dream",
    title: "No ref",
    body: "Body",
  }).ref, null);
});

test("rejects invalid publish fields and unsafe reference schemes", (t) => {
  const service = fixture(t);
  const base = { level: "info", source: "orchestrator", title: "Title", body: "Body" };

  for (const draft of [
    { ...base, level: "critical" },
    { ...base, source: "" },
    { ...base, source: "Upper" },
    { ...base, source: "has space" },
    { ...base, source: "a".repeat(65) },
    { ...base, title: "   " },
    { ...base, title: "a".repeat(201) },
    { ...base, body: "   " },
    { ...base, body: "a".repeat(4001) },
    { ...base, ref: "javascript:alert(1)" },
    { ...base, ref: "data:text/html,hi" },
    { ...base, ref: "//evil.example/path" },
    { ...base, ref: "/\\evil.example" },
    { ...base, ref: "/\\evil.example/path" },
    { ...base, ref: "\\\\evil.example" },
    { ...base, ref: "agent-runs/run-1" },
    { ...base, ref: "ftp://example.com/file" },
    { ...base, ref: `/${"a".repeat(2048)}` },
    { ...base, ref: "/bad\npath" },
    { ...base, ref: 42 },
  ]) {
    assert.throws(() => service.publish(draft), expectAppError("invalid_notification"));
  }
});

test("classifies only same-origin relative paths and http(s) URLs as safe references", () => {
  assert.equal(classifyNotificationRef("/?chat=abc"), "internal");
  assert.equal(classifyNotificationRef("/notifications"), "internal");
  assert.equal(classifyNotificationRef("https://example.com/report"), "external");
  assert.equal(classifyNotificationRef("http://example.com/path?x=1"), "external");
  for (const ref of [
    "",
    "//evil.example",
    "/\\evil.example",
    "/\\evil.example/path",
    "\\\\evil.example",
    "\\evil.example",
    "https://example.com/\\bad",
    "javascript:alert(1)",
    "data:text/html,hi",
    "ftp://example.com/file",
    "agent-runs/run-1",
    "/bad\npath",
  ]) {
    assert.equal(classifyNotificationRef(ref), null, `ref should be rejected: ${JSON.stringify(ref)}`);
  }
});

test("lists newest first with unread, level, and limit filters plus total unread count", (t) => {
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = fixture(t, () => now);
  const publish = (level, source, title) => {
    const record = service.publish({ level, source, title, body: `${title} body` });
    now = new Date(now.getTime() + 1000);
    return record;
  };
  const first = publish("info", "chat", "First");
  const second = publish("warning", "dream", "Second");
  const third = publish("error", "orchestrator", "Third");
  const fourth = publish("info", "chat", "Fourth");

  const all = service.list();
  assert.deepEqual(all.notifications.map((record) => record.title), ["Fourth", "Third", "Second", "First"]);
  assert.equal(all.unreadCount, 4);

  assert.deepEqual(
    service.list({ unread: true, limit: 2 }).notifications.map((record) => record.id),
    [fourth.id, third.id],
  );
  assert.deepEqual(
    service.list({ level: "warning" }).notifications.map((record) => record.id),
    [second.id],
  );
  assert.deepEqual(
    service.list({ level: "info", unread: true }).notifications.map((record) => record.id),
    [fourth.id, first.id],
  );
  assert.deepEqual(
    service.list({ level: "error", limit: 1 }).notifications.map((record) => record.id),
    [third.id],
  );
  assert.equal(service.list({ level: "warning" }).unreadCount, 4);
  for (let index = 0; index < 55; index += 1) publish("info", "bulk", `Bulk ${index}`);
  assert.equal(service.list().notifications.length, 50);
  assert.equal(service.list({ limit: 200 }).notifications.length, 59);
});

test("validates list query parameters", (t) => {
  const service = fixture(t);
  assert.throws(() => service.list({ level: "critical" }), expectAppError("invalid_notification_level"));
  for (const limit of [0, -1, 201, 1.5, Number.NaN]) {
    assert.throws(() => service.list({ limit }), expectAppError("invalid_notification_limit"));
  }
  assert.throws(() => service.list({ unread: "yes" }), expectAppError("invalid_notification_query"));
});

test("marks one record read idempotently and marks all unread records globally", (t) => {
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = fixture(t, () => now);
  const first = service.publish({ level: "info", source: "chat", title: "First", body: "Body" });
  const second = service.publish({ level: "warning", source: "dream", title: "Second", body: "Body" });
  const third = service.publish({ level: "error", source: "orchestrator", title: "Third", body: "Body" });

  const readFirst = service.markRead(first.id);
  assert.equal(readFirst.readAt, "2026-12-14T12:00:00.000Z");
  now = new Date("2026-12-14T12:05:00.000Z");
  const readAgain = service.markRead(first.id);
  assert.equal(readAgain.readAt, "2026-12-14T12:00:00.000Z", "the first read timestamp is preserved");
  assert.equal(service.list().unreadCount, 2);
  assert.throws(() => service.markRead("missing"), expectAppError("notification_not_found", 404));

  assert.equal(service.markAllRead(), 2);
  assert.equal(service.markAllRead(), 0);
  const all = service.list();
  assert.equal(all.unreadCount, 0);
  assert.ok(all.notifications.every((record) => record.readAt !== null));
  assert.equal(all.notifications.find((record) => record.id === first.id).readAt, "2026-12-14T12:00:00.000Z");
  assert.equal(all.notifications.find((record) => record.id === second.id).readAt, "2026-12-14T12:05:00.000Z");
  assert.equal(all.notifications.find((record) => record.id === third.id).readAt, "2026-12-14T12:05:00.000Z");
});
