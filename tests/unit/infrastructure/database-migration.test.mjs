import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import {
  legacyDatabasePath,
  legacyTasksArchiveDirectory,
  migrateDatabaseLocation,
} from "../../../dist/infrastructure/database-migration.js";
import { SystemProcessLiveness, writeEngineRecord } from "../../../dist/infrastructure/process-liveness.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-db-migration-"));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: userHome });
  return { root, home, paths };
}

function seedLegacyDatabase(home, options = {}) {
  const seedDirectory = mkdtempSync(join(tmpdir(), "pi-kit-db-migration-seed-"));
  const seed = join(seedDirectory, "seed.sqlite");
  const base = openSqliteDatabase(seed);
  base.close();
  const live = new DatabaseSync(seed);
  live.exec("PRAGMA journal_mode = WAL");
  live.exec("PRAGMA user_version = 8");
  if (options.tasksTable !== false) {
    live.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)");
    live.prepare("INSERT INTO tasks (id, title, status) VALUES (?, ?, ?)").run("task-1", "Legacy task", "open");
    live.prepare("INSERT INTO tasks (id, title, status) VALUES (?, ?, ?)").run("task-2", "Second task", "closed");
  }
  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-legacy", "Legacy chat", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  live.prepare(
    "INSERT INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("note-legacy", "2026-01-02T00:00:00.000Z", "warning", "dream", "Legacy note", "Body", null, null);
  live.prepare(
    "INSERT INTO update_operations (id, status, tunnel, package_root, chat_id, session_id, created_at, kind, previous_revision, current_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "11111111-1111-4111-8111-111111111111",
    "scheduled",
    0,
    "/pkg",
    "chat-legacy",
    "chat-legacy",
    "2026-01-03T00:00:00.000Z",
    "update",
    "rev-old",
    null,
  );
  assert.ok(existsSync(`${seed}-wal`), "seed fixture must keep rows in an active WAL");
  const legacyDirectory = join(home, "tasks");
  mkdirSync(legacyDirectory, { recursive: true, mode: 0o700 });
  const legacy = join(legacyDirectory, "pi-kit.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${seed}${suffix}`)) copyFileSync(`${seed}${suffix}`, `${legacy}${suffix}`);
  }
  live.close();
  rmSync(seedDirectory, { recursive: true, force: true });
  return legacy;
}

test("fresh installs and existing state databases are migration no-ops", (t) => {
  const { home, paths } = fixture(t);
  migrateDatabaseLocation(paths, { engineRunning: () => true });
  assert.equal(existsSync(join(home, "state")), false);
  assert.equal(existsSync(join(home, "tasks")), false);

  mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
  const database = openSqliteDatabase(paths.databaseFile);
  database.exec("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('chat-state', 'State chat', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  database.close();
  mkdirSync(join(home, "tasks"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "tasks", "unknown.txt"), "keep\n");
  migrateDatabaseLocation(paths, { engineRunning: () => true });
  assert.equal(existsSync(legacyDatabasePath(paths)), false);
  assert.equal(readFileSync(join(home, "tasks", "unknown.txt"), "utf8"), "keep\n");
  const reopened = openSqliteDatabase(paths.databaseFile);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
});

test("migrates an active-WAL legacy database without losing rows and archives legacy state", (t) => {
  const { home, paths } = fixture(t);
  const legacy = seedLegacyDatabase(home);
  const legacyInode = statSync(legacy).ino;
  mkdirSync(join(home, "tasks", "issue-only"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "tasks", "issue-only", "issue.json"), "{}\n");
  mkdirSync(join(home, "tasks", "with-task"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "tasks", "with-task", "issue.json"), "{}\n");
  writeFileSync(join(home, "tasks", "with-task", "task.json"), "{}\n");
  mkdirSync(join(home, "tasks", "unknown-dir"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "tasks", "unknown-dir", "note.txt"), "keep\n");

  migrateDatabaseLocation(paths, { engineRunning: () => false });

  assert.equal(existsSync(legacy), false);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert.equal(existsSync(`${legacy}${suffix}`), false, `legacy ${suffix} sidecar must be removed`);
  }
  assert.equal(existsSync(paths.databaseFile), true);
  assert.equal(statSync(paths.databaseFile).ino, legacyInode, "migration must atomically rename the main file");
  assert.equal(statSync(paths.databaseFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "state")).mode & 0o777, 0o700);

  const archiveRoot = legacyTasksArchiveDirectory(paths);
  assert.equal(statSync(archiveRoot).mode & 0o777, 0o700);
  assert.equal(existsSync(join(home, "tasks", "issue-only")), false);
  assert.equal(readFileSync(join(archiveRoot, "issue-only", "issue.json"), "utf8"), "{}\n");
  assert.equal(existsSync(join(home, "tasks", "with-task", "task.json")), true);
  assert.equal(existsSync(join(home, "tasks", "unknown-dir", "note.txt")), true);
  assert.deepEqual(JSON.parse(readFileSync(join(archiveRoot, "tasks-table.json"), "utf8")), [
    { id: "task-1", title: "Legacy task", status: "open" },
    { id: "task-2", title: "Second task", status: "closed" },
  ]);
  assert.equal(statSync(join(archiveRoot, "tasks-table.json")).mode & 0o777, 0o600);

  const database = new DatabaseSync(paths.databaseFile);
  try {
    assert.equal(database.prepare("PRAGMA user_version").get().user_version, 9);
    assert.deepEqual(
      database.prepare("SELECT id, title FROM chats ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "chat-legacy", title: "Legacy chat" }],
    );
    assert.deepEqual(
      database.prepare("SELECT id, source, title FROM notifications ORDER BY id").all()
        .map((row) => ({ ...row })),
      [{ id: "note-legacy", source: "dream", title: "Legacy note" }],
    );
    assert.deepEqual(
      database.prepare("SELECT id, kind, status, previous_revision FROM update_operations ORDER BY id").all()
        .map((row) => ({ ...row })),
      [{
        id: "11111111-1111-4111-8111-111111111111",
        kind: "update",
        status: "scheduled",
        previous_revision: "rev-old",
      }],
    );
    const tasksTable = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'",
    ).get();
    assert.equal(tasksTable, undefined, "legacy tasks table must be dropped after archiving");
  } finally {
    database.close();
  }
  migrateDatabaseLocation(paths, { engineRunning: () => false });
});

test("cleans leftover legacy sidecars after the atomic move", (t) => {
  const { home, paths } = fixture(t);
  const legacy = seedLegacyDatabase(home, { tasksTable: false });
  writeFileSync(`${legacy}-journal`, "");
  const inode = statSync(legacy).ino;
  migrateDatabaseLocation(paths, { engineRunning: () => false });
  assert.equal(existsSync(paths.databaseFile), true);
  assert.equal(statSync(paths.databaseFile).ino, inode);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert.equal(existsSync(`${legacy}${suffix}`), false, `legacy ${suffix} sidecar must be removed`);
  }
  assert.equal(existsSync(legacyTasksArchiveDirectory(paths)), false);
});

test("rejects ambiguous or unsafe migration states with typed errors", (t) => {
  const { home, paths } = fixture(t);
  writeFileSync(join(home, "state"), "not a directory\n");
  assert.throws(
    () => migrateDatabaseLocation(paths, { engineRunning: () => false }),
    (error) => error instanceof AppError && error.code === "database_migration_state_invalid",
  );
  rmSync(join(home, "state"));

  const legacy = seedLegacyDatabase(home);
  mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
  const stateDatabase = openSqliteDatabase(paths.databaseFile);
  stateDatabase.close();
  assert.throws(
    () => migrateDatabaseLocation(paths, { engineRunning: () => false }),
    (error) => error instanceof AppError && error.code === "database_migration_conflict",
  );
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(paths.databaseFile), true);

  rmSync(paths.databaseFile);
  const liveness = new SystemProcessLiveness();
  writeEngineRecord(paths, {
    version: 1,
    pid: process.pid,
    bootId: liveness.currentBootId() ?? "boot",
    starttime: liveness.selfStarttime() ?? "start",
    startedAt: "2026-01-01T00:00:00.000Z",
  });
  assert.throws(
    () => migrateDatabaseLocation(paths),
    (error) => (
      error instanceof AppError
      && error.code === "database_migration_requires_engine_stopped"
      && /restart the host/i.test(error.message)
    ),
  );
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(paths.databaseFile), false);
});

test("legacy task rows are not archived when the legacy database has no tasks table", (t) => {
  const { home, paths } = fixture(t);
  seedLegacyDatabase(home, { tasksTable: false });
  migrateDatabaseLocation(paths, { engineRunning: () => false });
  assert.equal(existsSync(paths.databaseFile), true);
  const archiveRoot = legacyTasksArchiveDirectory(paths);
  if (existsSync(archiveRoot)) {
    assert.deepEqual(readdirSync(archiveRoot), []);
  }
});

async function waitForHealth(url, stderr) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) return;
    } catch {
      // Engine is still starting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Timed out waiting for engine health: ${stderr()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test(
  "serve startup migrates a legacy database while systemd already reports the unit active",
  { timeout: 30_000 },
  async (t) => {
    const { root, home, paths } = fixture(t);
    const legacy = seedLegacyDatabase(home);
    mkdirSync(join(paths.userHome, ".config", "systemd", "user"), { recursive: true, mode: 0o700 });
    writeFileSync(paths.serviceFile, "[Unit]\n");
    const binDirectory = join(root, "bin");
    mkdirSync(binDirectory, { recursive: true });
    const systemctl = join(binDirectory, "systemctl");
    writeFileSync(
      systemctl,
      "#!/bin/sh\nif [ \"$1\" = \"--user\" ] && [ \"$2\" = \"is-active\" ]; then\n  echo active\n  exit 0\nfi\nexit 1\n",
    );
    chmodSync(systemctl, 0o755);
    const port = 29_000 + Math.floor(Math.random() * 900);
    const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: paths.userHome,
        PI_KIT_HOME: home,
        PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
        PI_KIT_ENGINE_BIND: "127.0.0.1",
        PI_KIT_ENGINE_PORT: String(port),
        PI_KIT_ENGINE_TOKEN: "e".repeat(64),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    t.after(async () => { await stopChild(child); });
    try {
      await waitForHealth(`http://127.0.0.1:${port}`, () => stderr);
      assert.equal(existsSync(legacy), false);
      assert.equal(existsSync(paths.databaseFile), true);
      const database = new DatabaseSync(paths.databaseFile);
      try {
        assert.deepEqual(
          database.prepare("SELECT id, title FROM chats ORDER BY id").all().map((row) => ({ ...row })),
          [{ id: "chat-legacy", title: "Legacy chat" }],
        );
      } finally {
        database.close();
      }
    } finally {
      await stopChild(child);
    }
  },
);
