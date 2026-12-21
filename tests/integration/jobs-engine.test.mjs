import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { NotificationService } from "../../dist/application/notification-service.js";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { JobRepository } from "../../dist/infrastructure/job-repository.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.directory}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
      FAKE_PI_HISTORY: context.history,
      FAKE_PI_ARGS: context.args,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/healthz`);
    return response.ok;
  }, "engine health");
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("engine startup tick runs a due job in its target chat and notifies once", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-jobs-engine-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    args: join(directory, "args.json"),
    port: 20_000 + Math.floor(Math.random() * 1_000),
    token: "d".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  const seedTime = new Date(Date.now() - 300_000).toISOString();
  const dueTime = new Date(Date.now() - 120_000).toISOString();
  const chatId = "11111111-1111-4111-8111-111111111111";
  const jobId = "22222222-2222-4222-8222-222222222222";

  const chats = new ChatRepository(paths.databaseFile);
  chats.create({
    id: chatId,
    title: "Scheduled target",
    createdAt: seedTime,
    updatedAt: seedTime,
    busy: false,
  });
  chats.close();
  const seedJobs = new JobRepository(paths.databaseFile);
  seedJobs.insertJob({
    id: jobId,
    name: "Startup task",
    scheduleKind: "once",
    scheduleValue: dueTime,
    schedule: { kind: "once", runAt: new Date(dueTime) },
    message: "Run the scheduled task",
    chatId,
    enabled: true,
    createdAt: seedTime,
    updatedAt: seedTime,
    lastRunAt: null,
    nextRunAt: dueTime,
  });
  seedJobs.close();

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const page = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.notifications?.length === 1 ? body : null;
  }, "job notification");

  assert.equal(page.unreadCount, 1);
  const [notification] = page.notifications;
  assert.equal(notification.source, "job");
  assert.equal(notification.level, "info");
  assert.equal(notification.title, "Job succeeded: Startup task");
  assert.equal(notification.ref, `/?chat=${chatId}`);
  assert.match(notification.body, /Catch-up policy: run_once; ran late/);
  assert.match(notification.body, /Summary: Fake response/);

  const snapshotResponse = await fetch(`${context.baseUrl}/v1/sessions/${chatId}`, { headers });
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  assert.ok(
    snapshot.messages.some((message) => message.role === "user" && message.text === "Run the scheduled task"),
    "the job prompt must run in the target chat",
  );
  assert.ok(
    snapshot.messages.some((message) => message.role === "assistant" && /Fake response/.test(message.text)),
    "the target chat must contain the assistant reply",
  );

  const jobs = new JobRepository(paths.databaseFile);
  try {
    const job = jobs.findJob(jobId);
    assert.ok(job);
    assert.equal(job.enabled, false);
    assert.equal(job.nextRunAt, null);
    assert.equal(typeof job.lastRunAt, "string");
    const runs = jobs.listRuns(jobId, 10);
    assert.equal(runs.length, 1);
    const [run] = runs;
    assert.equal(run.status, "succeeded");
    assert.equal(run.trigger, "catch_up");
    assert.equal(run.missedCount, 0);
    assert.equal(run.scheduledFor, dueTime);
    assert.equal(run.error, null);
    assert.equal(job.lastRunAt, run.startedAt);
    assert.match(run.summary, /Catch-up policy: run_once; ran late/);
    assert.match(run.summary, /Fake response/);
    const database = new DatabaseSync(paths.databaseFile);
    try {
      const rows = database.prepare("SELECT dedupe_key FROM notifications WHERE source = 'job'").all();
      assert.deepEqual(rows.map((row) => row.dedupe_key), [`job:${run.id}:outcome`]);
    } finally {
      database.close();
    }
  } finally {
    jobs.close();
  }

  const historyFile = join(context.home, "memory", "history.jsonl");
  const entries = await waitFor(() => {
    if (!existsSync(historyFile)) return null;
    const lines = readFileSync(historyFile, "utf8").trim().split("\n").filter((line) => line.length > 0);
    return lines.length >= 2 ? lines.map((line) => JSON.parse(line)) : null;
  }, "memory history entries");
  assert.deepEqual(entries.map((entry) => entry.role), ["user", "assistant"]);
  assert.ok(entries.every((entry) => entry.chat_id === chatId));
  assert.equal(entries[0].text, "Run the scheduled task");
  assert.match(entries[1].text, /Fake response/);

  const older = new NotificationService(
    new NotificationRepository(paths.databaseFile),
    () => new Date("2020-01-01T00:00:00.000Z"),
  );
  try {
    older.publish({
      level: "info",
      source: "test",
      title: "Older pagination marker",
      body: "Older body",
      ref: "/operations",
    });
  } finally {
    older.close();
  }
  const firstPage = await (await fetch(`${context.baseUrl}/v1/notifications?limit=1`, { headers })).json();
  assert.equal(firstPage.notifications.length, 1);
  assert.equal(firstPage.notifications[0].id, notification.id);
  assert.equal(typeof firstPage.nextCursor, "string");
  const secondPage = await (await fetch(
    `${context.baseUrl}/v1/notifications?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    { headers },
  )).json();
  assert.equal(secondPage.notifications.length, 1);
  assert.equal(secondPage.notifications[0].title, "Older pagination marker");
  assert.equal(secondPage.nextCursor, null);
});
