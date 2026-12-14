import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskService } from "../../../dist/application/task-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { TaskRepository } from "../../../dist/infrastructure/task-repository.js";

class ImmediateRunner {
  calls = [];
  cancelled = [];

  constructor(result = { code: 0, stdout: "done\n", stderr: "", cancelled: false }, delay = 0) {
    this.result = result;
    this.delay = delay;
  }

  async run(task) {
    this.calls.push(task);
    if (this.delay > 0) await new Promise((resolve) => setTimeout(resolve, this.delay));
    return this.result;
  }

  cancel(id) { this.cancelled.push(id); }
  async dispose() {}
}

class ControlledRunner {
  calls = [];
  cancelled = [];
  pending = [];

  run(task) {
    this.calls.push(task);
    return new Promise((resolve) => { this.pending.push({ task, resolve }); });
  }

  cancel(id) {
    this.cancelled.push(id);
    const index = this.pending.findIndex((entry) => entry.task.id === id);
    if (index >= 0) {
      const [entry] = this.pending.splice(index, 1);
      entry.resolve({ code: 143, stdout: "", stderr: "cancelled", cancelled: true });
    }
  }

  resolveNext(result = { code: 0, stdout: "ok\n", stderr: "", cancelled: false }) {
    const entry = this.pending.shift();
    if (entry === undefined) throw new Error("no pending run");
    entry.resolve(result);
  }

  async dispose() {}
}

function fixture(t, runner = new ImmediateRunner()) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-task-test-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "demo", path: project, repository: "owner/demo" }]));
  const repository = new TaskRepository(paths.databaseFile);
  const service = new TaskService(repository, paths, runner, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, project, paths, repository, service, runner };
}

test("creates awaiting_approval tasks and validates input", (t) => {
  const { project, service, paths } = fixture(t);
  const task = service.createTask({ title: "  Build feature  ", brief: "Do the thing", project: "demo" });
  assert.equal(task.title, "Build feature");
  assert.equal(task.status, "awaiting_approval");
  assert.equal(task.cwd, project);
  assert.equal(service.listTasks().length, 1);
  assert.equal(service.getTask(task.id).brief, "Do the thing");

  assert.throws(() => service.createTask({ title: " ", brief: "x", project: "demo" }), /title/);
  assert.throws(() => service.createTask({ title: "x", brief: " ", project: "demo" }), /brief/);
  assert.throws(() => service.createTask({ title: "x", brief: "y", project: "missing" }), /not configured/);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "demo", path: join(paths.home, "nope"), repository: "a/b" }]));
  assert.throws(() => service.createTask({ title: "x", brief: "y", project: "demo" }), /does not exist/);
});

test("approval runs the worker and stores success or failure", async (t) => {
  const success = fixture(t, new ImmediateRunner({ code: 0, stdout: "worker output\n", stderr: "", cancelled: false }));
  const task = success.service.createTask({ title: "Success", brief: "brief", project: "demo" });
  const events = [];
  success.service.subscribe((event) => events.push(event.task.status));
  success.service.approve(task.id);
  await success.service.waitForIdle();
  const done = success.service.getTask(task.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.output, "worker output\n");
  assert.equal(success.runner.calls.length, 1);
  assert.equal(success.runner.calls[0].cwd, success.project);
  assert.ok(events.includes("queued"));
  assert.ok(events.includes("running"));
  assert.ok(events.includes("succeeded"));

  const failed = fixture(t, new ImmediateRunner({ code: 1, stdout: "", stderr: "boom\n", cancelled: false }));
  const failTask = failed.service.createTask({ title: "Fail", brief: "brief", project: "demo" });
  failed.service.approve(failTask.id);
  await failed.service.waitForIdle();
  const failedTask = failed.service.getTask(failTask.id);
  assert.equal(failedTask.status, "failed");
  assert.equal(failedTask.error, "boom");
});

test("allows one active task per project and cancels running tasks", async (t) => {
  const runner = new ControlledRunner();
  const { service, repository } = fixture(t, runner);
  const first = service.createTask({ title: "First", brief: "brief", project: "demo" });
  const second = service.createTask({ title: "Second", brief: "brief", project: "demo" });
  service.approve(first.id);
  assert.throws(() => service.approve(second.id), /Another task is queued or running/);
  assert.equal(repository.listActiveByCwd(first.cwd).length, 1);
  runner.resolveNext({ code: 0, stdout: "first done\n", stderr: "", cancelled: false });
  await service.waitForIdle();
  assert.equal(service.getTask(first.id).status, "succeeded");

  service.approve(second.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cancelled = service.cancel(second.id);
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(runner.cancelled, [second.id]);
  await service.waitForIdle();
  assert.equal(service.getTask(second.id).status, "cancelled");

  const third = service.createTask({ title: "Third", brief: "brief", project: "demo" });
  assert.throws(() => service.cancel(third.id), /cannot be cancelled/);
});

test("rejects approving a task that is not awaiting approval", (t) => {
  const { service } = fixture(t);
  const task = service.createTask({ title: "Once", brief: "brief", project: "demo" });
  service.approve(task.id);
  assert.throws(() => service.approve(task.id), /cannot be approved/);
});

test("marks tasks interrupted during a previous run as failed", (t) => {
  const { service, repository, paths } = fixture(t);
  const task = service.createTask({ title: "Interrupted", brief: "brief", project: "demo" });
  task.status = "running";
  task.startedAt = "2026-12-14T11:00:00.000Z";
  repository.save(task);
  const recovered = new TaskService(new TaskRepository(paths.databaseFile), paths, new ImmediateRunner(), () => new Date("2026-12-14T12:00:00.000Z"));
  assert.equal(recovered.recoverInterrupted(), 1);
  const updated = recovered.getTask(task.id);
  assert.equal(updated.status, "failed");
  assert.equal(updated.error, "Interrupted by engine restart");
});
