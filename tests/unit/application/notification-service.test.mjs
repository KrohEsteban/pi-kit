import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NotificationService } from "../../../dist/application/notification-service.js";
import {
  backgroundFailureDedupeKey,
  isBenignBackgroundFailure,
  reportBackgroundFailure,
} from "../../../dist/application/background-failure.js";
import { AppError } from "../../../dist/domain/errors.js";
import { classifyNotificationRef } from "../../../dist/domain/notification-ref.js";
import { NotificationRepository } from "../../../dist/infrastructure/notification-repository.js";

function fixture(t, now = () => new Date("2026-12-14T12:00:00.000Z")) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-test-"));
  const service = new NotificationService(new NotificationRepository(join(root, "state", "pi-kit.sqlite")), now);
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

test("dedupe keys are idempotent within a service and across repository reopens", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-dedupe-"));
  const path = join(root, "state", "pi-kit.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-14T12:00:00.000Z");
  const now = () => {
    const value = new Date(clock);
    clock += 1000;
    return value;
  };
  const firstService = new NotificationService(new NotificationRepository(path), now);
  const first = firstService.publish({
    level: "warning",
    source: "backup",
    title: "First title",
    body: "Body",
    dedupeKey: "backup:2026-12-14",
  });
  const duplicate = firstService.publish({
    level: "error",
    source: "backup",
    title: "Changed title",
    body: "Changed body",
    dedupeKey: "backup:2026-12-14",
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.title, "First title");
  assert.equal(duplicate.level, "warning");
  assert.equal(firstService.list().notifications.length, 1);
  const distinct = firstService.publish({
    level: "info",
    source: "backup",
    title: "Distinct",
    body: "Body",
    dedupeKey: "backup:2026-12-15",
  });
  assert.notEqual(distinct.id, first.id);
  assert.equal(firstService.list().notifications.length, 2);
  firstService.close();

  const reopened = new NotificationService(new NotificationRepository(path), now);
  t.after(() => reopened.close());
  const duplicateAfterReopen = reopened.publish({
    level: "info",
    source: "backup",
    title: "After reopen",
    body: "Body",
    dedupeKey: "backup:2026-12-14",
  });
  assert.equal(duplicateAfterReopen.id, first.id);
  assert.equal(reopened.list().notifications.length, 2);
});

test("background failures log stack, dedupe warnings per day and UTC class, and skip benign errors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-background-failure-test-"));
  const path = join(root, "state", "pi-kit.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = new Date("2026-12-14T23:30:00.000Z");
  const repository = new NotificationRepository(path);
  const service = new NotificationService(repository, () => now);
  t.after(() => service.close());
  const logs = [];
  const logger = (entry) => logs.push(entry);

  const first = reportBackgroundFailure({
    source: "job",
    failureClass: "job_tick_failed",
    error: new Error("scheduler exploded"),
    logger,
    notifications: service,
    now: () => now,
  });
  assert.ok(first);
  assert.equal(first.level, "warning");
  assert.equal(first.source, "job");
  assert.equal(first.title, "Job scheduler tick failed");
  assert.equal(first.ref, "/operations");
  assert.match(first.body, /Source: job/);
  assert.match(first.body, /Error: scheduler exploded/);
  assert.equal(backgroundFailureDedupeKey("job_tick_failed", now), "background:job_tick_failed:2026-12-14");
  assert.equal(repository.findByDedupeKey("background:job_tick_failed:2026-12-14")?.id, first.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "job_tick_failed");
  assert.match(logs[0].stack, /Error: scheduler exploded/);

  now = new Date("2026-12-14T23:59:59.000Z");
  const duplicate = reportBackgroundFailure({
    source: "job",
    failureClass: "job_tick_failed",
    error: new Error("scheduler exploded again"),
    logger,
    notifications: service,
    now: () => now,
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(service.list().notifications.length, 1);
  assert.equal(logs.length, 2);
  assert.match(logs[1].stack, /Error: scheduler exploded again/);

  now = new Date("2026-12-15T00:00:00.000Z");
  const nextDay = reportBackgroundFailure({
    source: "job",
    failureClass: "job_tick_failed",
    error: new Error("next day failure"),
    logger,
    notifications: service,
    now: () => now,
  });
  assert.notEqual(nextDay.id, first.id);
  assert.ok(repository.findByDedupeKey("background:job_tick_failed:2026-12-15"));
  assert.equal(service.list().notifications.length, 2);

  const updateFailure = reportBackgroundFailure({
    source: "update",
    failureClass: "update_tick_failed",
    error: new Error("update poll exploded"),
    logger,
    notifications: service,
    now: () => now,
  });
  assert.equal(updateFailure.source, "update");
  const retentionFailure = reportBackgroundFailure({
    source: "retention",
    failureClass: "retention_failed",
    error: new Error("janitor exploded"),
    logger,
    notifications: service,
    now: () => now,
  });
  assert.equal(retentionFailure.source, "retention");
  assert.equal(service.list().notifications.length, 4);

  const benignPublished = [];
  const benignPublisher = {
    publish(draft) {
      benignPublished.push(draft);
      return {
        ...draft,
        id: "benign",
        createdAt: now.toISOString(),
        ref: draft.ref ?? null,
        readAt: null,
      };
    },
  };
  const missingChat = new AppError("chat_not_found", "Chat not found", 404);
  const missingFile = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
  assert.equal(isBenignBackgroundFailure(missingChat), true);
  assert.equal(isBenignBackgroundFailure(missingFile), true);
  const benignLogs = [];
  assert.equal(reportBackgroundFailure({
    source: "job",
    failureClass: "job_tick_failed",
    error: missingChat,
    logger: (entry) => benignLogs.push(entry),
    notifications: benignPublisher,
    now: () => now,
  }), null);
  assert.equal(reportBackgroundFailure({
    source: "retention",
    failureClass: "retention_failed",
    error: missingFile,
    logger: (entry) => benignLogs.push(entry),
    notifications: benignPublisher,
    now: () => now,
  }), null);
  assert.equal(benignPublished.length, 0);
  assert.equal(benignLogs.length, 2);
  assert.match(benignLogs[0].stack, /chat_not_found|Chat not found/);
  assert.match(benignLogs[1].stack, /ENOENT: no such file/);
});

test("validates dedupe keys and never exposes them on records", (t) => {
  const service = fixture(t);
  const valid = service.publish({
    level: "info",
    source: "chat",
    title: "Valid",
    body: "Body",
    dedupeKey: "Abc:def_1-2.3",
  });
  assert.equal("dedupeKey" in valid, false);
  assert.equal("dedupe_key" in valid, false);
  const base = { level: "info", source: "chat", title: "Title", body: "Body" };
  for (const dedupeKey of ["", "a".repeat(201), "has space", "bad/slash", "plus+key", "ñ", 42, null]) {
    assert.throws(() => service.publish({ ...base, dedupeKey }), expectAppError("invalid_notification"));
  }
  const withoutDedupeA = service.publish({ ...base, title: "A" });
  const withoutDedupeB = service.publish({ ...base, title: "B" });
  assert.notEqual(withoutDedupeA.id, withoutDedupeB.id);
});

test("paginates with stable keyset cursors across equal timestamps and id tie-breaks", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-keyset-"));
  const repository = new NotificationRepository(join(root, "state", "pi-kit.sqlite"));
  const service = new NotificationService(repository, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const boundaries = [
    "2026-12-14T12:00:00.000Z",
    "2026-12-14T12:00:00.000Z",
    "2026-12-14T12:00:01.000Z",
    "2026-12-14T12:00:01.000Z",
    "2026-12-14T12:00:01.000Z",
    "2026-12-14T11:59:59.000Z",
  ];
  const ids = ["note-2", "note-1", "note-e", "note-c", "note-a", "note-z"];
  for (const [index, id] of ids.entries()) {
    repository.insert({
      id,
      createdAt: boundaries[index],
      level: "info",
      source: "test",
      title: id,
      body: "Body",
      ref: null,
      readAt: null,
    });
  }
  const orderedIds = ids
    .map((id, index) => ({ id, createdAt: boundaries[index] }))
    .sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    })
    .map((entry) => entry.id);
  const collected = [];
  let cursor;
  for (let pages = 0; pages < 10; pages += 1) {
    const page = service.list(cursor === undefined ? { limit: 2 } : { limit: 2, cursor });
    collected.push(...page.notifications.map((record) => record.id));
    if (page.nextCursor === null) break;
    assert.equal(page.notifications.length, 2);
    assert.notEqual(page.nextCursor, cursor);
    cursor = page.nextCursor;
  }
  assert.deepEqual(collected, orderedIds);
  assert.equal(new Set(collected).size, orderedIds.length);
  const exactPage = service.list({ limit: orderedIds.length });
  assert.equal(exactPage.notifications.length, orderedIds.length);
  assert.equal(exactPage.nextCursor, null);
});

test("concurrent inserts between pages do not create gaps or duplicates in older pages", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-concurrent-"));
  const path = join(root, "state", "pi-kit.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-14T12:00:00.000Z");
  const firstService = new NotificationService(new NotificationRepository(path), () => {
    const value = new Date(clock);
    clock += 1000;
    return value;
  });
  t.after(() => firstService.close());
  for (let index = 1; index <= 5; index += 1) {
    firstService.publish({ level: "info", source: "test", title: `Original ${index}`, body: "Body" });
  }
  const firstPage = firstService.list({ limit: 2 });
  assert.deepEqual(firstPage.notifications.map((record) => record.title), ["Original 5", "Original 4"]);
  assert.notEqual(firstPage.nextCursor, null);

  const external = new NotificationService(
    new NotificationRepository(path),
    () => new Date("2026-12-14T12:10:00.000Z"),
  );
  t.after(() => external.close());
  external.publish({ level: "info", source: "external", title: "External newest", body: "Body" });

  const collected = firstPage.notifications.map((record) => record.title);
  let cursor = firstPage.nextCursor;
  while (cursor !== null) {
    const page = firstService.list({ limit: 2, cursor });
    collected.push(...page.notifications.map((record) => record.title));
    cursor = page.nextCursor;
  }
  assert.deepEqual(collected, ["Original 5", "Original 4", "Original 3", "Original 2", "Original 1"]);
  assert.equal(new Set(collected).size, collected.length);
  const refreshed = firstService.list({ limit: 2 });
  assert.deepEqual(refreshed.notifications.map((record) => record.title), ["External newest", "Original 5"]);
});

test("composes unread, level, and cursor filters", (t) => {
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = fixture(t, () => now);
  const publish = (level, title) => {
    const record = service.publish({ level, source: "test", title, body: "Body" });
    now = new Date(now.getTime() + 1000);
    return record;
  };
  const a = publish("info", "A");
  const b = publish("warning", "B");
  const c = publish("info", "C");
  const d = publish("info", "D");
  const e = publish("error", "E");
  const f = publish("warning", "F");
  service.markRead(b.id);
  service.markRead(c.id);

  const pageOne = service.list({ unread: true, level: "info", limit: 1 });
  assert.deepEqual(pageOne.notifications.map((record) => record.id), [d.id]);
  assert.notEqual(pageOne.nextCursor, null);
  const pageTwo = service.list({ unread: true, level: "info", limit: 1, cursor: pageOne.nextCursor });
  assert.deepEqual(pageTwo.notifications.map((record) => record.id), [a.id]);
  assert.equal(pageTwo.nextCursor, null);
  assert.deepEqual(
    service.list({ unread: true, level: "warning" }).notifications.map((record) => record.id),
    [f.id],
  );
  assert.deepEqual(
    service.list({ unread: true, level: "error" }).notifications.map((record) => record.id),
    [e.id],
  );
});

test("rejects malformed, oversized, and invalid notification cursors", (t) => {
  const service = fixture(t);
  const encoded = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  for (const cursor of [
    "not-a-cursor",
    "",
    "e30",
    encoded({ v: 2, createdAt: "2026-12-14T12:00:00.000Z", id: "note" }),
    encoded({ v: 1, createdAt: 1, id: "note" }),
    encoded({ v: 1, createdAt: "2026-12-14T12:00:00.000Z", id: "" }),
    encoded([1, 2, 3]),
    "a".repeat(513),
    123,
    null,
  ]) {
    assert.throws(
      () => service.list({ cursor }),
      expectAppError("invalid_notification_cursor"),
      `cursor should be rejected: ${String(cursor)}`,
    );
  }
  const record = service.publish({ level: "info", source: "test", title: "Title", body: "Body" });
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, createdAt: record.createdAt, id: record.id }),
    "utf8",
  ).toString("base64url");
  assert.deepEqual(service.list({ cursor }).notifications, []);
});

test("mark-all-read filters by level, preserves read rows, and reports deterministic counts", (t) => {
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = fixture(t, () => now);
  const publish = (level, title) => {
    const record = service.publish({ level, source: "test", title, body: "Body" });
    now = new Date(now.getTime() + 1000);
    return record;
  };
  const a = publish("info", "A");
  const b = publish("warning", "B");
  const c = publish("info", "C");
  const d = publish("error", "D");
  const readA = service.markRead(a.id);
  assert.equal(service.unreadCount(), 3);

  now = new Date("2026-12-14T12:00:05.000Z");
  assert.equal(service.markAllRead({ level: "warning" }), 1);
  assert.equal(service.markAllRead({ level: "warning" }), 0);
  assert.equal(service.unreadCount(), 2);
  assert.equal(service.get(b.id).readAt, "2026-12-14T12:00:05.000Z");

  now = new Date("2026-12-14T12:00:06.000Z");
  assert.equal(service.markAllRead({ unread: false, level: "info" }), 1);
  assert.equal(service.unreadCount(), 1);
  assert.equal(service.get(a.id).readAt, readA.readAt, "already-read rows are not rewritten");
  assert.equal(service.get(c.id).readAt, "2026-12-14T12:00:06.000Z");

  now = new Date("2026-12-14T12:00:07.000Z");
  assert.equal(service.markAllRead({ unread: true, level: "error" }), 1);
  assert.equal(service.unreadCount(), 0);
  assert.equal(service.get(d.id).readAt, "2026-12-14T12:00:07.000Z");
  assert.equal(service.markAllRead({ unread: true }), 0);
  assert.equal(service.markAllRead({ unread: false }), 0);

  assert.throws(() => service.markAllRead({ level: "critical" }), expectAppError("invalid_notification_level"));
  assert.throws(() => service.markAllRead({ unread: "yes" }), expectAppError("invalid_notification_query"));
});

test("purges notifications older than 30 days with a controlled clock", (t) => {
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = fixture(t, () => now);

  now = new Date("2026-11-13T12:00:00.000Z");
  const oldUnread = service.publish({ level: "info", source: "test", title: "Old unread", body: "Body" });
  const oldRead = service.publish({ level: "warning", source: "test", title: "Old read", body: "Body" });
  service.markRead(oldRead.id);

  now = new Date("2026-11-14T12:00:00.000Z");
  const boundary = service.publish({ level: "error", source: "test", title: "Boundary", body: "Body" });
  service.markRead(boundary.id);

  now = new Date("2026-12-14T12:00:00.000Z");
  const recent = service.publish({ level: "info", source: "test", title: "Recent", body: "Body" });

  assert.equal(service.purgeOlderThan(), 2);
  assert.equal(service.purgeOlderThan(), 0);
  const page = service.list({ limit: 10 });
  assert.deepEqual(page.notifications.map((record) => record.id), [recent.id, boundary.id]);
  assert.equal(page.unreadCount, 1);
  assert.equal(service.unreadCount(), 1);
  assert.throws(() => service.get(oldUnread.id), expectAppError("notification_not_found", 404));
  assert.throws(() => service.get(oldRead.id), expectAppError("notification_not_found", 404));
});

test("mark-read and get update unread count idempotently", (t) => {
  const service = fixture(t);
  const first = service.publish({ level: "info", source: "test", title: "First", body: "Body" });
  service.publish({ level: "error", source: "test", title: "Second", body: "Body" });
  assert.equal(service.unreadCount(), 2);
  assert.equal(service.get(first.id).id, first.id);
  assert.throws(() => service.get("missing"), expectAppError("notification_not_found", 404));
  const read = service.markRead(first.id);
  assert.equal(read.readAt, "2026-12-14T12:00:00.000Z");
  assert.equal(service.unreadCount(), 1);
  const again = service.markRead(first.id);
  assert.equal(again.readAt, read.readAt);
  assert.equal(service.unreadCount(), 1);
  const page = service.list();
  assert.equal(page.unreadCount, 1);
  assert.equal(page.nextCursor, null);
});
