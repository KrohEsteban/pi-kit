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
  assert.equal(database.prepare("PRAGMA user_version").get().user_version, 2);

  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  assert.ok(tables.includes("chats"));
  assert.ok(tables.includes("notifications"));

  const columns = database.prepare("PRAGMA table_info(notifications)").all().map((row) => row.name);
  assert.deepEqual(columns, ["id", "created_at", "level", "source", "title", "body", "ref", "read_at"]);

  const indexes = database.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(indexes.includes("notifications_read_created_idx"));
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
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(migrated.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  const chat = migrated.prepare("SELECT id, title FROM chats WHERE id = ?").get("chat-1");
  assert.deepEqual({ ...chat }, { id: "chat-1", title: "Existing chat" });
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 0);
  migrated.close();

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
  reopened.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-1", "2026-01-03T00:00:00.000Z", "info", "test", "Title", "Body", null, null);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 1);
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
  assert.equal(first.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(second.prepare("PRAGMA user_version").get().user_version, 2);
});
