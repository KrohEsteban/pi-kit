import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BackupService } from "../../../dist/application/backup-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "", stderr: "" };
  onRun = undefined;

  async run(command, args, timeoutMs, options) {
    const call = { command, args, timeoutMs, options };
    this.calls.push(call);
    if (this.onRun !== undefined) await this.onRun(call);
    if (this.result.code === 0) writeFileSync(args[1], "tarball\n");
    return this.result;
  }
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-backup-test-"));
  const home = join(root, options.homeName ?? "state");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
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
  return { root, home, paths, runner, service };
}

test("creates a tar.gz from a staged PI_KIT_HOME with an explicit or default destination", async (t) => {
  const { root, runner, service } = fixture(t);
  const target = join(root, "backups", "state.tar.gz");
  assert.equal(service.destinationPath(target), target);
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.ok(existsSync(target));
  const call = runner.calls[0];
  assert.equal(call.command, "tar");
  assert.equal(call.timeoutMs, 300_000);
  assert.equal(call.args[0], "-czf");
  assert.equal(call.args[1], target);
  assert.equal(call.args[2], "-C");
  assert.equal(call.args[4], "state");
  assert.match(call.args[3], /pi-kit-backup-/);
  assert.equal(existsSync(call.args[3]), false, "staging root is removed after success");

  const defaults = await service.create();
  assert.match(defaults.path, /pi-kit-2026-12-14T12-00-00-000Z\.tar\.gz$/);
  assert.equal(runner.calls.length, 2);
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
  await assert.rejects(() => service.create(join(root, "x.tar.gz")), /tar failed/);
  assert.equal(runner.calls.length, 1);
  assert.equal(existsSync(runner.calls[0].args[3]), false, "staging root is removed after failure");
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
  assert.deepEqual(call.args.slice(0, 3), ["-czf", target, "-C"]);
  assert.equal(call.args[4], "state");
  assert.equal(existsSync(call.args[3]), false);
  assert.ok(existsSync(target));
});

test("forwards an abort signal to tar and rejects a pre-aborted signal before staging", async (t) => {
  const { root, runner, service } = fixture(t);
  const controller = new AbortController();
  await service.create(join(root, "signal.tar.gz"), { signal: controller.signal });
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].options.signal, controller.signal);

  const aborted = new AbortController();
  aborted.abort();
  const target = join(root, "aborted.tar.gz");
  await assert.rejects(() => service.create(target, { signal: aborted.signal }), /Command aborted/);
  assert.equal(runner.calls.length, 1);
  assert.equal(existsSync(target), false);
});

test("removes staging and propagates Command aborted when the runner aborts", async (t) => {
  const { root, home, runner, service } = fixture(t);
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  let stagingRoot;
  runner.onRun = async ({ args }) => {
    stagingRoot = args[3];
    assert.ok(existsSync(stagingRoot));
    assert.ok(existsSync(join(stagingRoot, "state", "memory", "keep.md")));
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
});

test("preserves relative symlink targets when staging", async (t) => {
  const { root, home, runner, service } = fixture(t);
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  symlinkSync("memory/keep.md", join(home, "latest.md"));
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "state");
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
  mkdirSync(join(home, "tasks"), { recursive: true, mode: 0o700 });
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
    const stagedHome = join(stagingRoot, "state");
    assert.ok(existsSync(stagingRoot));
    assert.equal(statSync(stagingRoot).mode & 0o777, 0o700);
    const snapshot = join(stagedHome, "tasks", "pi-kit.sqlite");
    assert.ok(existsSync(snapshot));
    assert.equal(statSync(snapshot).mode & 0o777, 0o600);
    assert.equal(statSync(join(stagedHome, "tasks")).mode & 0o777, 0o700);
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

test("excludes SQLite sidecars, journal, and temp files from the staged tree", async (t) => {
  const { root, home, paths, runner, service } = fixture(t);
  mkdirSync(join(home, "tasks"), { recursive: true, mode: 0o700 });
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    writeFileSync(`${paths.databaseFile}${suffix}`, "sidecar\n");
  }
  writeFileSync(join(home, "tasks", "pi-kit.sqlite.tmp"), "temp\n");
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "state");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      assert.equal(existsSync(`${join(stagedHome, "tasks", "pi-kit.sqlite")}${suffix}`), false);
    }
    assert.equal(existsSync(join(stagedHome, "tasks", "pi-kit.sqlite.tmp")), false);
    assert.ok(existsSync(join(stagedHome, "tasks")));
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
  mkdirSync(join(home, "tasks"), { recursive: true, mode: 0o700 });
  writeFileSync(paths.databaseFile, "not a sqlite database\n");
  await assert.rejects(
    () => service.create(join(root, "broken.tar.gz")),
    (error) => error.code === "backup_failed" && error.httpStatus === 500,
  );
  assert.equal(runner.calls.length, 0);
  assert.deepEqual(readdirSync(privateTmp), []);
  assert.equal(existsSync(join(root, "broken.tar.gz")), false);
});

test("maps snapshot installation failures to backup_failed", async (t) => {
  const { root, home, paths, runner } = fixture(t);
  const databasePath = join(home, "live.sqlite");
  const live = openSqliteDatabase(databasePath);
  live.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run("chat-1", "Install failure", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  live.close();
  writeFileSync(join(home, "tasks"), "conflicting file\n");
  const service = new BackupService(
    { ...paths, databaseFile: databasePath },
    runner,
    () => new Date("2026-12-14T12:00:00.000Z"),
  );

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
});

test("does not filter out a PI_KIT_HOME whose basename ends in .tmp", async (t) => {
  const { root, home, runner, service } = fixture(t, { homeName: "state.tmp" });
  mkdirSync(join(home, "memory"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "memory", "keep.md"), "keep\n");
  writeFileSync(join(home, "memory", "partial.tmp"), "temp\n");
  let stagedHome;
  runner.onRun = ({ args }) => {
    stagedHome = join(args[3], "state.tmp");
    assert.ok(existsSync(stagedHome));
    assert.equal(readFileSync(join(stagedHome, "memory", "keep.md"), "utf8"), "keep\n");
    assert.equal(existsSync(join(stagedHome, "memory", "partial.tmp")), false);
  };

  const target = join(root, "home-tmp.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(runner.calls[0].args[4], "state.tmp");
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
