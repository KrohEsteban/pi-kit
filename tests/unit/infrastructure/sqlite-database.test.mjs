import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-sqlite-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("fresh databases enable WAL, busy timeout, and the versioned additive schema", (t) => {
  const root = tempRoot(t);
  const path = join(root, "tasks", "pi-kit.sqlite");
  const database = openSqliteDatabase(path);
  t.after(() => database.close());

  assert.equal(statSync(join(root, "tasks")).mode & 0o777, 0o700);
  assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(database.prepare("PRAGMA busy_timeout").get().timeout, 5000);
  assert.equal(database.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(database.prepare("PRAGMA user_version").get().user_version, 3);

  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  assert.ok(tables.includes("chats"));
  assert.ok(tables.includes("notifications"));
  assert.ok(tables.includes("jobs"));
  assert.ok(tables.includes("job_runs"));

  const columns = database.prepare("PRAGMA table_info(notifications)").all().map((row) => row.name);
  assert.deepEqual(columns, ["id", "created_at", "level", "source", "title", "body", "ref", "read_at"]);
  assert.deepEqual(
    database.prepare("PRAGMA table_info(jobs)").all().map((row) => row.name),
    [
      "id",
      "name",
      "schedule_kind",
      "schedule_value",
      "message",
      "chat_id",
      "enabled",
      "created_at",
      "updated_at",
      "last_run_at",
      "next_run_at",
    ],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(job_runs)").all().map((row) => row.name),
    [
      "id",
      "job_id",
      "trigger",
      "scheduled_for",
      "started_at",
      "finished_at",
      "status",
      "missed_count",
      "summary",
      "error",
    ],
  );

  const indexes = database.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(indexes.includes("notifications_read_created_idx"));
  const jobIndexes = database.prepare("PRAGMA index_list(jobs)").all().map((row) => row.name);
  assert.ok(jobIndexes.includes("jobs_due_idx"));
  const runIndexes = database.prepare("PRAGMA index_list(job_runs)").all().map((row) => row.name);
  assert.ok(runIndexes.includes("job_runs_job_started_idx"));
  assert.deepEqual(
    database.prepare("PRAGMA index_info(job_runs_job_started_idx)").all().map((row) => row.name),
    ["job_id", "started_at"],
  );
});

test("legacy chat databases migrate without losing rows and reopening is idempotent", (t) => {
  const root = tempRoot(t);
  const path = join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  legacy.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-1", "Existing chat", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  legacy.close();

  const migrated = openSqliteDatabase(path);
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(migrated.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  const chat = migrated.prepare("SELECT id, title FROM chats WHERE id = ?").get("chat-1");
  assert.deepEqual({ ...chat }, { id: "chat-1", title: "Existing chat" });
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 0);
  migrated.close();

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
  reopened.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-1", "2026-01-03T00:00:00.000Z", "info", "test", "Title", "Body", null, null);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 1);
  reopened.prepare(
    "INSERT INTO jobs (id, name, schedule_kind, schedule_value, message, chat_id, enabled, created_at, updated_at, last_run_at, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("job-1", "Morning", "cron", "0 7 * * *", "Hello", "chat-1", 1, "2026-01-04T00:00:00.000Z", "2026-01-04T00:00:00.000Z", null, "2026-01-05T07:00:00.000Z");
  reopened.prepare(
    "INSERT INTO job_runs (id, job_id, trigger, scheduled_for, started_at, finished_at, status, missed_count, summary, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("run-1", "job-1", "scheduled", "2026-01-05T07:00:00.000Z", "2026-01-05T07:00:00.000Z", null, "running", 0, "", null);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 1);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM job_runs").get().count, 1);
});

test("version-2 notification databases migrate to version 3 without losing rows", (t) => {
  const root = tempRoot(t);
  const path = join(root, "v2.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      ref TEXT NULL,
      read_at TEXT NULL
    );
    CREATE INDEX notifications_read_created_idx ON notifications (read_at, created_at DESC);
    PRAGMA user_version = 2;
  `);
  legacy.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-old", "2026-01-01T00:00:00.000Z", "error", "dream", "Old", "Old body", null, null);
  legacy.close();

  const migrated = openSqliteDatabase(path);
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 3);
  const notification = migrated.prepare("SELECT id, source, title FROM notifications WHERE id = ?").get("note-old");
  assert.deepEqual({ ...notification }, { id: "note-old", source: "dream", title: "Old" });
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM job_runs").get().count, 0);
  migrated.close();
});

test("two connections write sequentially under WAL without losing rows", (t) => {
  const root = tempRoot(t);
  const path = join(root, "shared.sqlite");
  const first = openSqliteDatabase(path);
  const second = openSqliteDatabase(path);
  t.after(() => {
    first.close();
    second.close();
  });

  const insert = (database, index) => {
    database.prepare(
      "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run(`chat-${index}`, `Chat ${index}`, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  };
  for (let index = 0; index < 5; index += 1) insert(first, index);
  for (let index = 5; index < 10; index += 1) insert(second, index);

  assert.equal(first.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 10);
  assert.equal(second.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 10);
  assert.equal(first.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(second.prepare("PRAGMA user_version").get().user_version, 3);
});
