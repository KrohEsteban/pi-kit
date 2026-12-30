import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inspectSqliteIntegrity, openReadOnlySqliteDatabase, openSqliteDatabase, snapshotSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-sqlite-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("fresh databases enable WAL, busy timeout, and the versioned additive schema", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", "pi-kit.sqlite");
  const database = openSqliteDatabase(path);
  t.after(() => database.close());

  assert.equal(statSync(join(root, "state")).mode & 0o777, 0o700);
  assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(database.prepare("PRAGMA busy_timeout").get().timeout, 5000);
  assert.equal(database.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(database.prepare("PRAGMA user_version").get().user_version, 9);

  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  assert.ok(tables.includes("chats"));
  assert.ok(tables.includes("notifications"));
  assert.ok(tables.includes("jobs"));
  assert.ok(tables.includes("job_runs"));
  assert.ok(tables.includes("web_sessions"));
  assert.ok(tables.includes("login_attempts"));
  assert.ok(tables.includes("update_operations"));
  assert.ok(tables.includes("update_steps"));
  assert.ok(tables.includes("chat_notices"));
  assert.ok(tables.includes("dream_locks"));

  const columns = database.prepare("PRAGMA table_info(notifications)").all().map((row) => row.name);
  assert.deepEqual(columns, ["id", "created_at", "level", "source", "title", "body", "ref", "read_at", "dedupe_key"]);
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
  assert.ok(indexes.includes("notifications_dedupe_key_idx"));
  assert.ok(indexes.includes("notifications_created_id_idx"));
  assert.deepEqual(
    database.prepare("PRAGMA index_info(notifications_created_id_idx)").all().map((row) => row.name),
    ["created_at", "id"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA index_info(notifications_dedupe_key_idx)").all().map((row) => row.name),
    ["dedupe_key"],
  );
  const jobIndexes = database.prepare("PRAGMA index_list(jobs)").all().map((row) => row.name);
  assert.ok(jobIndexes.includes("jobs_due_idx"));
  const runIndexes = database.prepare("PRAGMA index_list(job_runs)").all().map((row) => row.name);
  assert.ok(runIndexes.includes("job_runs_job_started_idx"));
  assert.deepEqual(
    database.prepare("PRAGMA index_info(job_runs_job_started_idx)").all().map((row) => row.name),
    ["job_id", "started_at"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(web_sessions)").all().map((row) => row.name),
    ["id_hash", "created_at", "expires_at"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(login_attempts)").all().map((row) => row.name),
    ["key_hash", "attempted_at"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(update_operations)").all().map((row) => row.name),
    [
      "id",
      "status",
      "tunnel",
      "package_root",
      "chat_id",
      "session_id",
      "current_step",
      "runner_pid",
      "runner_starttime",
      "runner_boot_id",
      "error_code",
      "error_message",
      "notice_delivery",
      "active_key",
      "created_at",
      "started_at",
      "finished_at",
      "kind",
      "previous_revision",
      "current_revision",
    ],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(update_steps)").all().map((row) => row.name),
    ["operation_id", "name", "position", "status", "started_at", "finished_at", "exit_code", "summary"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(chat_notices)").all().map((row) => row.name),
    ["id", "chat_id", "created_at", "level", "title", "body", "operation_id"],
  );
  assert.deepEqual(
    database.prepare("PRAGMA table_info(dream_locks)").all().map((row) => row.name),
    [
      "id",
      "run_id",
      "owner_host",
      "owner_pid",
      "owner_starttime",
      "owner_boot_id",
      "child_pid",
      "child_starttime",
      "child_boot_id",
      "acquired_at",
      "expires_at",
    ],
  );
  const updateIndexes = database.prepare("PRAGMA index_list(update_operations)").all().map((row) => row.name);
  assert.ok(updateIndexes.includes("update_operations_created_idx"));
  assert.ok(updateIndexes.includes("update_operations_delivery_idx"));
  const noticeIndexes = database.prepare("PRAGMA index_list(chat_notices)").all().map((row) => row.name);
  assert.ok(noticeIndexes.includes("chat_notices_chat_created_idx"));
  const sessionIndexes = database.prepare("PRAGMA index_list(web_sessions)").all().map((row) => row.name);
  assert.ok(sessionIndexes.includes("web_sessions_expires_idx"));
  const attemptIndexes = database.prepare("PRAGMA index_list(login_attempts)").all().map((row) => row.name);
  assert.ok(attemptIndexes.includes("login_attempts_key_time_idx"));
  assert.deepEqual(
    database.prepare("PRAGMA index_info(login_attempts_key_time_idx)").all().map((row) => row.name),
    ["key_hash", "attempted_at"],
  );
});

test("fresh databases and WAL sidecars are created with mode 0600 under umask 022", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", "pi-kit.sqlite");
  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));
  const database = openSqliteDatabase(path);
  t.after(() => database.close());

  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${path}${suffix}`;
    assert.ok(existsSync(sidecar), `expected ${suffix} sidecar while the database is open`);
    assert.equal(statSync(sidecar).mode & 0o777, 0o600, `${suffix} sidecar mode`);
  }
});

test("opening an existing lax database preserves its mode", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", "pi-kit.sqlite");
  const initial = openSqliteDatabase(path);
  initial.close();
  chmodSync(path, 0o644);

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(statSync(path).mode & 0o777, 0o644);
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 9);
});

test("openSqliteDatabase rejects dangling symlinks and non-regular database paths", (t) => {
  const root = tempRoot(t);
  const stateDirectory = join(root, "state");
  const path = join(stateDirectory, "pi-kit.sqlite");
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });

  const danglingTarget = join(root, "target.sqlite");
  symlinkSync(danglingTarget, path);
  assert.throws(() => openSqliteDatabase(path), /not a regular file/);
  assert.equal(existsSync(danglingTarget), false);
  rmSync(path);

  const existing = join(root, "existing.sqlite");
  const database = openSqliteDatabase(existing);
  database.close();
  symlinkSync(existing, path);
  assert.throws(() => openSqliteDatabase(path), /not a regular file/);
  rmSync(path);

  mkdirSync(path);
  assert.throws(() => openSqliteDatabase(path), /not a regular file/);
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
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(migrated.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  const chat = migrated.prepare("SELECT id, title FROM chats WHERE id = ?").get("chat-1");
  assert.deepEqual({ ...chat }, { id: "chat-1", title: "Existing chat" });
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 0);
  migrated.close();

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 9);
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

test("version-2 notification databases migrate to version 8 without losing rows", (t) => {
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
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  const notification = migrated.prepare("SELECT id, source, title FROM notifications WHERE id = ?").get("note-old");
  assert.deepEqual({ ...notification }, { id: "note-old", source: "dream", title: "Old" });
  assert.equal(migrated.prepare("SELECT dedupe_key FROM notifications WHERE id = ?").get("note-old").dedupe_key, null);
  const indexes = migrated.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(indexes.includes("notifications_dedupe_key_idx"));
  assert.ok(indexes.includes("notifications_created_id_idx"));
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
  assert.equal(first.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(second.prepare("PRAGMA user_version").get().user_version, 9);
});

test("snapshotSqliteDatabase captures committed WAL rows as a standalone mode-600 copy", (t) => {
  const root = tempRoot(t);
  const source = join(root, "state", "pi-kit.sqlite");
  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));
  const live = openSqliteDatabase(source);
  t.after(() => live.close());
  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-1", "Before snapshot", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  assert.ok(existsSync(`${source}-wal`), "committed rows should still be in the live WAL");

  const destination = join(root, "out'put", "pi-kit.sqlite");
  snapshotSqliteDatabase(source, destination);

  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "out'put")).mode & 0o777, 0o700);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert.equal(existsSync(`${destination}${suffix}`), false, `snapshot must not have a ${suffix} sidecar`);
  }
  const snapshot = new DatabaseSync(destination);
  try {
    assert.equal(snapshot.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(
      snapshot.prepare("SELECT id, title FROM chats ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "chat-1", title: "Before snapshot" }],
    );
  } finally {
    snapshot.close();
  }

  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-2", "After snapshot", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  const reopened = new DatabaseSync(destination);
  try {
    assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
  } finally {
    reopened.close();
  }
  assert.equal(live.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 2);
});

test("snapshotSqliteDatabase keeps a failed partial snapshot private under umask 022", (t) => {
  const root = tempRoot(t);
  const source = join(root, "state", "pi-kit.sqlite");
  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));
  const database = openSqliteDatabase(source);
  const insert = database.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (let index = 0; index < 1000; index += 1) {
    insert.run(
      `chat-${index}`,
      `Title ${index} ${"x".repeat(100)}`,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }
  database.close();
  truncateSync(source, Math.floor(statSync(source).size / 2));

  const destination = join(root, "partial", "pi-kit.sqlite");
  assert.throws(() => snapshotSqliteDatabase(source, destination), /malformed|not a database/);
  assert.equal(existsSync(destination), true);
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "partial")).mode & 0o777, 0o700);
});

test("snapshotSqliteDatabase preserves existing WAL sidecars when it is the only connection", (t) => {
  const root = tempRoot(t);
  const source = join(root, "state", "pi-kit.sqlite");
  const live = openSqliteDatabase(source);
  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-1", "Only connection", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  const offlineSource = join(root, "offline.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) {
    copyFileSync(`${source}${suffix}`, `${offlineSource}${suffix}`);
  }
  live.close();

  const walBefore = readFileSync(`${offlineSource}-wal`);
  assert.ok(walBefore.length > 0, "committed rows should remain in the offline WAL");
  const destination = join(root, "offline-snapshot.sqlite");
  snapshotSqliteDatabase(offlineSource, destination);

  assert.ok(existsSync(`${offlineSource}-wal`), "an offline snapshot must not delete the existing WAL");
  assert.ok(existsSync(`${offlineSource}-shm`), "an offline snapshot must not delete the existing SHM");
  assert.deepEqual(readFileSync(`${offlineSource}-wal`), walBefore, "the existing WAL must not be rewritten");
  const snapshot = new DatabaseSync(destination);
  try {
    assert.equal(snapshot.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(
      snapshot.prepare("SELECT id, title FROM chats ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "chat-1", title: "Only connection" }],
    );
  } finally {
    snapshot.close();
  }
});

test("openReadOnlySqliteDatabase avoids sidecars and inspectSqliteIntegrity reports healthy and corrupt databases", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", "pi-kit.sqlite");
  const database = openSqliteDatabase(path);
  database.close();
  assert.equal(existsSync(`${path}-wal`), false);
  const readOnly = openReadOnlySqliteDatabase(path);
  assert.equal(readOnly.prepare("PRAGMA quick_check").get().quick_check, "ok");
  readOnly.close();
  assert.equal(existsSync(`${path}-wal`), false);
  assert.equal(existsSync(`${path}-shm`), false);

  assert.deepEqual(inspectSqliteIntegrity(path), { ok: true, detail: "quick_check ok" });
  const corrupt = join(root, "corrupt.sqlite");
  writeFileSync(corrupt, "not a sqlite database");
  const inspection = inspectSqliteIntegrity(corrupt);
  assert.equal(inspection.ok, false);
  assert.ok(inspection.detail.length > 0);
});

test("snapshotSqliteDatabase fails loudly when the source database is missing", (t) => {
  const root = tempRoot(t);
  const source = join(root, "missing", "pi-kit.sqlite");
  const destination = join(root, "snapshot.sqlite");
  assert.throws(() => snapshotSqliteDatabase(source, destination), /does not exist/);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(source), false);
});

test("version-6 notification databases migrate to version 8 preserving rows and adding dedupe indexes", (t) => {
  const root = tempRoot(t);
  const path = join(root, "v6.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, ref TEXT NULL, read_at TEXT NULL
    );
    CREATE INDEX notifications_read_created_idx ON notifications (read_at, created_at DESC);
    CREATE TABLE dream_locks (
      id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, owner_host TEXT NOT NULL,
      owner_pid INTEGER NOT NULL CHECK (owner_pid > 0), owner_starttime TEXT NULL, owner_boot_id TEXT NULL,
      child_pid INTEGER NULL CHECK (child_pid IS NULL OR child_pid > 0), child_starttime TEXT NULL,
      child_boot_id TEXT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    PRAGMA user_version = 6;
  `);
  legacy.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-v6", "2026-01-01T00:00:00.000Z", "warning", "dream", "V6 note", "Body", null, null);
  legacy.close();

  const migrated = openSqliteDatabase(path);
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  assert.deepEqual(
    migrated.prepare("SELECT id, title, dedupe_key FROM notifications WHERE id = ?").get("note-v6").id,
    "note-v6",
  );
  assert.equal(migrated.prepare("SELECT dedupe_key FROM notifications WHERE id = ?").get("note-v6").dedupe_key, null);
  const indexes = migrated.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(indexes.includes("notifications_dedupe_key_idx"));
  assert.ok(indexes.includes("notifications_created_id_idx"));
  migrated.close();

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 1);
  reopened.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-dedupe", "2026-01-02T00:00:00.000Z", "info", "test", "Dedupe", "Body", null, null, "dedupe:1");
  assert.throws(
    () => reopened.prepare(
      "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("note-duplicate", "2026-01-03T00:00:00.000Z", "info", "test", "Duplicate", "Body", null, null, "dedupe:1"),
    /UNIQUE constraint failed/,
  );
  reopened.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-null-a", "2026-01-04T00:00:00.000Z", "info", "test", "Null A", "Body", null, null, null);
  reopened.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-null-b", "2026-01-05T00:00:00.000Z", "info", "test", "Null B", "Body", null, null, null);
});

test("version-6 databases with an existing dedupe_key column migrate idempotently", (t) => {
  const root = tempRoot(t);
  const path = join(root, "v6-dedupe.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, ref TEXT NULL, read_at TEXT NULL, dedupe_key TEXT NULL
    );
    CREATE UNIQUE INDEX notifications_dedupe_key_idx ON notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;
    PRAGMA user_version = 6;
  `);
  legacy.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-pre", "2026-01-01T00:00:00.000Z", "info", "test", "Pre", "Body", null, null, "pre:1");
  legacy.close();

  const migrated = openSqliteDatabase(path);
  t.after(() => migrated.close());
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(migrated.prepare("SELECT dedupe_key FROM notifications WHERE id = ?").get("note-pre").dedupe_key, "pre:1");
  const indexes = migrated.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(indexes.includes("notifications_dedupe_key_idx"));
  assert.ok(indexes.includes("notifications_created_id_idx"));
});

test("version-3 job databases migrate to version 8 preserving chats, jobs, and notifications", (t) => {
  const root = tempRoot(t);
  const path = join(root, "v3.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, ref TEXT NULL, read_at TEXT NULL
    );
    CREATE INDEX notifications_read_created_idx ON notifications (read_at, created_at DESC);
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'interval', 'once')),
      schedule_value TEXT NOT NULL, message TEXT NOT NULL, chat_id TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_run_at TEXT NULL, next_run_at TEXT NULL
    );
    CREATE INDEX jobs_due_idx ON jobs (enabled, next_run_at);
    CREATE TABLE job_runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up')),
      scheduled_for TEXT NULL, started_at TEXT NOT NULL, finished_at TEXT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
      missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0), summary TEXT NOT NULL DEFAULT '', error TEXT NULL
    );
    CREATE INDEX job_runs_job_started_idx ON job_runs (job_id, started_at DESC);
    PRAGMA user_version = 3;
  `);
  legacy.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run("chat-v3", "V3 chat", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  legacy.prepare("INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("note-v3", "2026-01-01T00:00:00.000Z", "info", "test", "V3 note", "Body", null, null);
  legacy.close();

  const migrated = openSqliteDatabase(path);
  t.after(() => migrated.close());
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 1);
  assert.equal(migrated.prepare("SELECT dedupe_key FROM notifications WHERE id = ?").get("note-v3").dedupe_key, null);
  const notificationIndexes = migrated.prepare("PRAGMA index_list(notifications)").all().map((row) => row.name);
  assert.ok(notificationIndexes.includes("notifications_dedupe_key_idx"));
  assert.ok(notificationIndexes.includes("notifications_created_id_idx"));
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM job_runs").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM web_sessions").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM login_attempts").get().count, 0);
});


test("version-7 update databases migrate to version 8 preserving rows and defaulting kind to restart", (t) => {
  const root = tempRoot(t);
  const path = join(root, "v7.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE update_operations (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'running', 'succeeded', 'failed', 'interrupted', 'cancelled')),
      tunnel INTEGER NOT NULL CHECK (tunnel IN (0, 1)),
      package_root TEXT NOT NULL,
      chat_id TEXT NULL,
      session_id TEXT NULL,
      current_step TEXT NULL,
      runner_pid INTEGER NULL,
      runner_starttime TEXT NULL,
      runner_boot_id TEXT NULL,
      error_code TEXT NULL,
      error_message TEXT NULL,
      notice_delivery TEXT NULL CHECK (notice_delivery IS NULL OR notice_delivery IN ('delivered', 'chat_missing')),
      active_key TEXT NULL UNIQUE,
      created_at TEXT NOT NULL,
      started_at TEXT NULL,
      finished_at TEXT NULL
    );
    CREATE TABLE update_steps (
      operation_id TEXT NOT NULL,
      name TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled')),
      started_at TEXT NULL,
      finished_at TEXT NULL,
      exit_code INTEGER NULL,
      summary TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (operation_id, name)
    );
    PRAGMA user_version = 7;
  `);
  legacy.prepare(
    "INSERT INTO update_operations (id, status, tunnel, package_root, chat_id, session_id, current_step, runner_pid, runner_starttime, runner_boot_id, error_code, error_message, notice_delivery, active_key, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "old-op",
    "succeeded",
    1,
    "/pkg",
    "chat-1",
    "chat-1",
    null,
    10,
    "1",
    "boot",
    null,
    null,
    "delivered",
    null,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:05.000Z",
  );
  legacy.prepare(
    "INSERT INTO update_steps (operation_id, name, position, status, started_at, finished_at, exit_code, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("old-op", "refresh-links", 0, "succeeded", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", 0, "ok");
  legacy.close();

  const migrated = openSqliteDatabase(path);
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  const columns = migrated.prepare("PRAGMA table_info(update_operations)").all().map((row) => row.name);
  assert.deepEqual(columns.slice(-3), ["kind", "previous_revision", "current_revision"]);
  const row = migrated.prepare(
    "SELECT id, kind, previous_revision, current_revision FROM update_operations WHERE id = ?",
  ).get("old-op");
  assert.deepEqual({ ...row }, {
    id: "old-op",
    kind: "restart",
    previous_revision: null,
    current_revision: null,
  });
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM update_steps").get().count, 1);
  migrated.close();

  const reopened = openSqliteDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM update_operations").get().count, 1);
});
