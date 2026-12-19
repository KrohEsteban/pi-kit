import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JobService } from "../../../dist/application/job-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { MAX_JOBS } from "../../../dist/domain/job.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";
import { JobRepository } from "../../../dist/infrastructure/job-repository.js";

function local(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0);
}

function expectAppError(code, httpStatus = 400) {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.httpStatus, httpStatus);
    return true;
  };
}

function fixture(t, initialNow = local(2026, 12, 14, 12, 0)) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-job-service-test-"));
  const path = join(root, "tasks", "pi-kit.sqlite");
  const chats = new ChatRepository(path);
  chats.create({
    id: "chat-1",
    title: "Existing chat",
    createdAt: initialNow.toISOString(),
    updatedAt: initialNow.toISOString(),
    busy: false,
  });
  const jobs = new JobRepository(path);
  let current = initialNow;
  const service = new JobService(jobs, chats, { now: () => current });
  t.after(() => {
    try {
      service.close();
    } catch {
      // The repository may already be closed by a restart test.
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    path,
    service,
    jobs,
    chats,
    setNow(next) {
      current = next;
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

test("adds, lists, enables, disables, and removes jobs with history", (t) => {
  const { service, jobs, setNow, advance } = fixture(t);

  const cron = service.add({
    name: "  Morning  ",
    kind: "cron",
    schedule: " 0 7 * * * ",
    message: "  Summarize the day  ",
    chatId: " chat-1 ",
  });
  assert.match(cron.id, /^[0-9a-f-]{36}$/);
  assert.equal(cron.name, "Morning");
  assert.equal(cron.message, "Summarize the day");
  assert.equal(cron.chatId, "chat-1");
  assert.equal(cron.enabled, true);
  assert.equal(cron.scheduleKind, "cron");
  assert.equal(cron.scheduleValue, "0 7 * * *");
  assert.equal(cron.nextRunAt, local(2026, 12, 15, 7, 0).toISOString());
  assert.equal(cron.lastRunAt, null);

  advance(1000);
  service.add({
    name: "Frequent",
    kind: "interval",
    schedule: "15m",
    message: "Check the queue",
    chatId: "chat-1",
  });
  advance(1000);
  service.add({
    name: "Reminder",
    kind: "once",
    schedule: "2026-12-31T23:00:00+02:00",
    message: "Year end",
    chatId: "chat-1",
  });
  advance(1000);
  const disabled = service.add({
    name: "Paused",
    kind: "interval",
    schedule: "1h",
    message: "Paused work",
    chatId: "chat-1",
    enabled: false,
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.nextRunAt, null);

  const listed = service.list();
  assert.equal(listed.length, 4);
  assert.deepEqual(listed.map((job) => job.name), ["Morning", "Frequent", "Reminder", "Paused"]);
  const interval = listed.find((job) => job.name === "Frequent");
  const once = listed.find((job) => job.name === "Reminder");
  assert.equal(interval.nextRunAt, local(2026, 12, 14, 12, 15, 1).toISOString());
  assert.equal(once.nextRunAt, "2026-12-31T21:00:00.000Z");

  setNow(local(2026, 12, 14, 12, 5));
  const paused = service.disable(interval.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, null);
  assert.equal(paused.updatedAt, local(2026, 12, 14, 12, 5).toISOString());

  setNow(local(2026, 12, 14, 12, 10));
  const enabled = service.enable(interval.id);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.nextRunAt, local(2026, 12, 14, 12, 25).toISOString());

  const dueJob = jobs.findJob(interval.id);
  assert.ok(dueJob?.nextRunAt);
  const firstClaim = jobs.claimDueJob({
    jobId: dueJob.id,
    runId: "run-1",
    nowIso: dueJob.nextRunAt,
    trigger: "scheduled",
    scheduledFor: dueJob.nextRunAt,
    missedCount: 0,
    nextRunAt: local(2026, 12, 14, 12, 40).toISOString(),
    disable: false,
    summary: "",
    pruneLimit: 200,
  });
  assert.ok(firstClaim);
  assert.equal(jobs.finishRun("run-1", {
    status: "succeeded",
    finishedAt: local(2026, 12, 14, 12, 25, 10).toISOString(),
    summary: "first run",
    error: null,
  }), true);

  setNow(local(2026, 12, 14, 12, 40));
  const secondJob = jobs.findJob(interval.id);
  assert.ok(secondJob?.nextRunAt);
  assert.ok(jobs.claimDueJob({
    jobId: secondJob.id,
    runId: "run-2",
    nowIso: secondJob.nextRunAt,
    trigger: "catch_up",
    scheduledFor: secondJob.nextRunAt,
    missedCount: 3,
    nextRunAt: local(2026, 12, 14, 12, 55).toISOString(),
    disable: false,
    summary: "Catch-up policy: run_once; skipped 3 missed occurrence(s)",
    pruneLimit: 200,
  }));
  assert.equal(jobs.finishRun("run-2", {
    status: "succeeded",
    finishedAt: local(2026, 12, 14, 12, 40, 5).toISOString(),
    summary: "second run",
    error: null,
  }), true);

  const history = service.history(interval.id);
  assert.deepEqual(history.map((run) => run.id), ["run-2", "run-1"]);
  assert.equal(history[0].trigger, "catch_up");
  assert.equal(history[0].missedCount, 3);
  assert.equal(history[0].status, "succeeded");
  assert.equal(history[0].summary, "second run");
  assert.equal(history[0].error, null);
  assert.equal(service.history(interval.id, 1).length, 1);

  setNow(local(2026, 12, 14, 12, 50));
  service.disable(once.id);
  setNow(new Date("2027-01-02T00:00:00.000Z"));
  assert.throws(() => service.enable(once.id), expectAppError("invalid_job_schedule"));

  assert.deepEqual(service.remove(interval.id), { removed: true, id: interval.id });
  assert.equal(service.list().some((job) => job.id === interval.id), false);
  assert.throws(() => service.history(interval.id), expectAppError("job_not_found", 404));
  assert.throws(() => service.remove(interval.id), expectAppError("job_not_found", 404));
});

test("validates job inputs, target chats, history limits, and the job cap", (t) => {
  const { service } = fixture(t);
  const base = {
    name: "Name",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Message",
    chatId: "chat-1",
  };

  for (const [patch, code, status] of [
    [{ name: "   " }, "invalid_job_name", 400],
    [{ name: "n".repeat(201) }, "invalid_job_name", 400],
    [{ name: 42 }, "invalid_job_name", 400],
    [{ message: "   " }, "invalid_job_message", 400],
    [{ message: "m".repeat(32_001) }, "invalid_job_message", 400],
    [{ kind: "weekly" }, "invalid_job_kind", 400],
    [{ kind: undefined }, "invalid_job_kind", 400],
    [{ schedule: undefined }, "invalid_job_schedule", 400],
    [{ schedule: "" }, "invalid_job_schedule", 400],
    [{ schedule: "0 0 * * * *" }, "invalid_job_schedule", 400],
    [{ kind: "interval", schedule: "59s" }, "invalid_job_schedule", 400],
    [{ kind: "interval", schedule: "366d" }, "invalid_job_schedule", 400],
    [{ kind: "once", schedule: "2026-12-14T11:59:00Z" }, "invalid_job_schedule", 400],
    [{ chatId: undefined }, "chat_not_found", 404],
    [{ chatId: "   " }, "chat_not_found", 404],
    [{ chatId: "missing-chat" }, "chat_not_found", 404],
    [{ enabled: "yes" }, "invalid_job_request", 400],
  ]) {
    assert.throws(
      () => service.add({ ...base, ...patch }),
      expectAppError(code, status),
      JSON.stringify(patch),
    );
  }
  assert.equal(service.list().length, 0);

  const added = [];
  for (let index = 0; index < MAX_JOBS; index += 1) {
    added.push(service.add({ ...base, name: `Job ${index}`, kind: "interval", schedule: "1h" }));
  }
  assert.equal(service.list().length, MAX_JOBS);
  assert.throws(
    () => service.add({ ...base, name: "Overflow", kind: "interval", schedule: "1h" }),
    expectAppError("too_many_jobs", 409),
  );

  const jobId = added[0].id;
  assert.deepEqual(service.history(jobId), []);
  for (const limit of [0, 101, 1.5, "5"]) {
    assert.throws(
      () => service.history(jobId, limit),
      expectAppError("invalid_job_history_limit", 400),
      String(limit),
    );
  }
  assert.throws(() => service.enable("missing"), expectAppError("job_not_found", 404));
  assert.throws(() => service.enable(""), expectAppError("job_not_found", 404));
  assert.throws(() => service.disable("missing"), expectAppError("job_not_found", 404));
  assert.throws(() => service.history("missing"), expectAppError("job_not_found", 404));
});

test("rejects removing a running job and deletes runs with removed jobs", (t) => {
  const { service, jobs, setNow } = fixture(t);
  const job = service.add({
    name: "Active",
    kind: "interval",
    schedule: "60s",
    message: "Run work",
    chatId: "chat-1",
  });
  assert.ok(job.nextRunAt);
  setNow(new Date(job.nextRunAt));
  assert.ok(jobs.claimDueJob({
    jobId: job.id,
    runId: "run-running",
    nowIso: job.nextRunAt,
    trigger: "scheduled",
    scheduledFor: job.nextRunAt,
    missedCount: 0,
    nextRunAt: new Date(new Date(job.nextRunAt).getTime() + 60_000).toISOString(),
    disable: false,
    summary: "",
    pruneLimit: 200,
  }));
  assert.equal(service.history(job.id)[0].status, "running");
  assert.throws(() => service.remove(job.id), expectAppError("job_running", 409));
  assert.equal(service.list().length, 1);

  assert.equal(jobs.finishRun("run-running", {
    status: "failed",
    finishedAt: new Date(job.nextRunAt).toISOString(),
    summary: "",
    error: "failed",
  }), true);
  assert.deepEqual(service.remove(job.id), { removed: true, id: job.id });
  assert.deepEqual(jobs.listRuns(job.id, 10), []);
});

test("job definitions survive closing and reopening the database", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-job-restart-test-"));
  const path = join(root, "tasks", "pi-kit.sqlite");
  const now = local(2026, 12, 14, 12, 0);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const firstChats = new ChatRepository(path);
  firstChats.create({
    id: "chat-1",
    title: "Existing chat",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    busy: false,
  });
  const firstJobs = new JobRepository(path);
  const first = new JobService(firstJobs, firstChats, { now: () => now });
  const created = first.add({
    name: "Persisted",
    kind: "interval",
    schedule: "2h",
    message: "Still here",
    chatId: "chat-1",
  });
  first.close();

  const secondChats = new ChatRepository(path);
  const secondJobs = new JobRepository(path);
  const second = new JobService(secondJobs, secondChats, { now: () => now });
  try {
    const [reloaded] = second.list();
    assert.equal(reloaded.id, created.id);
    assert.equal(reloaded.name, "Persisted");
    assert.equal(reloaded.scheduleKind, "interval");
    assert.equal(reloaded.scheduleValue, "7200");
    assert.equal(reloaded.nextRunAt, created.nextRunAt);
    assert.equal(reloaded.chatId, "chat-1");
  } finally {
    second.close();
  }
});
