import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NotificationService } from "../../../dist/application/notification-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { NotificationRepository } from "../../../dist/infrastructure/notification-repository.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

test("purges only notifications older than 30 days, keeping boundary, recent rows, and other tables", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-notification-repository-"));
  const path = join(root, "state", "pi-kit.sqlite");
  let now = new Date("2026-12-14T12:00:00.000Z");
  const service = new NotificationService(new NotificationRepository(path), () => now);
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });

  now = new Date("2026-11-13T12:00:00.000Z");
  const oldUnread = service.publish({
    level: "info",
    source: "test",
    title: "Old unread",
    body: "Old unread body",
  });
  const oldRead = service.publish({
    level: "warning",
    source: "test",
    title: "Old read",
    body: "Old read body",
  });
  service.markRead(oldRead.id);

  now = new Date("2026-11-14T12:00:00.000Z");
  const boundary = service.publish({
    level: "error",
    source: "test",
    title: "Exactly thirty days",
    body: "Boundary body",
  });
  service.markRead(boundary.id);

  now = new Date("2026-12-14T12:00:00.000Z");
  const recent = service.publish({
    level: "info",
    source: "test",
    title: "Recent",
    body: "Recent body",
  });

  const seed = openSqliteDatabase(path);
  try {
    const old = "2026-01-01T00:00:00.000Z";
    seed.prepare(
      "INSERT INTO chat_notices (id, chat_id, created_at, level, title, body, operation_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("notice-old", "chat-1", old, "info", "Old notice", "Notice body", "operation-1");
    seed.prepare(
      `INSERT INTO jobs (
        id, name, schedule_kind, schedule_value, message, chat_id, enabled,
        created_at, updated_at, last_run_at, next_run_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("job-old", "Old job", "cron", "0 * * * *", "Prompt", "chat-1", 0, old, old, null, null);
    seed.prepare(
      "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run("chat-1", "Old chat", old, old);
  } finally {
    seed.close();
  }

  assert.equal(service.purgeOlderThan(), 2);
  assert.equal(service.purgeOlderThan(), 0);

  const page = service.list({ limit: 10 });
  assert.deepEqual(page.notifications.map((record) => record.id), [recent.id, boundary.id]);
  assert.equal(page.unreadCount, 1);
  assert.equal(service.unreadCount(), 1);
  assert.throws(
    () => service.get(oldRead.id),
    (error) => error instanceof AppError && error.code === "notification_not_found",
  );
  assert.throws(
    () => service.get(oldUnread.id),
    (error) => error instanceof AppError && error.code === "notification_not_found",
  );

  const check = openSqliteDatabase(path);
  try {
    const count = (table) => Number(
      check.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    );
    assert.equal(count("notifications"), 2);
    assert.equal(count("chat_notices"), 1);
    assert.equal(count("jobs"), 1);
    assert.equal(count("chats"), 1);
  } finally {
    check.close();
  }
});
