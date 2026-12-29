import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JobScheduler } from "../../../dist/application/job-scheduler.js";
import { JobService } from "../../../dist/application/job-service.js";
import { NotificationService } from "../../../dist/application/notification-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";
import { JobRepository } from "../../../dist/infrastructure/job-repository.js";
import { NotificationRepository } from "../../../dist/infrastructure/notification-repository.js";

function local(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class RecordingPublisher {
  published = [];
  fail = false;
  publish(draft) {
    if (this.fail) throw new Error("notification store unavailable");
    this.published.push(draft);
    return {
      ...draft,
      id: `note-${this.published.length}`,
      createdAt: "2026-12-14T12:00:00.000Z",
      ref: draft.ref ?? null,
      readAt: null,
    };
  }
}

class FakeRunner {
  constructor(handler) {
    this.calls = [];
    this.handler = handler ?? (() => ({ summary: "done" }));
  }
  async run(input) {
    this.calls.push(input);
    return await this.handler(input);
  }
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-job-scheduler-test-"));
  const path = join(root, "state", "pi-kit.sqlite");
  const base = options.base ?? local(2026, 12, 14, 12, 0);
  const chats = new ChatRepository(path);
  chats.create({
    id: "chat-1",
    title: "Target",
    createdAt: base.toISOString(),
    updatedAt: base.toISOString(),
    busy: false,
  });
  const jobs = new JobRepository(path);
  let current = base;
  const nowFn = () => current;
  const service = new JobService(jobs, chats, { now: nowFn });
  const notifications = options.notifications ?? new RecordingPublisher();
  const runner = options.runner ?? new FakeRunner();
  const logs = [];
  const scheduler = new JobScheduler(jobs, runner, notifications, {
    now: nowFn,
    runTimeoutMs: options.runTimeoutMs ?? 600_000,
    ...(options.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: options.maxConcurrentRuns }),
    logger: (entry) => { logs.push(entry); },
  });
  t.after(() => {
    jobs.close();
    chats.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    path,
    base,
    chats,
    jobs,
    service,
    scheduler,
    runner,
    notifications,
    logs,
    nowFn,
    setNow(next) {
      current = next;
    },
  };
}

function addJob(f, overrides = {}) {
  return f.service.add({
    name: "Job",
    kind: "interval",
    schedule: "60s",
    message: "Run work",
    chatId: "chat-1",
    ...overrides,
  });
}

test("runs a due cron job once with history and one job notification", async (t) => {
  const f = fixture(t, { base: local(2026, 12, 14, 6, 59) });
  const job = addJob(f, { name: "Morning", kind: "cron", schedule: "0 7 * * *", message: "Summarize" });
  assert.equal(job.nextRunAt, local(2026, 12, 14, 7, 0).toISOString());

  await f.scheduler.tick();
  assert.equal(f.runner.calls.length, 0);

  f.setNow(local(2026, 12, 14, 7, 0));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  assert.equal(f.runner.calls[0].chatId, "chat-1");
  assert.equal(f.runner.calls[0].message, "Summarize");
  assert.ok(f.runner.calls[0].signal instanceof AbortSignal);

  const runs = f.jobs.listRuns(job.id, 10);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "succeeded");
  assert.equal(runs[0].trigger, "scheduled");
  assert.equal(runs[0].scheduledFor, local(2026, 12, 14, 7, 0).toISOString());
  assert.equal(runs[0].missedCount, 0);
  assert.equal(runs[0].summary, "done");
  assert.equal(runs[0].error, null);
  assert.equal(runs[0].finishedAt, f.nowFn().toISOString());

  const updated = f.jobs.findJob(job.id);
  assert.ok(updated);
  assert.equal(updated.enabled, true);
  assert.equal(updated.lastRunAt, f.nowFn().toISOString());
  assert.equal(updated.nextRunAt, local(2026, 12, 15, 7, 0).toISOString());

  assert.equal(f.notifications.published.length, 1);
  const draft = f.notifications.published[0];
  assert.equal(draft.level, "info");
  assert.equal(draft.source, "job");
  assert.equal(draft.title, "Job succeeded: Morning");
  assert.equal(draft.ref, "/?chat=chat-1");
  assert.match(draft.body, /Summary: done/);
  assert.doesNotMatch(draft.body, /Catch-up policy/);

  assert.ok(f.logs.some((entry) => entry.event === "job_run_start" && entry.job_id === job.id));
  assert.ok(f.logs.some((entry) => entry.event === "job_run_finish" && entry.run_id === runs[0].id));

  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(f.runner.calls.length, 1);
  assert.equal(f.notifications.published.length, 1);
});

test("runs due interval jobs on each occurrence", async (t) => {
  const f = fixture(t);
  const job = addJob(f, { name: "Quarter hour", schedule: "15m" });
  assert.equal(job.nextRunAt, local(2026, 12, 14, 12, 15).toISOString());

  f.setNow(local(2026, 12, 14, 12, 15));
  await f.scheduler.tick();
  await f.scheduler.settle();
  let updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, local(2026, 12, 14, 12, 30).toISOString());

  f.setNow(local(2026, 12, 14, 12, 30));
  await f.scheduler.tick();
  await f.scheduler.settle();
  updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, local(2026, 12, 14, 12, 45).toISOString());
  assert.equal(f.runner.calls.length, 2);
  assert.equal(f.notifications.published.length, 2);
  const runs = f.jobs.listRuns(job.id, 10);
  assert.deepEqual(
    runs.map((run) => run.scheduledFor),
    [
      local(2026, 12, 14, 12, 30).toISOString(),
      local(2026, 12, 14, 12, 15).toISOString(),
    ],
  );
  assert.ok(runs.every((run) => run.status === "succeeded" && run.trigger === "scheduled"));
});

test("runs a due one-shot once and disables it permanently", async (t) => {
  const f = fixture(t);
  const runAt = new Date(f.base.getTime() + 60_000);
  const job = addJob(f, { name: "Reminder", kind: "once", schedule: runAt.toISOString() });
  assert.equal(job.nextRunAt, runAt.toISOString());

  await f.scheduler.tick();
  assert.equal(f.runner.calls.length, 0);

  f.setNow(runAt);
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.enabled, false);
  assert.equal(updated.nextRunAt, null);
  assert.equal(updated.lastRunAt, runAt.toISOString());
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "succeeded");
  assert.equal(run.trigger, "scheduled");
  assert.equal(run.missedCount, 0);
  assert.equal(f.notifications.published.length, 1);

  f.setNow(new Date(runAt.getTime() + 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(f.runner.calls.length, 1);
});

test("runs a missed one-shot once late and then disables it", async (t) => {
  const f = fixture(t);
  const runAt = new Date(f.base.getTime() + 120_000);
  const job = addJob(f, { name: "Missed reminder", kind: "once", schedule: runAt.toISOString() });
  f.setNow(new Date(runAt.getTime() + 5 * 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "succeeded");
  assert.equal(run.trigger, "catch_up");
  assert.equal(run.missedCount, 0);
  assert.equal(run.scheduledFor, runAt.toISOString());
  assert.match(run.summary, /Catch-up policy: run_once; ran late/);
  assert.match(run.summary, /done/);
  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.enabled, false);
  assert.equal(updated.nextRunAt, null);
  assert.match(f.notifications.published[0].body, /Catch-up policy: run_once; ran late/);

  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(f.runner.calls.length, 1);
});

test("collapses missed occurrences into one catch-up run and does not replay", async (t) => {
  const f = fixture(t);
  const job = addJob(f, { name: "Minute job" });
  f.setNow(new Date(f.base.getTime() + 11 * 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "succeeded");
  assert.equal(run.trigger, "catch_up");
  assert.equal(run.missedCount, 10);
  assert.equal(run.scheduledFor, local(2026, 12, 14, 12, 1).toISOString());
  assert.match(run.summary, /Catch-up policy: run_once; skipped 10 missed occurrence\(s\)/);
  assert.match(run.summary, /done/);
  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, new Date(f.base.getTime() + 12 * 60_000).toISOString());
  assert.equal(f.notifications.published.length, 1);
  assert.match(f.notifications.published[0].body, /skipped 10 missed occurrence\(s\)/);
  assert.ok(f.logs.some((entry) => entry.event === "job_missed_catch_up"
    && entry.job_id === job.id
    && entry.missed_count === 10));

  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(f.runner.calls.length, 1);
  assert.equal(f.notifications.published.length, 1);
});

test("keeps capped missed-occurrence markers consistent in history and notifications", async (t) => {
  const f = fixture(t);
  const job = addJob(f, { name: "Very overdue job" });
  f.setNow(new Date(f.base.getTime() + 1002 * 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.trigger, "catch_up");
  assert.equal(run.missedCount, 1000);
  assert.match(run.summary, /Catch-up policy: run_once; skipped 1000\+ missed occurrence\(s\)/);
  assert.equal(f.notifications.published.length, 1);
  assert.match(
    f.notifications.published[0].body,
    /Catch-up policy: run_once; skipped 1000\+ missed occurrence\(s\)/,
  );
});

test("marks a late run without collapsed occurrences as catch_up", async (t) => {
  const f = fixture(t);
  const job = addJob(f, { name: "Slow interval", schedule: "120s" });
  f.setNow(new Date(f.base.getTime() + 181_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.trigger, "catch_up");
  assert.equal(run.missedCount, 0);
  assert.match(run.summary, /Catch-up policy: run_once; ran late/);
  assert.match(f.notifications.published[0].body, /Catch-up policy: run_once; ran late/);
});

test("survives a restart with a new repository, service, and scheduler on the same database", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-job-scheduler-restart-"));
  const path = join(root, "state", "pi-kit.sqlite");
  let current = local(2026, 12, 14, 12, 0);
  const nowFn = () => current;
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const firstChats = new ChatRepository(path);
  firstChats.create({
    id: "chat-1",
    title: "Target",
    createdAt: current.toISOString(),
    updatedAt: current.toISOString(),
    busy: false,
  });
  const firstJobs = new JobRepository(path);
  const firstService = new JobService(firstJobs, firstChats, { now: nowFn });
  const created = addJob({ service: firstService }, { name: "Persistent" });
  firstJobs.close();
  firstChats.close();

  current = new Date(current.getTime() + 60_000);
  const secondChats = new ChatRepository(path);
  const secondJobs = new JobRepository(path);
  const secondService = new JobService(secondJobs, secondChats, { now: nowFn });
  const runner = new FakeRunner();
  const notifications = new RecordingPublisher();
  const logs = [];
  const scheduler = new JobScheduler(secondJobs, runner, notifications, {
    now: nowFn,
    logger: (entry) => { logs.push(entry); },
  });
  try {
    const [reloaded] = secondService.list();
    assert.equal(reloaded.id, created.id);
    assert.equal(reloaded.name, "Persistent");
    await scheduler.tick();
    await scheduler.settle();
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0].chatId, "chat-1");
    const runs = secondJobs.listRuns(created.id, 10);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "succeeded");
    assert.equal(runs[0].trigger, "scheduled");
    assert.equal(notifications.published.length, 1);
    const updated = secondJobs.findJob(created.id);
    assert.equal(updated.nextRunAt, new Date(current.getTime() + 60_000).toISOString());
  } finally {
    secondJobs.close();
    secondChats.close();
  }
});

test("skips overlap while a job is running and records one skipped row without notification", async (t) => {
  const gate = deferred();
  const runner = new FakeRunner(() => gate.promise);
  const f = fixture(t, { runner });
  const job = addJob(f, { name: "Long job" });
  const baseMs = f.base.getTime();

  f.setNow(new Date(baseMs + 60_000));
  await f.scheduler.tick();
  assert.equal(runner.calls.length, 1);
  assert.equal(f.jobs.hasRunningRun(job.id), true);
  assert.equal(f.jobs.listRuns(job.id, 10)[0].status, "running");

  f.setNow(new Date(baseMs + 120_000));
  await f.scheduler.tick();
  assert.equal(runner.calls.length, 1, "a second tick must not start a concurrent run");

  f.setNow(new Date(baseMs + 240_000));
  gate.resolve({ summary: "overlap done" });
  await f.scheduler.settle();

  assert.equal(runner.calls.length, 1);
  const runs = f.jobs.listRuns(job.id, 10);
  assert.equal(runs.length, 2);
  const byStatus = Object.fromEntries(runs.map((run) => [run.status, run]));
  assert.ok(byStatus.succeeded);
  assert.ok(byStatus.skipped);
  assert.equal(byStatus.succeeded.summary, "overlap done");
  assert.equal(byStatus.succeeded.finishedAt, new Date(baseMs + 240_000).toISOString());
  assert.equal(byStatus.skipped.trigger, "scheduled");
  assert.equal(byStatus.skipped.missedCount, 3);
  assert.equal(byStatus.skipped.scheduledFor, new Date(baseMs + 120_000).toISOString());
  assert.equal(byStatus.skipped.summary, "Skipped 3 occurrence(s) while previous run was active");

  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, new Date(baseMs + 300_000).toISOString());
  assert.equal(f.notifications.published.length, 1);
  assert.equal(f.notifications.published[0].level, "info");
  assert.ok(f.logs.some((entry) => entry.event === "job_run_skipped" && entry.missed_count === 3));
});

test("respects the maximum concurrent job runs", async (t) => {
  const gates = [deferred(), deferred()];
  let index = 0;
  const runner = new FakeRunner(() => gates[index++].promise);
  const f = fixture(t, { runner, maxConcurrentRuns: 1 });
  const first = addJob(f, { name: "First" });
  const second = addJob(f, { name: "Second" });
  f.setNow(new Date(f.base.getTime() + 60_000));

  await f.scheduler.tick();
  assert.equal(runner.calls.length, 1);
  assert.equal(f.jobs.listDueJobs(f.nowFn().toISOString()).length, 1);

  gates[0].resolve({ summary: "first done" });
  await f.scheduler.settle();
  await f.scheduler.tick();
  assert.equal(runner.calls.length, 2);
  gates[1].resolve({ summary: "second done" });
  await f.scheduler.settle();

  assert.equal(f.jobs.listRuns(first.id, 10)[0].status, "succeeded");
  assert.equal(f.jobs.listRuns(second.id, 10)[0].status, "succeeded");
  assert.equal(f.notifications.published.length, 2);
});

test("records failures, publishes an error notification, and keeps the job scheduled", async (t) => {
  let first = true;
  const runner = new FakeRunner(() => {
    if (first) {
      first = false;
      throw new AppError("chat_busy", "This chat already has an active run", 409);
    }
    return { summary: "recovered" };
  });
  const f = fixture(t, { runner });
  const job = addJob(f, { name: "Busy job" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  const [failed] = f.jobs.listRuns(job.id, 10);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "chat_busy: This chat already has an active run");
  assert.equal(failed.summary, "");
  let updated = f.jobs.findJob(job.id);
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, new Date(f.base.getTime() + 120_000).toISOString());
  assert.equal(f.notifications.published.length, 1);
  assert.equal(f.notifications.published[0].level, "error");
  assert.equal(f.notifications.published[0].title, "Job failed: Busy job");
  assert.match(f.notifications.published[0].body, /Error: chat_busy: This chat already has an active run/);
  assert.ok(f.logs.some((entry) => entry.event === "job_run_failed" && entry.run_id === failed.id));

  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(runner.calls.length, 1);

  f.setNow(new Date(f.base.getTime() + 120_000));
  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(runner.calls.length, 2);
  const runs = f.jobs.listRuns(job.id, 10);
  assert.deepEqual(runs.map((run) => run.status), ["succeeded", "failed"]);
  assert.equal(runs[0].summary, "recovered");
  assert.equal(f.notifications.published.length, 2);
  assert.equal(f.notifications.published[1].level, "info");
  updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, new Date(f.base.getTime() + 180_000).toISOString());
});

test("times out runs through the abort signal and records a failure", async (t) => {
  const signals = [];
  const runner = new FakeRunner((input) => {
    signals.push(input.signal);
    return new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => {
        reject(new AppError("job_run_aborted", "Job run aborted", 500));
      }, { once: true });
    });
  });
  const f = fixture(t, { runner, runTimeoutMs: 5 });
  const job = addJob(f, { name: "Slow job" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Job run timed out after 0.005s");
  assert.equal(f.notifications.published.length, 1);
  assert.equal(f.notifications.published[0].level, "error");
  assert.match(f.notifications.published[0].body, /Job run timed out after 0\.005s/);
  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, new Date(f.base.getTime() + 120_000).toISOString());
  assert.ok(f.logs.some((entry) => entry.event === "job_run_failed" && entry.run_id === run.id));
});

test("stop aborts active runs and records a cancelled failure", async (t) => {
  const signals = [];
  const runner = new FakeRunner((input) => {
    signals.push(input.signal);
    return new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => {
        reject(new AppError("job_run_aborted", "Job run aborted", 500));
      }, { once: true });
    });
  });
  const f = fixture(t, { runner });
  const job = addJob(f, { name: "Shutdown job" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  await f.scheduler.tick();
  await f.scheduler.stop();

  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Job run cancelled: engine stopping");
  assert.equal(f.notifications.published.length, 1);
  assert.equal(f.notifications.published[0].level, "error");
  assert.match(f.notifications.published[0].body, /Job run cancelled: engine stopping/);

  await f.scheduler.tick();
  await f.scheduler.settle();
  assert.equal(runner.calls.length, 1);
});

test("recovers interrupted running rows as failed with one notification each", async (t) => {
  const f = fixture(t);
  const job = addJob(f, { name: "Interrupted job" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  const nowIso = f.nowFn().toISOString();
  assert.ok(f.jobs.claimDueJob({
    jobId: job.id,
    runId: "run-interrupted",
    nowIso,
    trigger: "scheduled",
    scheduledFor: job.nextRunAt,
    missedCount: 0,
    nextRunAt: new Date(f.base.getTime() + 120_000).toISOString(),
    disable: false,
    summary: "",
    pruneLimit: 200,
  }));

  f.setNow(new Date(f.base.getTime() + 70_000));
  const restarted = new JobScheduler(f.jobs, f.runner, f.notifications, {
    now: f.nowFn,
    logger: (entry) => { f.logs.push(entry); },
  });
  assert.equal(await restarted.recoverInterrupted(), 1);
  assert.equal(f.runner.calls.length, 0);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Interrupted: engine stopped before run completed");
  assert.equal(run.finishedAt, f.nowFn().toISOString());
  assert.equal(f.notifications.published.length, 1);
  const draft = f.notifications.published[0];
  assert.equal(draft.level, "error");
  assert.equal(draft.source, "job");
  assert.equal(draft.title, "Job failed: Interrupted job");
  assert.equal(draft.ref, "/?chat=chat-1");
  assert.match(draft.body, /Interrupted: engine stopped before run completed/);
  assert.ok(f.logs.some((entry) => entry.event === "job_run_failed" && entry.interrupted === true));

  assert.equal(await restarted.recoverInterrupted(), 0);
  assert.equal(f.notifications.published.length, 1);
});

test("logs notification publish failures without altering the run record", async (t) => {
  const notifications = new RecordingPublisher();
  notifications.fail = true;
  const f = fixture(t, { notifications });
  const job = addJob(f, { name: "Publishing job" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 1);
  assert.equal(notifications.published.length, 0);
  const [run] = f.jobs.listRuns(job.id, 10);
  assert.equal(run.status, "succeeded");
  assert.equal(run.summary, "done");
  assert.ok(f.logs.some((entry) => entry.event === "notification_publish_failed"
    && entry.job_id === job.id
    && entry.run_id === run.id));
  const updated = f.jobs.findJob(job.id);
  assert.equal(updated.nextRunAt, new Date(f.base.getTime() + 120_000).toISOString());
});

test("logs stack and publishes one daily warning when a tick claim fails", async (t) => {
  const f = fixture(t, { base: new Date("2026-12-14T12:00:00.000Z") });
  const repository = new NotificationRepository(f.path);
  const notifications = new NotificationService(repository, f.nowFn);
  t.after(() => notifications.close());
  const logs = [];
  const scheduler = new JobScheduler(f.jobs, f.runner, notifications, {
    now: f.nowFn,
    logger: (entry) => { logs.push(entry); },
  });
  const job = addJob(f, { name: "Failing claim" });
  f.jobs.claimDueJob = () => {
    throw new Error("claim exploded");
  };
  f.setNow(new Date("2026-12-14T12:01:00.000Z"));

  await scheduler.tick();
  assert.equal(f.runner.calls.length, 0);
  const failures = logs.filter((entry) => entry.event === "job_claim_failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].job_id, job.id);
  assert.match(failures[0].stack, /Error: claim exploded/);
  let page = notifications.list();
  assert.equal(page.notifications.length, 1);
  assert.equal(page.notifications[0].level, "warning");
  assert.equal(page.notifications[0].source, "job");
  assert.equal(page.notifications[0].title, "Job claim failed");
  assert.match(page.notifications[0].body, /claim exploded/);
  assert.equal(
    repository.findByDedupeKey("background:job_claim_failed:2026-12-14")?.id,
    page.notifications[0].id,
  );

  f.setNow(new Date("2026-12-14T23:59:00.000Z"));
  await scheduler.tick();
  assert.equal(logs.filter((entry) => entry.event === "job_claim_failed").length, 2);
  assert.equal(notifications.list().notifications.length, 1);

  f.setNow(new Date("2026-12-15T00:00:00.000Z"));
  await scheduler.tick();
  page = notifications.list();
  assert.equal(page.notifications.length, 2);
  assert.ok(repository.findByDedupeKey("background:job_claim_failed:2026-12-15"));
});

test("does not run disabled or removed jobs", async (t) => {
  const f = fixture(t);
  const disabled = addJob(f, { name: "Disabled", enabled: false });
  const disabledLater = addJob(f, { name: "Disabled later" });
  f.service.disable(disabledLater.id);
  const removed = addJob(f, { name: "Removed" });
  f.setNow(new Date(f.base.getTime() + 60_000));
  assert.deepEqual(f.service.remove(removed.id), { removed: true, id: removed.id });

  f.setNow(new Date(f.base.getTime() + 120_000));
  await f.scheduler.tick();
  await f.scheduler.settle();

  assert.equal(f.runner.calls.length, 0);
  assert.equal(f.notifications.published.length, 0);
  const remaining = f.service.list();
  assert.equal(remaining.length, 2);
  assert.ok(remaining.every((job) => job.enabled === false && job.nextRunAt === null));
  assert.ok(remaining.some((job) => job.id === disabled.id));
});
