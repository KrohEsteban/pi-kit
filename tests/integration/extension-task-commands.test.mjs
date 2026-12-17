import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { TaskService } from "../../dist/application/task-service.js";
import { PiTaskRunner } from "../../dist/infrastructure/pi-task-runner.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

test("pi-kit task approve and cancel validate, return promptly, and report notifications", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-extension-task-commands-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const localProject = join(root, "local-project");
  const repoProject = join(root, "repo-project");
  const pidFile = join(root, "worker-ids.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(localProject, { recursive: true });
  mkdirSync(repoProject, { recursive: true });
  writeFileSync(pidFile, "");
  writeFileSync(join(home, "projects.json"), JSON.stringify([
    { id: "local-demo", path: localProject },
    { id: "repo-demo", path: repoProject, repository: "owner/demo" },
  ]));

  const workerScript = join(bin, "worker.mjs");
  writeFileSync(workerScript, "setInterval(() => {}, 1000);\n");
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> "$FAKE_WORKER_PID_FILE"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(workerScript)} "$@"\n`);
  chmodSync(wrapper, 0o755);

  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_WORKER_PID_FILE", pidFile);
  t.after(() => {
    for (const line of readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean)) {
      try {
        process.kill(Number(line), "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const commands = new Map();
  const tools = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  const runCommand = async (args) => {
    const notifications = [];
    await commands.get("pi-kit").handler(args, {
      ui: { notify: (message, level) => notifications.push({ level, body: JSON.parse(message) }) },
    });
    assert.equal(notifications.length, 1);
    return notifications[0];
  };

  const local = await tools.get("task_create").execute("1", {
    title: "Local task",
    brief: "Do local work.",
    project: "local-demo",
  });
  const localId = local.details.task.id;

  const approveStarted = Date.now();
  const approved = await runCommand(`task approve ${localId}`);
  const approveElapsed = Date.now() - approveStarted;
  assert.equal(approved.level, "info");
  assert.ok(approveElapsed < 3_000, `approve must not block on the worker (took ${approveElapsed}ms)`);
  assert.equal(approved.body.id, localId);
  assert.ok(["queued", "running"].includes(approved.body.status), approved.body.status);

  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0, "worker start");
  const workerPid = Number(readFileSync(pidFile, "utf8").trim().split("\n")[0]);
  assert.equal(isAlive(workerPid), true);
  const running = await runCommand(`task get ${localId}`);
  assert.equal(running.level, "info");
  assert.equal(running.body.status, "running");

  const cancelStarted = Date.now();
  const cancelled = await runCommand(`task cancel ${localId}`);
  assert.equal(cancelled.level, "info");
  assert.ok(Date.now() - cancelStarted < 3_000);
  assert.equal(cancelled.body.status, "cancelled");
  await waitFor(() => !isAlive(workerPid), "worker process terminated after cancel");
  const afterCancel = await runCommand(`task get ${localId}`);
  assert.equal(afterCancel.body.status, "cancelled");

  const approveAgain = await runCommand(`task approve ${localId}`);
  assert.equal(approveAgain.level, "error");
  assert.equal(approveAgain.body.code, "invalid_task_state");
  assert.match(approveAgain.body.message, /cannot be approved/);

  const cancelAgain = await runCommand(`task cancel ${localId}`);
  assert.equal(cancelAgain.level, "error");
  assert.equal(cancelAgain.body.code, "invalid_task_state");
  assert.match(cancelAgain.body.message, /cannot be cancelled/);

  const repoTask = await tools.get("task_create").execute("1", {
    title: "Repo task",
    brief: "Change the repo.",
    project: "repo-demo",
  });
  const unapproved = await runCommand(`task approve ${repoTask.details.task.id}`);
  assert.equal(unapproved.level, "error");
  assert.equal(unapproved.body.code, "issue_required");
  assert.match(unapproved.body.message, /Publish the GitHub issue/);
});

test("cancelling a local worker from a separate CLI process terminates the worker", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-local-cancel-test-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const project = join(root, "project");
  const pidFile = join(root, "worker-ids.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(pidFile, "");
  writeFileSync(join(home, "projects.json"), JSON.stringify([{ id: "local-demo", path: project }]));
  const workerScript = join(bin, "worker.mjs");
  writeFileSync(workerScript, "setInterval(() => {}, 1000);\n");
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> "$FAKE_WORKER_PID_FILE"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(workerScript)} "$@"\n`);
  chmodSync(wrapper, 0o755);

  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_WORKER_PID_FILE", pidFile);
  t.after(() => {
    for (const line of readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean)) {
      try {
        process.kill(Number(line), "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "local-demo", path: project }]));
  const service = new TaskService(
    new TaskRepository(paths.databaseFile),
    paths,
    new PiTaskRunner(process.cwd()),
    { createIssue: async () => ({ number: 0, url: "" }) },
  );
  const task = service.createTask({ title: "Local task", brief: "Work", project: "local-demo" });
  service.approve(task.id);
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0, "worker start");
  const workerPid = Number(readFileSync(pidFile, "utf8").trim().split("\n")[0]);

  const cancel = spawnSync(process.execPath, [resolve("dist/cli.js"), "task", "cancel", task.id], {
    env: { ...process.env, PI_KIT_HOME: home },
    encoding: "utf8",
  });
  assert.equal(cancel.status, 0, cancel.stderr || cancel.stdout);
  assert.equal(JSON.parse(cancel.stdout).status, "cancelled");
  await waitFor(() => !isAlive(workerPid), "worker process terminated by cross-process cancel");
  await service.waitForIdle();
  assert.equal(service.getTask(task.id).status, "cancelled");
  await service.dispose();
});
