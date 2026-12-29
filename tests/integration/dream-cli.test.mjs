import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { SystemProcessLiveness } from "../../dist/infrastructure/process-liveness.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-dream-cli-"));
  const home = join(directory, "home");
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, home, bin };
}

function dreamNotifications(home) {
  const path = join(home, "state", "pi-kit.sqlite");
  if (!existsSync(path)) return [];
  const repository = new NotificationRepository(path);
  try {
    return repository.list({ limit: 50 }).filter((record) => record.source === "dream");
  } finally {
    repository.close();
  }
}

function runCli(home, bin, args, extraEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: { ...process.env, PI_KIT_HOME: home, PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
    encoding: "utf8",
  });
}

function writeHistory(home, entries) {
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(
    join(home, "memory", "history.jsonl"),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

const ENTRY = (role, text) => ({
  timestamp: "2026-12-14T12:00:00.000Z",
  chat_id: "chat-1",
  role,
  text,
});

test("CLI dream processes pending history and staging once with unified artifacts", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);

  const empty = runCli(home, bin, ["dream"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { ran: false, processed: 0, cursor: 0 });
  let records = dreamNotifications(home);
  assert.equal(records.length, 1);
  assert.equal(records[0].title, "Dream did not run");
  assert.equal(records[0].level, "info");
  assert.equal(records[0].ref, "/operations");

  writeHistory(home, [ENTRY("user", "first"), ENTRY("assistant", "second")]);
  const historyBefore = readFileSync(join(home, "memory", "history.jsonl"), "utf8");
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");

  const run = runCli(home, bin, ["dream"]);
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ran, true);
  assert.equal(parsed.processed, 2);
  assert.equal(parsed.cursor, 2);
  assert.equal(parsed.output, "fake dream ok");
  assert.equal(readFileSync(join(home, "memory", ".dream_cursor"), "utf8"), "2\n");
  assert.equal(readFileSync(join(home, "memory", "history.jsonl"), "utf8"), historyBefore);

  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  assert.equal(statSync(runDirectory).mode & 0o777, 0o700);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), false);
  const prompt = readFileSync(join(runDirectory, "prompt.md"), "utf8");
  assert.match(prompt, /Consolidate 2 pending memory history entries/);
  assert.match(prompt, /memory\/staging\/pending\.md/);
  assert.doesNotMatch(prompt, /approved plan:/i);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "fake dream ok\n");
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "fake dream ok\n");
  assert.equal(statSync(join(runDirectory, "output.md")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runDirectory, "report.md")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runDirectory, "prompt.md")).mode & 0o777, 0o600);
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(statSync(join(runDirectory, "meta.json")).mode & 0o777, 0o600);
  assert.equal(meta.status, "completed");
  assert.equal(meta.processed, 2);
  assert.equal(meta.proposals, 1);
  assert.equal(meta.cursorBefore, 0);
  assert.equal(meta.cursorAfter, 2);
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.error, null);
  assert.equal(meta.sliceRemoved, true);
  assert.equal(meta.report, `agent-runs/${runs[0]}/report.md`);
  assert.equal(existsSync(join(home, "memory", "staging", "pending.md")), false);
  const archives = readdirSync(join(home, "memory", "archive"));
  assert.equal(archives.length, 1);
  assert.equal(
    readFileSync(join(home, "memory", "archive", archives[0], "pending.md"), "utf8"),
    "pending idea\n",
  );

  records = dreamNotifications(home);
  assert.equal(records.length, 2);
  assert.equal(records.filter((record) => record.title === "Dream completed").length, 1);
  assert.equal(records.filter((record) => record.title === "Dream did not run").length, 1);
  const completed = records.find((record) => record.title === "Dream completed");
  assert.equal(completed.level, "info");
  assert.equal(completed.ref, "/operations");
  assert.match(completed.body, /Ran: true/);
  assert.match(completed.body, /Processed: 2/);
  assert.match(completed.body, /Cursor: 2/);

  const again = runCli(home, bin, ["dream"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ran: false, processed: 0, cursor: 2 });
  assert.equal(readdirSync(join(home, "agent-runs")).length, 1, "no-op run writes no artifacts");
  records = dreamNotifications(home);
  assert.equal(records.length, 3);
  assert.equal(records.filter((record) => record.title === "Dream did not run").length, 2);
});

function seedLock(home, record) {
  const database = openSqliteDatabase(join(home, "state", "pi-kit.sqlite"));
  try {
    database.prepare("DELETE FROM dream_locks WHERE id = 1").run();
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.runId,
      record.ownerHost,
      record.ownerPid,
      record.ownerStarttime,
      record.ownerBootId,
      record.childPid,
      record.childStarttime,
      record.childBootId,
      record.acquiredAt,
      record.expiresAt,
    );
  } finally {
    database.close();
  }
}

function readLock(home) {
  const path = join(home, "state", "pi-kit.sqlite");
  if (!existsSync(path)) return null;
  const database = openSqliteDatabase(path);
  try {
    const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
    return row === undefined ? null : { ...row };
  } finally {
    database.close();
  }
}

test("CLI dream reports typed dream_running JSON and --recover-lock refuses active then clears stale owners", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);
  writeHistory(home, [ENTRY("user", "only")]);
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");
  const liveness = new SystemProcessLiveness();
  const now = Date.now();
  const active = {
    runId: "active-run",
    ownerHost: hostname(),
    ownerPid: process.pid,
    ownerStarttime: liveness.selfStarttime(),
    ownerBootId: liveness.currentBootId(),
    childPid: null,
    childStarttime: null,
    childBootId: null,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  seedLock(home, active);
  const historyBefore = readFileSync(join(home, "memory", "history.jsonl"), "utf8");

  const refused = runCli(home, bin, ["dream"]);
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  assert.equal(refused.stdout.trim(), "");
  const error = JSON.parse(refused.stderr);
  assert.equal(error.code, "dream_running");
  assert.match(error.message, /^A Dream run is already active/);
  assert.equal(readLock(home).run_id, "active-run");
  assert.equal(readFileSync(join(home, "memory", "history.jsonl"), "utf8"), historyBefore);
  assert.equal(existsSync(join(home, "memory", ".dream_cursor")), false);
  assert.equal(readFileSync(join(home, "memory", "staging", "pending.md"), "utf8"), "pending idea\n");
  assert.equal(existsSync(join(home, "memory", "archive")), false);
  assert.equal(existsSync(join(home, "agent-runs")), false);

  const activeRecover = runCli(home, bin, ["dream", "--recover-lock"]);
  assert.equal(activeRecover.status, 1, activeRecover.stderr || activeRecover.stdout);
  const activeError = JSON.parse(activeRecover.stderr);
  assert.equal(activeError.code, "dream_running");
  assert.match(activeError.message, /^A Dream run is already active/);
  assert.equal(readLock(home).run_id, "active-run");
  assert.deepEqual(dreamNotifications(home), [], "lock refusal publishes no dream outcome");

  seedLock(home, {
    ...active,
    runId: "stale-run",
    ownerPid: 999_999,
    ownerStarttime: "gone-start",
  });
  const recovered = runCli(home, bin, ["dream", "--recover-lock"]);
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  const payload = JSON.parse(recovered.stdout);
  assert.equal(payload.recovered, true);
  assert.equal(payload.owner.runId, "stale-run");
  assert.equal(readLock(home), null);
  assert.deepEqual(dreamNotifications(home), []);
});

test("CLI dream reports dream_running with the recovery hint for unreadable locks and --recover-lock clears them", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);
  writeHistory(home, [ENTRY("user", "only")]);

  const empty = runCli(home, bin, ["dream", "--recover-lock"]);
  assert.equal(empty.status, 0, empty.stderr || empty.stdout);
  assert.deepEqual(JSON.parse(empty.stdout), { recovered: false, owner: null });

  const now = Date.now();
  seedLock(home, {
    runId: "foreign-run",
    ownerHost: `${hostname()}-foreign`,
    ownerPid: 999_999,
    ownerStarttime: "foreign-start",
    ownerBootId: "foreign-boot",
    childPid: null,
    childStarttime: null,
    childBootId: null,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  });

  const refused = runCli(home, bin, ["dream"]);
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  const error = JSON.parse(refused.stderr);
  assert.equal(error.code, "dream_running");
  assert.match(error.message, /cannot be verified/i);
  assert.match(error.message, /--recover-lock/);
  assert.equal(readLock(home).run_id, "foreign-run");

  const recovered = runCli(home, bin, ["dream", "--recover-lock"]);
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  const payload = JSON.parse(recovered.stdout);
  assert.equal(payload.recovered, true);
  assert.equal(payload.owner.runId, "foreign-run");
  assert.equal(readLock(home), null);
});

test("CLI dream keeps the cursor, slice, staging and partial artifacts when the child fails", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);
  writeHistory(home, [ENTRY("user", "only")]);
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");
  const result = runCli(home, bin, ["dream"], {
    FAKE_ROLE_OUTPUT: "partial dream output",
    FAKE_ROLE_EXIT_CODE: "1",
    FAKE_ROLE_STDERR: "fake dream error",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fake dream error/);
  assert.equal(existsSync(join(home, "memory", ".dream_cursor")), false);
  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  assert.ok(existsSync(join(runDirectory, "prompt.md")));
  const slice = readFileSync(join(runDirectory, "slice.jsonl"), "utf8").trim().split("\n");
  assert.equal(slice.length, 1);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "partial dream output\n");
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "partial dream output\n");
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, 1);
  assert.equal(meta.error, "fake dream error");
  assert.equal(meta.sliceRemoved, false);
  assert.equal(meta.cursorAfter, null);
  assert.equal(readFileSync(join(home, "memory", "staging", "pending.md"), "utf8"), "pending idea\n");
  assert.equal(existsSync(join(home, "memory", "archive")), false);
  const records = dreamNotifications(home);
  assert.equal(records.length, 1);
  assert.equal(records[0].level, "error");
  assert.equal(records[0].title, "Dream run failed");
  assert.equal(records[0].ref, "/operations");
  assert.match(records[0].body, /fake dream error/);
  assert.match(records[0].body, new RegExp(`agent-runs/${runs[0]}`));
});
