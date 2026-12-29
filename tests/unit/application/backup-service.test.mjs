import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BackupService } from "../../../dist/application/backup-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "", stderr: "" };
  skipWrite = false;
  onRun = undefined;

  async run(command, args, timeoutMs, options) {
    const call = { command, args, timeoutMs, options };
    this.calls.push(call);
    if (this.onRun !== undefined) await this.onRun(call);
    if (this.result.code === 0 && !this.skipWrite) writeFileSync(args[1], "tarball\n");
    return this.result;
  }
}

function assertArchiveTemp(path, target) {
  assert.notEqual(path, target);
  assert.equal(dirname(path), dirname(target));
  const name = basename(path);
  assert.ok(name.startsWith(`.pi-kit-backup-${process.pid}-`), `unexpected temp name ${name}`);
  assert.match(name, /^\.pi-kit-backup-\d+-[0-9a-f-]+\.tmp$/);
}

function archiveTemps(directory) {
  try {
    return readdirSync(directory).filter((name) => name.startsWith(".pi-kit-backup-") && name.endsWith(".tmp"));
  } catch {
    return [];
  }
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-backup-test-"));
  const home = join(root, options.homeName ?? "home");
  const userHome = join(root, "user-home");
  const ambientHome = join(root, "ambient-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  mkdirSync(ambientHome, { recursive: true, mode: 0o700 });
  const previousHome = process.env.HOME;
  process.env.HOME = ambientHome;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: userHome });
  const runner = new FakeRunner();
  const service = new BackupService(
    paths,
    runner,
    () => new Date("2026-12-14T12:00:00.000Z"),
    options.cleanupStaging,
    options.notifications,
  );
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, userHome, ambientHome, paths, runner, service };
}

test("creates a tar.gz from a staged PI_KIT_HOME with an explicit or default destination", async (t) => {
  const { root, userHome, ambientHome, runner, service } = fixture(t);
  const target = join(root, "backups", "state.tar.gz");
  assert.equal(service.destinationPath(target), target);
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  assert.equal(readFileSync(target, "utf8"), "tarball\n");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.ok(existsSync(target));
  assert.deepEqual(archiveTemps(dirname(target)), []);
  const call = runner.calls[0];
  assert.equal(call.command, "tar");
  assert.equal(call.timeoutMs, 300_000);
  assert.equal(call.args[0], "-czf");
  assertArchiveTemp(call.args[1], target);
  assert.equal(call.args[2], "-C");
  assert.equal(call.args[4], "home");
  assert.match(call.args[3], /pi-kit-backup-/);
  assert.equal(existsSync(call.args[3]), false, "staging root is removed after success");

  const defaults = await service.create();
  const expectedDefault = join(
    userHome,
    "pi-kit-backups",
    "pi-kit-2026-12-14T12-00-00-000Z.tar.gz",
  );
  assert.equal(defaults.path, expectedDefault);
  assert.equal(defaults.bytes, 8);
  assert.ok(existsSync(expectedDefault));
  assert.equal(statSync(expectedDefault).mode & 0o777, 0o600);
  assert.equal(existsSync(join(ambientHome, "pi-kit-backups")), false);
  assert.deepEqual(archiveTemps(dirname(expectedDefault)), []);
  assert.equal(runner.calls.length, 2);
  assertArchiveTemp(runner.calls[1].args[1], expectedDefault);
  assert.equal(existsSync(runner.calls[1].args[3]), false);
});

test("rejects destinations inside PI_KIT_HOME and propagates tar failures after cleanup", async (t) => {
  const { home, root, runner, service } = fixture(t);
  await assert.rejects(() => service.create(join(home, "backup.tar.gz")), /outside PI_KIT_HOME/);
  assert.throws(
    () => service.destinationPath(join(home, "backup.tar.gz")),
    (error) => error.code === "invalid_backup_path" && error.httpStatus === 400,
  );
  for (const invalid of ["", "   ", "x".repeat(4097), "bad\0path"]) {
    assert.throws(
      () => service.destinationPath(invalid),
      (error) => error.code === "invalid_backup_path" && error.httpStatus === 400,
    );
  }
  assert.equal(runner.calls.length, 0);
  runner.result = { code: 2, stdout: "", stderr: "tar failed\n" };
  const failingTarget = join(root, "x.tar.gz");
  await assert.rejects(() => service.create(failingTarget), /tar failed/);
  assert.equal(runner.calls.length, 1);
  assertArchiveTemp(runner.calls[0].args[1], failingTarget);
  assert.equal(existsSync(runner.calls[0].args[3]), false, "staging root is removed after failure");
  assert.equal(existsSync(failingTarget), false);
  assert.deepEqual(archiveTemps(dirname(failingTarget)), []);
});

test("trims surrounding whitespace from explicit destinations once", async (t) => {
  const { root, home, runner, service } = fixture(t);
  const target = join(root, "backups", "trimmed.tar.gz");
  assert.equal(service.destinationPath(`  ${target}\t`), target);
  assert.throws(
    () => service.destinationPath(`  ${home}/backup.tar.gz  `),
    (error) => error.code === "invalid_backup_path" && error.httpStatus === 400,
  );
  const result = await service.create(` ${target} `);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  const call = runner.calls[0];
  assert.equal(call.args[0], "-czf");
  assertArchiveTemp(call.args[1], target);
  assert.equal(call.args[2], "-C");
  assert.equal(call.args[4], "home");
  assert.equal(existsSync(call.args[3]), false);
  assert.deepEqual(archiveTemps(dirname(target)), []);
  assert.ok(existsSync(target));
});

test("forwards an abort signal to tar and rejects a pre-aborted signal before staging", async (t) => {
  const { root, runner, service } = fixture(t);
  const controller = new AbortController();
  const signaledTarget = join(root, "signal.tar.gz");
  await service.create(signaledTarget, { signal: controller.signal });
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].options.signal, controller.signal);
  assert.ok(existsSync(signaledTarget));
  assert.deepEqual(archiveTemps(dirname(signaledTarget)), []);

  const aborted = new AbortController();
  aborted.abort();
  const target = join(root, "aborted.tar.gz");
  await assert.rejects(() => service.create(target, { signal: aborted.signal }), /Command aborted/);
  assert.equal(runner.calls.length, 1);
  assert.equal(existsSync(target), false);
  assert.deepEqual(archiveTemps(dirname(target)), []);
});

test("removes staging and propagates Command aborted when the runner aborts", async (t) => {
  const { root, home, runner, service } = fixture(t);
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  let stagingRoot;
  runner.onRun = async ({ args }) => {
    stagingRoot = args[3];
    assert.ok(existsSync(stagingRoot));
    assert.ok(existsSync(join(stagingRoot, "home", "memory", "keep.md")));
    throw new Error("Command aborted");
  };
  const target = join(root, "runner-aborted.tar.gz");
  await assert.rejects(
    () => service.create(target, { signal: new AbortController().signal }),
    /Command aborted/,
  );
  assert.ok(stagingRoot !== undefined);
  assert.equal(existsSync(stagingRoot), false, "staging root is removed after abort");
  assert.equal(existsSync(target), false);
  assert.deepEqual(archiveTemps(dirname(target)), []);
});

test("preserves relative symlink targets when staging", async (t) => {
  const { root, home, runner, service } = fixture(t);
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  symlinkSync("memory/keep.md", join(home, "latest.md"));
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "home");
    const stagedLink = join(stagedHome, "latest.md");
    assert.equal(lstatSync(stagedLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(stagedLink), "memory/keep.md");
    assert.equal(readFileSync(stagedLink, "utf8"), "keep\n");
  };
  const result = await service.create(join(root, "symlink.tar.gz"));
  assert.equal(result.bytes, 8);
  assert.ok(stagedHome !== undefined);
});

test("stages a WAL snapshot and excludes sidecars and temp files", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "uploads", "chat-1"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  const live = openSqliteDatabase(paths.databaseFile);
  t.after(() => live.close());
  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-live", "Live chat", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  writeFileSync(join(home, ".env"), "SECRET=1\n", { mode: 0o600 });
  writeFileSync(join(home, "sessions", "session.jsonl"), "{}\n");
  writeFileSync(join(home, "uploads", "chat-1", "note.txt"), "upload\n");
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  writeFileSync(join(home, "memory", "partial.tmp"), "temp\n");
  assert.ok(existsSync(`${paths.databaseFile}-wal`));
  assert.ok(existsSync(`${paths.databaseFile}-shm`));

  const target = join(root, "backups", "state.tar.gz");
  let stagingRoot;
  runner.onRun = async ({ args }) => {
    stagingRoot = args[3];
    const stagedHome = join(stagingRoot, "home");
    assert.ok(existsSync(stagingRoot));
    assert.equal(statSync(stagingRoot).mode & 0o777, 0o700);
    const snapshot = join(stagedHome, "state", "pi-kit.sqlite");
    assert.ok(existsSync(snapshot));
    assert.equal(statSync(snapshot).mode & 0o777, 0o600);
    assert.equal(statSync(join(stagedHome, "state")).mode & 0o777, 0o700);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      assert.equal(existsSync(`${snapshot}${suffix}`), false);
    }
    assert.equal(readFileSync(join(stagedHome, ".env"), "utf8"), "SECRET=1\n");
    assert.equal(readFileSync(join(stagedHome, "sessions", "session.jsonl"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(stagedHome, "uploads", "chat-1", "note.txt"), "utf8"), "upload\n");
    assert.equal(readFileSync(join(stagedHome, "memory", "keep.md"), "utf8"), "keep\n");
    assert.equal(existsSync(join(stagedHome, "memory", "partial.tmp")), false);
    const snapshotDatabase = new DatabaseSync(snapshot);
    try {
      assert.equal(snapshotDatabase.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(
        snapshotDatabase.prepare("SELECT id, title FROM chats ORDER BY id").all().map((row) => ({ ...row })),
        [{ id: "chat-live", title: "Live chat" }],
      );
    } finally {
      snapshotDatabase.close();
    }
  };
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  assert.ok(stagingRoot);
  assert.equal(existsSync(stagingRoot), false);
  assert.ok(existsSync(`${paths.databaseFile}-wal`));
  assert.equal(live.prepare("SELECT COUNT(*) AS count FROM chats").get().count, 1);
});

test("includes chat-scoped task store files under tasks/<chatId>/<taskId>/ in backup staging without sidecar exclusions", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  mkdirSync(paths.tasksDirectory, { recursive: true, mode: 0o700 });
  const taskDirectory = join(
    paths.tasksDirectory,
    "chat-a",
    "11111111-1111-4111-8111-111111111111",
  );
  mkdirSync(taskDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(taskDirectory, "task.json"), "{\"version\":2}\n", { mode: 0o600 });
  writeFileSync(join(taskDirectory, "brief.md"), "# Brief\n", { mode: 0o600 });
  let stagedTaskDirectory;
  runner.onRun = ({ args }) => {
    stagedTaskDirectory = join(
      args[3],
      "home",
      "tasks",
      "chat-a",
      "11111111-1111-4111-8111-111111111111",
    );
    assert.equal(readFileSync(join(stagedTaskDirectory, "task.json"), "utf8"), "{\"version\":2}\n");
    assert.equal(readFileSync(join(stagedTaskDirectory, "brief.md"), "utf8"), "# Brief\n");
  };
  const target = join(root, "tasks-backup.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.ok(stagedTaskDirectory !== undefined);
  assert.equal(
    existsSync(join(home, "tasks", "chat-a", "11111111-1111-4111-8111-111111111111", "task.json")),
    true,
  );
});

test("excludes SQLite sidecars, journal, and temp files from the staged tree", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    writeFileSync(`${paths.databaseFile}${suffix}`, "sidecar\n");
  }
  writeFileSync(join(home, "state", "pi-kit.sqlite.tmp"), "temp\n");
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "home");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      assert.equal(existsSync(`${join(stagedHome, "state", "pi-kit.sqlite")}${suffix}`), false);
    }
    assert.equal(existsSync(join(stagedHome, "state", "pi-kit.sqlite.tmp")), false);
    assert.ok(existsSync(join(stagedHome, "state")));
  };
  const target = join(root, "sidecars.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.ok(stagedHome !== undefined);
});

test("maps staging failures to backup_failed and removes the staging directory", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  const privateTmp = join(root, "isolated-tmp");
  mkdirSync(privateTmp, { mode: 0o700 });
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
  writeFileSync(paths.databaseFile, "not a sqlite database\n");
  await assert.rejects(
    () => service.create(join(root, "broken.tar.gz")),
    (error) => error.code === "backup_failed" && error.httpStatus === 500,
  );
  assert.equal(runner.calls.length, 0);
  assert.deepEqual(readdirSync(privateTmp), []);
  assert.equal(existsSync(join(root, "broken.tar.gz")), false);
  assert.deepEqual(archiveTemps(root), []);
});

test("maps a conflicting state database path to backup_failed", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  mkdirSync(paths.databaseFile, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "state", "keep.txt"), "keep\n");

  await assert.rejects(
    () => service.create(join(root, "install-failure.tar.gz")),
    (error) => (
      error.code === "backup_failed"
      && error.httpStatus === 500
      && /Failed to stage backup/.test(error.message)
    ),
  );
  assert.equal(runner.calls.length, 0);
  assert.equal(existsSync(join(root, "install-failure.tar.gz")), false);
  assert.deepEqual(archiveTemps(root), []);
});

test("does not filter out a PI_KIT_HOME whose basename ends in .tmp", async (t) => {
  const { root, home, runner, service } = fixture(t, { homeName: "home.tmp" });
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  writeFileSync(join(home, "memory", "partial.tmp"), "temp\n");
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "home.tmp");
    assert.ok(existsSync(stagedHome));
    assert.equal(readFileSync(join(stagedHome, "memory", "keep.md"), "utf8"), "keep\n");
    assert.equal(existsSync(join(stagedHome, "memory", "partial.tmp")), false);
  };

  const target = join(root, "home-tmp.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(runner.calls[0].args[4], "home.tmp");
  assert.ok(stagedHome !== undefined);
});

test("logs staging cleanup failures without masking the primary error", async (t) => {
  const { root, runner, service } = fixture(t, {
    cleanupStaging: () => {
      throw new Error("staging cleanup failed");
    },
  });
  runner.result = { code: 2, stdout: "", stderr: "tar failed\n" };
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });

  await assert.rejects(
    () => service.create(join(root, "cleanup-failure.tar.gz")),
    (error) => error.code === "backup_failed" && /tar failed/.test(error.message),
  );
  const stagingRoot = runner.calls[0].args[3];
  t.after(() => rmSync(stagingRoot, { recursive: true, force: true }));
  const cleanupLog = logs.find((line) => line.includes("backup_staging_cleanup_failed"));
  assert.ok(cleanupLog, "cleanup failure must be logged");
  const entry = JSON.parse(cleanupLog);
  assert.equal(entry.level, "error");
  assert.equal(entry.code, "backup_staging_cleanup_failed");
  assert.equal(entry.message, "staging cleanup failed");
  assert.deepEqual(archiveTemps(root), []);
});

test("rejects a default destination whose runtime userHome is inside PI_KIT_HOME", async (t) => {
  const notifications = fakePublisher();
  const { home, paths, runner } = fixture(t, { notifications });
  const service = new BackupService(
    { ...paths, userHome: join(home, "user-home") },
    runner,
    () => new Date("2026-12-14T12:00:00.000Z"),
    undefined,
    notifications,
  );
  assert.throws(
    () => service.destinationPath(),
    (error) => (
      error.code === "invalid_backup_path"
      && error.httpStatus === 400
      && /outside PI_KIT_HOME/.test(error.message)
    ),
  );
  await assert.rejects(
    () => service.create(),
    (error) => error.code === "invalid_backup_path" && error.httpStatus === 400,
  );
  assert.equal(runner.calls.length, 0);
  assert.equal(notifications.published.length, 0);
});

test("writes through a same-directory mode-600 temp archive and atomically replaces the target", async (t) => {
  const { root, home, runner, service } = fixture(t);
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "state.tar.gz");
  const sentinel = "old-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  let observedTemp;
  runner.onRun = ({ args }) => {
    observedTemp = args[1];
    assertArchiveTemp(observedTemp, target);
    assert.ok(existsSync(observedTemp));
    assert.equal(statSync(observedTemp).mode & 0o777, 0o600, "tar must see a private temp archive");
    assert.equal(readFileSync(observedTemp, "utf8"), "");
    assert.equal(readFileSync(target, "utf8"), sentinel, "target stays untouched while tar runs");
    assert.equal(statSync(target).mode & 0o777, 0o640);
    chmodSync(observedTemp, 0o644);
  };
  const result = await service.create(target);
  assert.ok(observedTemp !== undefined);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  assert.equal(readFileSync(target, "utf8"), "tarball\n");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
});

test("preserves an existing target on non-zero tar and publishes one failure", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "failed.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  runner.result = { code: 2, stdout: "", stderr: "tar failed TOKEN=secret-value" };
  runner.onRun = ({ args }) => {
    assertArchiveTemp(args[1], target);
    writeFileSync(args[1], "partial archive bytes\n");
    chmodSync(args[1], 0o644);
  };
  await assert.rejects(
    () => service.create(target, { runId: "run-failed-existing" }),
    (error) => (
      error.code === "backup_failed"
      && error.httpStatus === 500
      && /tar failed/.test(error.message)
    ),
  );
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  const [notification] = notifications.published;
  assert.equal(notification.level, "error");
  assert.equal(notification.title, "Backup failed");
  assert.equal(notification.dedupeKey, "backup:run-failed-existing:outcome");
  assert.match(notification.body, /tar failed/);
  assert.ok(!notification.body.includes("secret-value"));
});

test("abort during tar cleans the partial temp and preserves the existing target", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "aborted.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  const controller = new AbortController();
  runner.onRun = ({ args }) => {
    assertArchiveTemp(args[1], target);
    writeFileSync(args[1], "partial archive bytes\n");
    chmodSync(args[1], 0o644);
    controller.abort();
    throw new Error("Command aborted");
  };
  await assert.rejects(
    () => service.create(target, { signal: controller.signal, runId: "run-abort-partial" }),
    /Command aborted/,
  );
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.match(notifications.published[0].body, /Command aborted/);
});

test("rechecks abort after a zero-exit tar and removes temp without publishing completion", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "aborted-before-commit.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  const controller = new AbortController();
  runner.onRun = ({ args }) => {
    assertArchiveTemp(args[1], target);
    writeFileSync(args[1], "partial archive bytes\n");
    controller.abort();
  };
  await assert.rejects(
    () => service.create(target, { signal: controller.signal, runId: "run-abort-zero" }),
    /Command aborted/,
  );
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.equal(notifications.published[0].dedupeKey, "backup:run-abort-zero:outcome");
});

test("cleans temp and preserves the target on tar timeout with one failed notification", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "timed-out.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  runner.onRun = ({ args }) => {
    assertArchiveTemp(args[1], target);
    writeFileSync(args[1], "partial archive bytes\n");
    chmodSync(args[1], 0o644);
    throw new Error("Command timed out: tar");
  };
  await assert.rejects(
    () => service.create(target, { runId: "run-timeout" }),
    /Command timed out: tar/,
  );
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.match(notifications.published[0].body, /Command timed out: tar/);
});

test("fails when tar exits 0 without writing, preserving an existing target", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "empty.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  runner.skipWrite = true;
  await assert.rejects(
    () => service.create(target, { runId: "run-empty-existing" }),
    (error) => (
      error.code === "backup_failed"
      && error.httpStatus === 500
      && /empty/.test(error.message)
    ),
  );
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.equal(notifications.published[0].dedupeKey, "backup:run-empty-existing:outcome");
});

test("fails when tar exits 0 without writing and leaves an absent target absent", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const target = join(root, "backups", "empty-absent.tar.gz");
  runner.skipWrite = true;
  await assert.rejects(
    () => service.create(target, { runId: "run-empty-absent" }),
    (error) => (
      error.code === "backup_failed"
      && error.httpStatus === 500
      && /empty/.test(error.message)
    ),
  );
  assert.equal(existsSync(target), false);
  assert.deepEqual(archiveTemps(dirname(target)), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.equal(notifications.published[0].dedupeKey, "backup:run-empty-absent:outcome");
});

test("maps finalization failures to backup_failed, removes temp, and publishes one failure", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const target = join(root, "blocked.tar.gz");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  writeFileSync(join(target, "keep.txt"), "keep\n");
  await assert.rejects(
    () => service.create(target, { runId: "run-finalize-failed" }),
    (error) => (
      error.code === "backup_failed"
      && error.httpStatus === 500
      && /Failed to finalize backup/.test(error.message)
    ),
  );
  assert.ok(statSync(target).isDirectory());
  assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "keep\n");
  assert.deepEqual(archiveTemps(root), []);
  assert.equal(existsSync(runner.calls[0].args[3]), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.equal(notifications.published[0].dedupeKey, "backup:run-finalize-failed:outcome");
  assert.match(notifications.published[0].body, /Failed to finalize backup/);
});

test("applies file fsync before rename and directory fsync after commit", async (t) => {
  const { root, service } = fixture(t);
  const target = join(root, "backups", "durable.tar.gz");
  const events = [];
  const originalFsync = fs.fsyncSync;
  const originalRename = fs.renameSync;
  fs.fsyncSync = (descriptor) => {
    events.push(fs.fstatSync(descriptor).isDirectory() ? "fsync:directory" : "fsync:file");
    return originalFsync(descriptor);
  };
  fs.renameSync = (from, to) => {
    events.push("rename");
    return originalRename(from, to);
  };
  try {
    const result = await service.create(target);
    assert.equal(result.path, target);
    assert.deepEqual(events, ["fsync:file", "rename", "fsync:directory"]);
  } finally {
    fs.fsyncSync = originalFsync;
    fs.renameSync = originalRename;
  }
  assert.equal(readFileSync(target, "utf8"), "tarball\n");
  assert.deepEqual(archiveTemps(dirname(target)), []);
});

test("treats directory fsync failure as best effort after commit", async (t) => {
  const { root, service } = fixture(t);
  const target = join(root, "backups", "dir-fsync-failure.tar.gz");
  const originalFsync = fs.fsyncSync;
  let directorySyncAttempts = 0;
  fs.fsyncSync = (descriptor) => {
    if (fs.fstatSync(descriptor).isDirectory()) {
      directorySyncAttempts += 1;
      throw Object.assign(new Error("unsupported directory fsync"), { code: "EINVAL" });
    }
    return originalFsync(descriptor);
  };
  try {
    const result = await service.create(target);
    assert.equal(result.path, target);
  } finally {
    fs.fsyncSync = originalFsync;
  }
  assert.equal(directorySyncAttempts, 1);
  assert.equal(readFileSync(target, "utf8"), "tarball\n");
  assert.deepEqual(archiveTemps(dirname(target)), []);
});

test("maps file fsync failure to backup_failed and preserves the existing target", async (t) => {
  const notifications = fakePublisher();
  const { root, service } = fixture(t, { notifications });
  const targetDirectory = join(root, "backups");
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const target = join(targetDirectory, "fsync-failure.tar.gz");
  const sentinel = "previous-backup\n";
  writeFileSync(target, sentinel, { mode: 0o640 });
  chmodSync(target, 0o640);
  const originalFsync = fs.fsyncSync;
  fs.fsyncSync = (descriptor) => {
    if (!fs.fstatSync(descriptor).isDirectory()) {
      throw Object.assign(new Error("disk flush failed"), { code: "EIO" });
    }
    return originalFsync(descriptor);
  };
  try {
    await assert.rejects(
      () => service.create(target, { runId: "run-fsync-failed" }),
      (error) => (
        error.code === "backup_failed"
        && error.httpStatus === 500
        && /Failed to finalize backup/.test(error.message)
        && /disk flush failed/.test(error.message)
      ),
    );
  } finally {
    fs.fsyncSync = originalFsync;
  }
  assert.equal(readFileSync(target, "utf8"), sentinel);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(archiveTemps(targetDirectory), []);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
  assert.equal(notifications.published[0].title, "Backup failed");
  assert.equal(notifications.published[0].dedupeKey, "backup:run-fsync-failed:outcome");
});

test("logs temp cleanup failures without masking the backup failure", async (t) => {
  const notifications = fakePublisher();
  const { root, home, runner, service } = fixture(t, { notifications });
  writeFileSync(join(home, "marker.txt"), "state\n");
  const target = join(root, "temp-cleanup-failure.tar.gz");
  let replacedTemp;
  runner.result = { code: 2, stdout: "", stderr: "tar failed\n" };
  runner.onRun = ({ args }) => {
    replacedTemp = args[1];
    assertArchiveTemp(replacedTemp, target);
    rmSync(replacedTemp, { force: true });
    mkdirSync(replacedTemp, { recursive: true });
    writeFileSync(join(replacedTemp, "keep.txt"), "keep\n");
  };
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => {
    console.error = originalError;
    if (replacedTemp !== undefined) rmSync(replacedTemp, { recursive: true, force: true });
  });
  await assert.rejects(
    () => service.create(target, { runId: "run-temp-cleanup-failed" }),
    (error) => error.code === "backup_failed" && /tar failed/.test(error.message),
  );
  const cleanupLog = logs.find((line) => line.includes("backup_temp_cleanup_failed"));
  assert.ok(cleanupLog, "temp cleanup failure must be logged");
  const entry = JSON.parse(cleanupLog);
  assert.equal(entry.level, "error");
  assert.equal(entry.code, "backup_temp_cleanup_failed");
  assert.equal(existsSync(target), false);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].level, "error");
});

function fakePublisher({ fail = false } = {}) {
  const published = [];
  return {
    published,
    publish(input) {
      if (fail) throw new Error("notification store offline");
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
}

test("publishes exactly one backup outcome notification with deterministic runId dedupe keys", async (t) => {
  const notifications = fakePublisher();
  const { root, runner, service } = fixture(t, { notifications });
  const target = join(root, "backups", "notified.tar.gz");
  const result = await service.create(target, { runId: "run-success" });
  assert.equal(notifications.published.length, 1);
  const completed = notifications.published[0];
  assert.equal(completed.level, "info");
  assert.equal(completed.source, "backup");
  assert.equal(completed.title, "Backup completed");
  assert.equal(completed.ref, "/operations");
  assert.equal(completed.dedupeKey, "backup:run-success:outcome");
  assert.match(completed.body, new RegExp(`Path: ${target}`));
  assert.match(completed.body, new RegExp(`Bytes: ${result.bytes}`));
  assert.match(completed.body, /credentials and runtime secrets/);

  runner.result = { code: 2, stdout: "", stderr: "tar failed TOKEN=secret-value" };
  await assert.rejects(
    () => service.create(join(root, "backups", "failed.tar.gz"), { runId: "run-failed" }),
    (error) => error.code === "backup_failed" && /tar failed/.test(error.message),
  );
  assert.equal(notifications.published.length, 2);
  const failed = notifications.published[1];
  assert.equal(failed.level, "error");
  assert.equal(failed.source, "backup");
  assert.equal(failed.title, "Backup failed");
  assert.equal(failed.ref, "/operations");
  assert.equal(failed.dedupeKey, "backup:run-failed:outcome");
  assert.match(failed.body, /tar failed/);
  assert.ok(!failed.body.includes("secret-value"));
  assert.match(failed.body, /credentials and runtime secrets/);
});

test("does not publish for rejected backup validation or pre-aborted runs", async (t) => {
  const notifications = fakePublisher();
  const { home, root, service } = fixture(t, { notifications });
  await assert.rejects(
    () => service.create(join(home, "inside.tar.gz"), { runId: "run-invalid" }),
    (error) => error.code === "invalid_backup_path",
  );
  assert.throws(
    () => service.destinationPath(join(home, "inside.tar.gz")),
    (error) => error.code === "invalid_backup_path",
  );
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => service.create(join(root, "aborted.tar.gz"), { signal: aborted.signal, runId: "run-aborted" }),
    /Command aborted/,
  );
  assert.equal(notifications.published.length, 0);
});

test("logs notification publish failures without masking backup success or failure", async (t) => {
  const notifications = fakePublisher({ fail: true });
  const { root, runner, service } = fixture(t, { notifications });
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });

  const target = join(root, "backups", "success.tar.gz");
  const result = await service.create(target, { runId: "run-success" });
  assert.equal(result.path, target);
  assert.ok(result.bytes > 0);

  runner.result = { code: 2, stdout: "", stderr: "tar failed" };
  await assert.rejects(
    () => service.create(join(root, "backups", "failure.tar.gz"), { runId: "run-failure" }),
    (error) => error.code === "backup_failed" && /tar failed/.test(error.message),
  );
  const publishLogs = logs.filter((line) => line.includes("notification_publish_failed"));
  assert.equal(publishLogs.length, 2);
  assert.ok(publishLogs.every((line) => line.includes("notification store offline")));
});
