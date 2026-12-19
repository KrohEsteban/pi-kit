import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-jobs-cli-"));
  const home = join(directory, "home");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const chats = new ChatRepository(paths.databaseFile);
  chats.create({
    id: "chat-1",
    title: "Target",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();
  return { home, paths };
}

function runCli(home, args) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: { ...process.env, PI_KIT_HOME: home },
    encoding: "utf8",
  });
}

test("CLI job commands manage jobs and print structured JSON", { timeout: 30_000 }, (t) => {
  const { home, paths } = setup(t);

  const added = runCli(home, [
    "job", "add",
    "--name", "Morning",
    "--kind", "cron",
    "--schedule", "0 7 * * *",
    "--message", "Summarize the day",
    "--chat", "chat-1",
  ]);
  assert.equal(added.status, 0, added.stderr);
  const { job } = JSON.parse(added.stdout);
  assert.match(job.id, /^[0-9a-f-]{36}$/);
  assert.equal(job.name, "Morning");
  assert.equal(job.scheduleKind, "cron");
  assert.equal(job.scheduleValue, "0 7 * * *");
  assert.equal(job.chatId, "chat-1");
  assert.equal(job.enabled, true);
  assert.equal(typeof job.nextRunAt, "string");

  const addDisabled = runCli(home, [
    "job", "add",
    "--name", "Paused",
    "--kind", "interval",
    "--schedule", "15m",
    "--message", "Check status",
    "--chat", "chat-1",
    "--disabled",
  ]);
  assert.equal(addDisabled.status, 0, addDisabled.stderr);
  const { job: disabledJob } = JSON.parse(addDisabled.stdout);
  assert.equal(disabledJob.enabled, false);
  assert.equal(disabledJob.nextRunAt, null);
  assert.equal(disabledJob.scheduleValue, "900");

  const runAt = new Date(Date.now() + 86_400_000).toISOString();
  const addOnce = runCli(home, [
    "job", "add",
    "--name", "Reminder",
    "--kind", "once",
    "--schedule", runAt,
    "--message", "One shot",
    "--chat", "chat-1",
  ]);
  assert.equal(addOnce.status, 0, addOnce.stderr);
  const { job: onceJob } = JSON.parse(addOnce.stdout);
  assert.equal(onceJob.scheduleKind, "once");
  assert.equal(onceJob.scheduleValue, runAt);
  assert.equal(onceJob.nextRunAt, runAt);

  const listed = runCli(home, ["job", "list"]);
  assert.equal(listed.status, 0, listed.stderr);
  const { jobs } = JSON.parse(listed.stdout);
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs.map((record) => record.name).sort(), ["Morning", "Paused", "Reminder"]);

  const disabled = runCli(home, ["job", "disable", job.id]);
  assert.equal(disabled.status, 0, disabled.stderr);
  const disabledParsed = JSON.parse(disabled.stdout);
  assert.equal(disabledParsed.job.enabled, false);
  assert.equal(disabledParsed.job.nextRunAt, null);

  const enabled = runCli(home, ["job", "enable", job.id]);
  assert.equal(enabled.status, 0, enabled.stderr);
  const enabledParsed = JSON.parse(enabled.stdout);
  assert.equal(enabledParsed.job.enabled, true);
  assert.equal(typeof enabledParsed.job.nextRunAt, "string");

  const emptyHistory = runCli(home, ["job", "history", job.id]);
  assert.equal(emptyHistory.status, 0, emptyHistory.stderr);
  assert.deepEqual(JSON.parse(emptyHistory.stdout), { jobId: job.id, runs: [] });

  const database = openSqliteDatabase(paths.databaseFile);
  try {
    const insert = database.prepare(
      `INSERT INTO job_runs
        (id, job_id, trigger, scheduled_for, started_at, finished_at, status, missed_count, summary, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "run-earlier",
      job.id,
      "scheduled",
      "2026-12-14T12:00:00.000Z",
      "2026-12-14T12:00:00.000Z",
      "2026-12-14T12:00:05.000Z",
      "succeeded",
      0,
      "first",
      null,
    );
    insert.run(
      "run-later",
      job.id,
      "catch_up",
      "2026-12-14T13:00:00.000Z",
      "2026-12-14T13:00:00.000Z",
      "2026-12-14T13:00:10.000Z",
      "failed",
      4,
      "Catch-up policy: run_once; skipped 4 missed occurrence(s)",
      "chat_busy: This chat already has an active run",
    );
  } finally {
    database.close();
  }

  const history = runCli(home, ["job", "history", job.id]);
  assert.equal(history.status, 0, history.stderr);
  const historyParsed = JSON.parse(history.stdout);
  assert.equal(historyParsed.jobId, job.id);
  assert.deepEqual(historyParsed.runs.map((run) => run.id), ["run-later", "run-earlier"]);
  assert.equal(historyParsed.runs[0].trigger, "catch_up");
  assert.equal(historyParsed.runs[0].missedCount, 4);
  assert.equal(historyParsed.runs[0].status, "failed");
  assert.equal(historyParsed.runs[0].error, "chat_busy: This chat already has an active run");

  const limited = runCli(home, ["job", "history", job.id, "--limit", "1"]);
  assert.equal(limited.status, 0, limited.stderr);
  assert.deepEqual(JSON.parse(limited.stdout).runs.map((run) => run.id), ["run-later"]);

  const removed = runCli(home, ["job", "remove", job.id]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout), { removed: true, id: job.id });

  const afterRemove = runCli(home, ["job", "list"]);
  assert.equal(afterRemove.status, 0, afterRemove.stderr);
  assert.equal(JSON.parse(afterRemove.stdout).jobs.length, 2);
});

test("CLI job commands reject invalid usage and surface typed errors", { timeout: 30_000 }, (t) => {
  const { home } = setup(t);

  for (const args of [
    ["job"],
    ["job", "unknown"],
    ["job", "add", "--name", "Only"],
    ["job", "list", "extra"],
    ["job", "enable"],
    ["job", "enable", "a", "b"],
    ["job", "history", "job-1", "--limit", "0"],
    ["job", "history", "job-1", "--limit", "abc"],
    ["job", "history", "job-1", "--limit", "101"],
    ["job", "add", "--name", "N", "--kind", "cron", "--schedule", "0 7 * * *", "--message", "M", "--chat", "c", "--bogus"],
  ]) {
    const result = runCli(home, args);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.code, "invalid_job_usage");
    assert.match(parsed.usage, /pi-kit job add/);
    assert.equal(result.stderr, "");
  }

  const unknownChat = runCli(home, [
    "job", "add",
    "--name", "N",
    "--kind", "cron",
    "--schedule", "0 7 * * *",
    "--message", "M",
    "--chat", "missing-chat",
  ]);
  assert.equal(unknownChat.status, 1);
  assert.equal(JSON.parse(unknownChat.stderr).code, "chat_not_found");

  const invalidSchedule = runCli(home, [
    "job", "add",
    "--name", "N",
    "--kind", "interval",
    "--schedule", "59s",
    "--message", "M",
    "--chat", "chat-1",
  ]);
  assert.equal(invalidSchedule.status, 1);
  assert.equal(JSON.parse(invalidSchedule.stderr).code, "invalid_job_schedule");

  const invalidKind = runCli(home, [
    "job", "add",
    "--name", "N",
    "--kind", "weekly",
    "--schedule", "0 7 * * *",
    "--message", "M",
    "--chat", "chat-1",
  ]);
  assert.equal(invalidKind.status, 1);
  assert.equal(JSON.parse(invalidKind.stderr).code, "invalid_job_kind");

  for (const args of [
    ["job", "enable", "missing-job"],
    ["job", "disable", "missing-job"],
    ["job", "history", "missing-job"],
    ["job", "remove", "missing-job"],
  ]) {
    const result = runCli(home, args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(JSON.parse(result.stderr).code, "job_not_found");
  }
});
