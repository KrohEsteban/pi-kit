import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import { CODE_UPDATE_STEPS, RESTART_STEPS } from "../../../dist/domain/update.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";

function openRepository(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-update-repository-"));
  const path = join(directory, "state.sqlite");
  const repository = new UpdateRepository(path);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { repository, path, directory };
}

function scheduledInput(operationId, overrides = {}) {
  return {
    operationId,
    tunnel: true,
    packageRoot: "/pkg",
    chatId: "chat-1",
    sessionId: "chat-1",
    createdAt: "2026-12-14T12:00:00.000Z",
    ...overrides,
  };
}

test("fresh update databases migrate to version 6 with the update and notice tables", (t) => {
  const { repository, path } = openRepository(t);
  const database = new DatabaseSync(path);
  t.after(() => database.close());
  assert.equal(database.prepare("PRAGMA user_version").get().user_version, 8);
  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  for (const name of ["update_operations", "update_steps", "chat_notices"]) {
    assert.ok(tables.includes(name), name);
  }
  assert.equal(repository.latestOperation(), null);
  assert.deepEqual(repository.listInFlight(), []);
});

test("v4 databases preserve chats, notifications, jobs, runs, sessions, and login attempts on upgrade", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-update-v4-"));
  const path = join(directory, "state.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const v4 = new DatabaseSync(path);
  v4.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, ref TEXT NULL, read_at TEXT NULL
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'interval', 'once')),
      schedule_value TEXT NOT NULL, message TEXT NOT NULL, chat_id TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_run_at TEXT NULL, next_run_at TEXT NULL
    );
    CREATE TABLE job_runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up')),
      scheduled_for TEXT NULL, started_at TEXT NOT NULL, finished_at TEXT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
      missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0), summary TEXT NOT NULL DEFAULT '', error TEXT NULL
    );
    CREATE TABLE web_sessions (id_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE login_attempts (key_hash TEXT NOT NULL, attempted_at INTEGER NOT NULL);
    PRAGMA user_version = 4;
  `);
  v4.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "chat-old",
    "Old chat",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  v4.prepare("INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "note-old",
    "2026-01-01T00:00:00.000Z",
    "info",
    "test",
    "Old note",
    "Body",
    null,
    null,
  );
  v4.prepare("INSERT INTO jobs (id, name, schedule_kind, schedule_value, message, chat_id, enabled, created_at, updated_at, last_run_at, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "job-old",
    "Old job",
    "once",
    "2026-01-02T00:00:00.000Z",
    "Message",
    "chat-old",
    1,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
    null,
    "2026-01-02T00:00:00.000Z",
  );
  v4.prepare("INSERT INTO job_runs (id, job_id, trigger, scheduled_for, started_at, finished_at, status, missed_count, summary, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "run-old",
    "job-old",
    "scheduled",
    "2026-01-02T00:00:00.000Z",
    "2026-01-02T00:00:00.000Z",
    null,
    "running",
    0,
    "",
    null,
  );
  v4.prepare("INSERT INTO web_sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)").run("hash", 1, 2);
  v4.prepare("INSERT INTO login_attempts (key_hash, attempted_at) VALUES (?, ?)").run("client", 3);
  v4.close();

  const repository = new UpdateRepository(path);
  t.after(() => repository.close());
  const migrated = new DatabaseSync(path);
  t.after(() => migrated.close());
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 8);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM job_runs").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM web_sessions").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM login_attempts").get().count, 1);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM update_operations").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM update_steps").get().count, 0);
  assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM chat_notices").get().count, 0);
});

test("scheduled operations enforce single-flight through active_key and seed pending steps", (t) => {
  const { repository, path } = openRepository(t);
  const firstId = "11111111-1111-4111-8111-111111111111";
  repository.insertScheduled(scheduledInput(firstId));
  const first = repository.findById(firstId);
  assert.equal(first.status, "scheduled");
  assert.equal(first.tunnel, true);
  assert.equal(first.chatId, "chat-1");
  assert.equal(first.sessionId, "chat-1");
  assert.equal(first.activeKey, "update");
  assert.equal(first.noticeDelivery, null);
  assert.deepEqual(
    repository.listSteps(firstId).map((step) => [step.name, step.position, step.status]),
    RESTART_STEPS.map((name, position) => [name, position, "pending"]),
  );

  assert.throws(
    () => repository.insertScheduled(scheduledInput("22222222-2222-4222-8222-222222222222")),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "update_in_progress");
      assert.equal(error.httpStatus, 409);
      assert.match(error.message, new RegExp(firstId));
      return true;
    },
  );
  assert.equal(repository.listInFlight().length, 1);

  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  assert.throws(
    () => raw.prepare(
      "INSERT INTO update_operations (id, status, tunnel, package_root, chat_id, session_id, current_step, runner_pid, runner_starttime, runner_boot_id, error_code, error_message, notice_delivery, active_key, created_at, started_at, finished_at) VALUES ('third', 'scheduled', 0, '/pkg', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'update', '2026-12-14T12:00:00.000Z', NULL, NULL)",
    ).run(),
    /UNIQUE constraint failed/,
  );
});

test("operation and step lifecycle persists bounded state and releases single-flight on finalize", (t) => {
  const { repository } = openRepository(t);
  const operationId = "11111111-1111-4111-8111-111111111111";
  repository.insertScheduled(scheduledInput(operationId));
  assert.equal(
    repository.markRunning(operationId, { pid: 1234, starttime: "99", bootId: "boot-a" }, "2026-12-14T12:00:01.000Z"),
    true,
  );
  assert.equal(repository.markRunning(operationId, { pid: 1, starttime: "1", bootId: "boot" }, "2026-12-14T12:00:02.000Z"), false);
  repository.setCurrentStep(operationId, "refresh-links");
  repository.startStep(operationId, "refresh-links", "2026-12-14T12:00:01.000Z");
  repository.finishStep(operationId, "refresh-links", {
    status: "succeeded",
    finishedAt: "2026-12-14T12:00:02.000Z",
    exitCode: 0,
    summary: "Refreshed",
  });
  repository.skipPendingSteps(operationId, "2026-12-14T12:00:03.000Z", "Skipped after compose failed");
  repository.finishOperation(operationId, {
    status: "failed",
    errorCode: "compose_start_failed",
    errorMessage: "docker failed",
    finishedAt: "2026-12-14T12:00:03.000Z",
  });
  const finished = repository.findById(operationId);
  assert.equal(finished.status, "failed");
  assert.equal(finished.errorCode, "compose_start_failed");
  assert.equal(finished.errorMessage, "docker failed");
  assert.equal(finished.activeKey, null);
  assert.equal(finished.currentStep, null);
  assert.equal(finished.runnerPid, 1234);
  assert.equal(finished.runnerStarttime, "99");
  assert.equal(finished.runnerBootId, "boot-a");
  assert.deepEqual(
    repository.listSteps(operationId).map((step) => [step.name, step.status, step.exitCode, step.summary]),
    [
      ["refresh-links", "succeeded", 0, "Refreshed"],
      ["compose-up", "skipped", null, "Skipped after compose failed"],
      ["restart-engine", "skipped", null, "Skipped after compose failed"],
      ["verify", "skipped", null, "Skipped after compose failed"],
    ],
  );

  const secondId = "22222222-2222-4222-8222-222222222222";
  repository.insertScheduled(scheduledInput(secondId, { createdAt: "2026-12-14T12:01:00.000Z" }));
  assert.equal(repository.markRunning(secondId, { pid: 2, starttime: "2", bootId: "boot" }, "2026-12-14T12:01:01.000Z"), true);
  repository.startStep(secondId, "refresh-links", "2026-12-14T12:01:01.000Z");
  repository.skipRunningAndPendingSteps(secondId, "2026-12-14T12:01:02.000Z", "Interrupted");
  repository.finishOperation(secondId, {
    status: "interrupted",
    errorCode: "update_interrupted",
    errorMessage: "Interrupted",
    finishedAt: "2026-12-14T12:01:02.000Z",
  });
  assert.ok(repository.listSteps(secondId).every((step) => step.status === "skipped"));
  assert.equal(repository.latestOperation().operation.id, secondId);
  assert.equal(repository.latestOperation().operation.status, "interrupted");
});

test("pending delivery queries return terminal operations oldest first, respect limits, and clear after marking", (t) => {
  const { repository } = openRepository(t);
  const rows = [
    ["11111111-1111-4111-8111-111111111111", "2026-12-14T12:00:00.000Z", "2026-12-14T12:00:05.000Z"],
    ["22222222-2222-4222-8222-222222222222", "2026-12-14T12:01:00.000Z", "2026-12-14T12:01:02.000Z"],
    ["33333333-3333-4333-8333-333333333333", "2026-12-14T12:02:00.000Z", "2026-12-14T12:02:09.000Z"],
  ];
  for (const [id, createdAt, finishedAt] of rows) {
    repository.insertScheduled(scheduledInput(id, { createdAt }));
    repository.markRunning(id, { pid: 1, starttime: "1", bootId: "boot" }, createdAt);
    repository.finishOperation(id, {
      status: "succeeded",
      errorCode: null,
      errorMessage: null,
      finishedAt,
    });
  }
  repository.insertScheduled(scheduledInput("44444444-4444-4444-8444-444444444444", {
    chatId: null,
    createdAt: "2026-12-14T12:03:00.000Z",
  }));
  repository.markRunning("44444444-4444-4444-8444-444444444444", { pid: 1, starttime: "1", bootId: "boot" }, "2026-12-14T12:03:00.000Z");
  repository.finishOperation("44444444-4444-4444-8444-444444444444", {
    status: "failed",
    errorCode: "x",
    errorMessage: "x",
    finishedAt: "2026-12-14T12:00:01.000Z",
  });

  assert.deepEqual(
    repository.listPendingDelivery(10).map((row) => row.id),
    [
      "44444444-4444-4444-8444-444444444444",
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ],
  );
  assert.equal(repository.listPendingDelivery(2).length, 2);
  repository.markNoticeDelivery("22222222-2222-4222-8222-222222222222", "delivered");
  assert.equal(repository.listPendingDelivery(10)[0].id, "44444444-4444-4444-8444-444444444444");
  repository.markNoticeDelivery("11111111-1111-4111-8111-111111111111", "chat_missing");
  assert.equal(repository.findById("11111111-1111-4111-8111-111111111111").noticeDelivery, "chat_missing");
});


test("update operations seed the eight code update steps, persist revisions, and share single-flight with restarts", (t) => {
  const { repository } = openRepository(t);
  const updateId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  repository.insertScheduled(scheduledInput(updateId, { kind: "update", createdAt: "2026-12-14T12:00:00.000Z" }));
  const operation = repository.findById(updateId);
  assert.equal(operation.kind, "update");
  assert.equal(operation.previousRevision, null);
  assert.equal(operation.currentRevision, null);
  assert.equal(operation.activeKey, "update");
  assert.deepEqual(
    repository.listSteps(updateId).map((step) => [step.name, step.position, step.status]),
    CODE_UPDATE_STEPS.map((name, position) => [name, position, "pending"]),
  );
  repository.setRevisions(updateId, { previousRevision: "old-sha", currentRevision: null });
  assert.equal(repository.findById(updateId).previousRevision, "old-sha");
  assert.equal(repository.findById(updateId).currentRevision, null);
  repository.setRevisions(updateId, { previousRevision: "old-sha", currentRevision: "new-sha" });
  assert.equal(repository.findById(updateId).previousRevision, "old-sha");
  assert.equal(repository.findById(updateId).currentRevision, "new-sha");

  assert.throws(
    () => repository.insertScheduled(scheduledInput("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")),
    (error) => error instanceof AppError && error.code === "update_in_progress" && error.httpStatus === 409,
  );
  repository.markRunning(updateId, { pid: 1, starttime: "1", bootId: "boot" }, "2026-12-14T12:00:01.000Z");
  repository.finishOperation(updateId, {
    status: "failed",
    errorCode: "package_update_failed",
    errorMessage: "failed",
    finishedAt: "2026-12-14T12:00:02.000Z",
  });
  assert.equal(repository.findById(updateId).activeKey, null);
  assert.equal(repository.findById(updateId).kind, "update");
  assert.equal(repository.findById(updateId).previousRevision, "old-sha");
  assert.equal(repository.findById(updateId).currentRevision, "new-sha");

  const restartId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  repository.insertScheduled(scheduledInput(restartId, { createdAt: "2026-12-14T12:01:00.000Z" }));
  assert.equal(repository.findById(restartId).kind, "restart");
  assert.throws(
    () => repository.insertScheduled(scheduledInput("dddddddd-dddd-4ddd-8ddd-dddddddddddd", { kind: "update" })),
    (error) => error instanceof AppError && error.code === "update_in_progress",
  );
});

test("legacy operations without explicit kind default to restart on read and keep four steps", (t) => {
  const { repository } = openRepository(t);
  const operationId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  repository.insertScheduled(scheduledInput(operationId));
  assert.equal(repository.findById(operationId).kind, "restart");
  assert.deepEqual(repository.listSteps(operationId).map((step) => step.name), [...RESTART_STEPS]);
});
