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

class FakePublisher {
  calls = [];
  next = { number: 42, url: "https://github.com/owner/demo/issues/42" };
  fail = false;

  async createIssue(input) {
    this.calls.push(input);
    if (this.fail) throw new Error("gh failed");
    return this.next;
  }
}

class FakePipeline {
  calls = [];
  cancelled = [];
  result = { output: "pipeline done\n" };
  error = null;
  progress = [
    { phase: "plan" },
    { branch: "feat/pi-kit-test", prNumber: 9, prUrl: "https://github.com/owner/demo/pull/9" },
    { phase: "code-review" },
  ];

  async run(task, onProgress) {
    this.calls.push(task);
    for (const patch of this.progress) onProgress(patch);
    if (this.error !== null) throw this.error;
    return this.result;
  }

  cancel(id) { this.cancelled.push(id); }
}

function fixture(t, runner = new ImmediateRunner(), options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-task-test-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const repository = options.repository ?? null;
  const entry = repository === null ? { id: "demo", path: project } : { id: "demo", path: project, repository };
  writeFileSync(paths.projectsFile, JSON.stringify([entry]));
  const taskRepository = new TaskRepository(paths.databaseFile);
  const publisher = new FakePublisher();
  const service = new TaskService(
    taskRepository,
    paths,
    runner,
    publisher,
    () => new Date("2026-12-14T12:00:00.000Z"),
    options.pipeline ?? null,
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, project, paths, repository: taskRepository, service, runner, publisher };
}

test("creates awaiting_approval tasks and validates input", (t) => {
  const { project, service, paths } = fixture(t);
  const task = service.createTask({ title: "  Build feature  ", brief: "Do the thing", project: "demo" });
  assert.equal(task.title, "Build feature");
  assert.equal(task.status, "awaiting_approval");
  assert.equal(task.kind, "local");
  assert.equal(task.requiresPublish, false);
  assert.equal(task.cwd, project);
  assert.equal(service.listTasks().length, 1);
  assert.equal(service.getTask(task.id).brief, "Do the thing");

  const localTask = service.createTask({ title: "Local", brief: "Demo", project: "demo", kind: "local" });
  assert.equal(localTask.kind, "local");

  assert.throws(() => service.createTask({ title: " ", brief: "x", project: "demo" }), /title/);
  assert.throws(() => service.createTask({ title: "x", brief: " ", project: "demo" }), /brief/);
  assert.throws(() => service.createTask({ title: "x", brief: "y", project: "missing" }), /not configured/);
  assert.throws(() => service.createTask({ title: "x", brief: "y", project: "demo", kind: "repo_change" }), /require a project with a repository/);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "demo", path: join(paths.home, "nope") }]));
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

  const draft = service.createTask({ title: "Draft", brief: "brief", project: "demo" });
  assert.equal(service.cancel(draft.id).status, "cancelled");
});

test("rejects approving a task that is not awaiting approval", (t) => {
  const { service } = fixture(t);
  const task = service.createTask({ title: "Once", brief: "brief", project: "demo" });
  service.approve(task.id);
  assert.throws(() => service.approve(task.id), /cannot be approved/);
});

test("edits and splits draft tasks while keeping the parent for audit", (t) => {
  const { service } = fixture(t);
  const parent = service.createTask({ title: "Parent", brief: "Original brief", project: "demo" });
  const updated = service.updateTask(parent.id, { title: "Parent revised", brief: "Revised brief" });
  assert.equal(updated.title, "Parent revised");
  assert.equal(service.updateTask(parent.id, { project: "demo" }).project, "demo");

  assert.throws(() => service.splitTask(parent.id, []), /between 1 and 20/);
  assert.throws(() => service.splitTask(parent.id, [{ title: "Child", brief: " " }]), /brief/);
  assert.equal(service.listTasks().length, 1);

  const split = service.splitTask(parent.id, [
    { title: "Child A", brief: "First piece" },
    { title: "Child B", brief: "Second piece" },
  ]);
  assert.equal(split.parent.status, "superseded");
  assert.equal(split.children.length, 2);
  assert.ok(split.children.every((child) => child.parentTaskId === parent.id && child.status === "awaiting_approval"));
  assert.throws(() => service.updateTask(parent.id, { title: "Nope" }), /cannot be edited/);
  assert.throws(() => service.splitTask(parent.id, [{ title: "X", brief: "Y" }]), /cannot be split/);
});

test("requires issue publication before approving repo_change tasks", async (t) => {
  const pipeline = new FakePipeline();
  const { service, publisher, runner } = fixture(t, new ImmediateRunner(), { repository: "owner/demo", pipeline });
  const task = service.createTask({ title: "Repo task", brief: "Change the repo", project: "demo" });
  assert.equal(task.kind, "repo_change");
  assert.equal(task.requiresPublish, true);
  assert.throws(() => service.approve(task.id), /Publish the GitHub issue/);

  publisher.fail = true;
  await assert.rejects(() => service.publishIssue(task.id), /gh failed/);
  assert.equal(service.getTask(task.id).status, "awaiting_approval");
  assert.equal(service.getTask(task.id).source, "local");

  publisher.fail = false;
  const published = await service.publishIssue(task.id);
  assert.deepEqual(publisher.calls.at(-1), {
    repository: "owner/demo",
    title: "Repo task",
    body: "Change the repo",
  });
  assert.equal(published.status, "ready");
  assert.equal(published.source, "github");
  assert.equal(published.issueNumber, 42);
  assert.equal(published.issueUrl, "https://github.com/owner/demo/issues/42");
  assert.equal(published.briefSha256.length, 64);
  assert.ok(published.publishedAt);
  assert.throws(() => service.updateTask(task.id, { title: "Changed" }), /cannot be edited/);
  assert.throws(() => service.splitTask(task.id, [{ title: "X", brief: "Y" }]), /cannot be split/);

  service.approve(task.id);
  await service.waitForIdle();
  const completed = service.getTask(task.id);
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.output, "pipeline done\n");
  assert.equal(completed.phase, "code-review");
  assert.equal(completed.branch, "feat/pi-kit-test");
  assert.equal(completed.prNumber, 9);
  assert.equal(completed.prUrl, "https://github.com/owner/demo/pull/9");
  assert.equal(pipeline.calls.length, 1);
  assert.equal(runner.calls.length, 0);
});

test("preserves pipeline progress metadata when a phase fails", async (t) => {
  const pipeline = new FakePipeline();
  pipeline.progress = [{ phase: "plan-review", branch: "feat/pi-kit-fail" }];
  pipeline.error = new Error("Plan review verdict: REQUEST CHANGES");
  const { service } = fixture(t, new ImmediateRunner(), { repository: "owner/demo", pipeline });
  const task = service.createTask({ title: "Failing repo task", brief: "Brief", project: "demo" });
  await service.publishIssue(task.id);
  service.approve(task.id);
  await service.waitForIdle();
  const failed = service.getTask(task.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /REQUEST CHANGES/);
  assert.equal(failed.phase, "plan-review");
  assert.equal(failed.branch, "feat/pi-kit-fail");
});

test("rejects publishing non-publishable tasks", async (t) => {
  const { service } = fixture(t);
  const task = service.createTask({ title: "Local", brief: "Brief", project: "demo" });
  await assert.rejects(() => service.publishIssue(task.id), /Only repo_change tasks/);
});

test("keeps a cancelled pipeline task cancelled when the pipeline resolves later", async (t) => {
  const pipeline = {
    calls: [],
    cancelled: [],
    resolve: null,
    run(task, onProgress) {
      this.calls.push(task);
      onProgress({ phase: "plan" });
      return new Promise((resolvePromise) => {
        this.resolve = () => resolvePromise({ output: "late pipeline output\n" });
      });
    },
    cancel(id) {
      this.cancelled.push(id);
    },
  };
  const { service } = fixture(t, new ImmediateRunner(), { repository: "owner/demo", pipeline });
  const task = service.createTask({ title: "Repo task", brief: "Change the repo", project: "demo" });
  await service.publishIssue(task.id);
  service.approve(task.id);
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(service.getTask(task.id).status, "running");
  const cancelled = service.cancel(task.id);
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(pipeline.cancelled, [task.id]);
  pipeline.resolve();
  await service.waitForIdle();
  const final = service.getTask(task.id);
  assert.equal(final.status, "cancelled");
  assert.equal(final.output, "");
});

test("marks tasks interrupted during a previous run as failed", async (t) => {
  const { service, repository, paths } = fixture(t);
  const task = service.createTask({ title: "Interrupted", brief: "brief", project: "demo" });
  task.status = "running";
  task.startedAt = "2026-12-14T11:00:00.000Z";
  repository.save(task);
  const recovered = new TaskService(
    new TaskRepository(paths.databaseFile),
    paths,
    new ImmediateRunner(),
    new FakePublisher(),
    () => new Date("2026-12-14T12:00:00.000Z"),
  );
  assert.equal(await recovered.recoverInterrupted(), 1);
  const updated = recovered.getTask(task.id);
  assert.equal(updated.status, "failed");
  assert.equal(updated.error, "Interrupted by engine restart");
});
