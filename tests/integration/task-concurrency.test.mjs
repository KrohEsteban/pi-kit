import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";

const WORKER = resolve("tests/integration/task-operation-worker.mjs");

const instantRunner = {
  run: async () => ({ code: 0, stdout: "ok\n", stderr: "", cancelled: false }),
  cancel() {},
  dispose: async () => {},
};

const unusedPublisher = {
  createIssue: async () => { throw new Error("publisher is not used"); },
};

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-concurrency-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const entry = options.repository === undefined
    ? { id: "demo", path: project }
    : { id: "demo", path: project, repository: options.repository };
  writeFileSync(paths.projectsFile, JSON.stringify([entry]));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, project, paths };
}

function createTask(home, overrides = {}) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new TaskRepository(paths.databaseFile);
  try {
    const service = new TaskService(repository, paths, instantRunner, unusedPublisher);
    return service.createTask({ title: "Task", brief: "Brief", project: "demo", ...overrides });
  } finally {
    repository.close();
  }
}

function readTask(home, id) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new TaskRepository(paths.databaseFile);
  try {
    return repository.require(id);
  } finally {
    repository.close();
  }
}

function updateTaskRow(home, id, patch) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new TaskRepository(paths.databaseFile);
  try {
    const task = repository.require(id);
    Object.assign(task, patch);
    repository.save(task);
  } finally {
    repository.close();
  }
}

function listTasks(home) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new TaskRepository(paths.databaseFile);
  try {
    return repository.list();
  } finally {
    repository.close();
  }
}

function runOperation(home, operation, taskId, payload, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [WORKER, operation, taskId ?? "", payload === undefined ? "" : JSON.stringify(payload)],
      {
        cwd: process.cwd(),
        env: { ...process.env, PI_KIT_HOME: home, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`${operation} worker exited with ${code}: ${stderr || stdout}`));
        return;
      }
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        resolvePromise(JSON.parse(line));
      } catch (error) {
        rejectPromise(new Error(`Could not parse worker output: ${stdout} (${error})`));
      }
    });
  });
}

async function waitForFile(path) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, "utf8").length > 0) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test("concurrent approvals of one task produce one winner and one conflict", { timeout: 30_000 }, async (t) => {
  const { home } = setup(t);
  const task = createTask(home);
  const env = { WORKER_DELAY_MS: "1500" };
  const results = await Promise.all([
    runOperation(home, "approve", task.id, undefined, env),
    runOperation(home, "approve", task.id, undefined, env),
  ]);
  const winners = results.filter((result) => result.ok);
  const losers = results.filter((result) => !result.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].code, "invalid_task_state");
  const final = readTask(home, task.id);
  assert.equal(final.status, "succeeded");
  assert.ok(final.startedAt);
  assert.ok(final.finishedAt);
});

test("concurrent approvals in one project keep a single active task", { timeout: 40_000 }, async (t) => {
  const { home } = setup(t);
  const first = createTask(home, { title: "First" });
  const second = createTask(home, { title: "Second" });
  const env = { WORKER_DELAY_MS: "1500" };
  const results = await Promise.all([
    runOperation(home, "approve", first.id, undefined, env),
    runOperation(home, "approve", second.id, undefined, env),
  ]);
  const winners = results.filter((result) => result.ok);
  const losers = results.filter((result) => !result.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].code, "project_busy");
  const rows = [readTask(home, first.id), readTask(home, second.id)];
  const succeeded = rows.filter((row) => row.status === "succeeded");
  const waiting = rows.filter((row) => row.status === "awaiting_approval");
  assert.equal(succeeded.length, 1);
  assert.equal(waiting.length, 1);
  const next = await runOperation(home, "approve", waiting[0].id);
  assert.equal(next.ok, true);
});

test("concurrent publications create one issue and one conflict", { timeout: 30_000 }, async (t) => {
  const { root, home } = setup(t, { repository: "owner/demo" });
  const task = createTask(home, { title: "Repo task" });
  const log = join(root, "publish.log");
  const env = { PUBLISH_LOG: log, PUBLISH_DELAY_MS: "800" };
  const results = await Promise.all([
    runOperation(home, "publish", task.id, undefined, env),
    runOperation(home, "publish", task.id, undefined, env),
  ]);
  const winners = results.filter((result) => result.ok);
  const losers = results.filter((result) => !result.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].code, "publish_in_progress");
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  const final = readTask(home, task.id);
  assert.equal(final.status, "ready");
  assert.equal(final.issueNumber, 77);
});

test("update and cancel cannot overwrite a publication in flight", { timeout: 30_000 }, async (t) => {
  const { root, home } = setup(t, { repository: "owner/demo" });
  const task = createTask(home, { title: "Repo task" });
  const log = join(root, "publish.log");
  const publishPromise = runOperation(home, "publish", task.id, undefined, {
    PUBLISH_LOG: log,
    PUBLISH_DELAY_MS: "1500",
  });
  await waitForFile(log);

  const updateResult = await runOperation(home, "update", task.id, { title: "Changed during publish" });
  assert.equal(updateResult.ok, false);
  assert.equal(updateResult.code, "publish_in_progress");

  const cancelResult = await runOperation(home, "cancel", task.id);
  assert.equal(cancelResult.ok, true);
  assert.equal(cancelResult.status, "cancelled");

  const publishResult = await publishPromise;
  assert.equal(publishResult.ok, false);
  assert.equal(publishResult.code, "invalid_task_state");
  assert.match(publishResult.message, /created but not attached/);

  const final = readTask(home, task.id);
  assert.equal(final.status, "cancelled");
  assert.equal(final.source, "local");
  assert.equal(final.issueNumber, null);
  assert.equal(final.issueUrl, null);
  assert.equal(final.publishedAt, null);
  assert.equal(final.briefSha256, null);
  assert.ok(final.finishedAt);
});

test("failed publication releases the claim so a retry can publish", { timeout: 30_000 }, async (t) => {
  const { home } = setup(t, { repository: "owner/demo" });
  const task = createTask(home, { title: "Retry task" });
  const failed = await runOperation(home, "publish", task.id, undefined, { PUBLISH_FAIL: "1" });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /gh failed/);
  const afterFailure = readTask(home, task.id);
  assert.equal(afterFailure.status, "awaiting_approval");
  assert.equal(afterFailure.source, "local");
  assert.equal(afterFailure.issueNumber, null);

  const retried = await runOperation(home, "publish", task.id);
  assert.equal(retried.ok, true);
  const final = readTask(home, task.id);
  assert.equal(final.status, "ready");
  assert.equal(final.issueNumber, 77);
});

test("concurrent split attempts leave no partial split", { timeout: 30_000 }, async (t) => {
  const { home } = setup(t);
  const parent = createTask(home, { title: "Parent" });
  const childrenA = [{ title: "A1", brief: "b" }, { title: "A2", brief: "b" }];
  const childrenB = [{ title: "B1", brief: "b" }, { title: "B2", brief: "b" }];
  const results = await Promise.all([
    runOperation(home, "split", parent.id, childrenA),
    runOperation(home, "split", parent.id, childrenB),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const loser = results.find((result) => !result.ok);
  assert.equal(loser.code, "invalid_task_state");
  const final = readTask(home, parent.id);
  assert.equal(final.status, "superseded");
  const tasks = listTasks(home);
  assert.equal(tasks.length, 3);
  assert.equal(tasks.filter((task) => task.parentTaskId === parent.id).length, 2);
});

test("concurrent update and cancel never overwrite the cancelled state", { timeout: 30_000 }, async (t) => {
  const { home } = setup(t);
  const task = createTask(home, { title: "Original" });
  const [updateResult, cancelResult] = await Promise.all([
    runOperation(home, "update", task.id, { title: "Renamed" }),
    runOperation(home, "cancel", task.id),
  ]);
  assert.equal(cancelResult.ok, true);
  assert.equal(cancelResult.status, "cancelled");
  if (!updateResult.ok) assert.equal(updateResult.code, "invalid_task_state");
  const final = readTask(home, task.id);
  assert.equal(final.status, "cancelled");
  assert.equal(final.title, updateResult.ok ? "Renamed" : "Original");
  assert.ok(final.finishedAt);
});

test("recovery transitions only running tasks and never overwrites a concurrent cancel", { timeout: 30_000 }, async (t) => {
  const { home } = setup(t);
  const running = createTask(home, { title: "Running" });
  const cancelled = createTask(home, { title: "Cancelled" });
  const ready = createTask(home, { title: "Ready" });
  updateTaskRow(home, running.id, {
    status: "running",
    startedAt: "2026-12-14T11:00:00.000Z",
    updatedAt: "2026-12-14T11:00:00.000Z",
  });
  updateTaskRow(home, cancelled.id, {
    status: "cancelled",
    finishedAt: "2026-12-14T11:05:00.000Z",
    updatedAt: "2026-12-14T11:05:00.000Z",
  });
  updateTaskRow(home, ready.id, {
    status: "ready",
    updatedAt: "2026-12-14T11:06:00.000Z",
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new TaskRepository(paths.databaseFile);
  try {
    const service = new TaskService(repository, paths, instantRunner, unusedPublisher);
    assert.equal(await service.recoverInterrupted(), 1);
  } finally {
    repository.close();
  }
  const recoveredRunning = readTask(home, running.id);
  assert.equal(recoveredRunning.status, "failed");
  assert.equal(recoveredRunning.error, "Interrupted by engine restart");
  const untouchedCancelled = readTask(home, cancelled.id);
  assert.equal(untouchedCancelled.status, "cancelled");
  assert.equal(untouchedCancelled.finishedAt, "2026-12-14T11:05:00.000Z");
  assert.equal(untouchedCancelled.error, null);
  const untouchedReady = readTask(home, ready.id);
  assert.equal(untouchedReady.status, "ready");
  assert.equal(untouchedReady.error, null);

  const racing = createTask(home, { title: "Racing" });
  updateTaskRow(home, racing.id, {
    status: "running",
    startedAt: "2026-12-14T11:00:00.000Z",
    updatedAt: "2026-12-14T11:00:00.000Z",
  });
  const [recoverResult, cancelResult] = await Promise.all([
    runOperation(home, "recover", ""),
    runOperation(home, "cancel", racing.id),
  ]);
  assert.equal(recoverResult.ok, true);
  const final = readTask(home, racing.id);
  if (cancelResult.ok) {
    assert.equal(final.status, "cancelled");
    assert.equal(recoverResult.recovered, 0);
  } else {
    assert.equal(cancelResult.code, "invalid_task_state");
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Interrupted by engine restart");
    assert.equal(recoverResult.recovered, 1);
  }
});
