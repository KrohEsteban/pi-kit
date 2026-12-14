import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";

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
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.bin}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => (await fetch(`${context.baseUrl}/healthz`)).ok, "engine health");
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("close", resolve)),
    new Promise((resolve) => setTimeout(resolve, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("approves a task, runs the fake worker, and emits a task event", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-tasks-engine-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const repoProject = join(root, "repo-project");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(repoProject, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, "#!/bin/sh\ncat >/dev/null\necho 'https://github.com/owner/demo/issues/88'\n");
  chmodSync(fakeGh, 0o755);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([
    { id: "demo", path: project },
    { id: "repo-demo", path: repoProject, repository: "owner/demo" },
  ]));
  const setupRepository = new TaskRepository(paths.databaseFile);
  const setupService = new TaskService(
    setupRepository,
    paths,
    {
      run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }),
      cancel() {},
      async dispose() {},
    },
    { createIssue: async () => ({ number: 0, url: "" }) },
  );
  const task = setupService.createTask({ title: "Write worker note", brief: "Create worker-note.txt.", project: "demo" });
  const interrupted = setupService.createTask({ title: "Interrupted", brief: "Old run.", project: "demo" });
  interrupted.status = "running";
  setupRepository.save(interrupted);
  const repoTask = setupService.createTask({ title: "Repo change", brief: "Change the repo.", project: "repo-demo" });
  setupService.dispose();

  const context = {
    home,
    bin,
    port: 19_000 + Math.floor(Math.random() * 500),
    token: "b".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };

  const recovered = await (await fetch(`${context.baseUrl}/v1/tasks/${interrupted.id}`, { headers })).json();
  assert.equal(recovered.task.status, "failed");
  assert.match(recovered.task.error, /Interrupted by engine restart/);

  const eventResponse = await fetch(`${context.baseUrl}/v1/events`, { headers });
  const reader = eventResponse.body.getReader();
  const sawTaskEvent = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      text += decoder.decode(value, { stream: true });
      if (text.includes('"type":"task"')) return true;
    }
  })();

  const approveResponse = await fetch(`${context.baseUrl}/v1/tasks/${task.id}/approve`, { method: "POST", headers });
  assert.equal(approveResponse.status, 202);
  assert.equal(await sawTaskEvent, true);
  await reader.cancel();

  const completed = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/tasks/${task.id}`, { headers });
    const body = await response.json();
    return body.task.status === "succeeded" ? body.task : null;
  }, "task success");
  assert.equal(completed.output, "fake worker done\n");
  assert.equal(completed.error, null);
  assert.equal(completed.cwd, project);
  assert.ok(existsSync(join(project, "worker-note.txt")));

  const list = await (await fetch(`${context.baseUrl}/v1/tasks`, { headers })).json();
  assert.ok(list.tasks.some((candidate) => candidate.id === task.id && candidate.status === "succeeded"));

  const blocked = await fetch(`${context.baseUrl}/v1/tasks/${repoTask.id}/approve`, { method: "POST", headers });
  assert.equal(blocked.status, 409);
  const published = await (await fetch(`${context.baseUrl}/v1/tasks/${repoTask.id}/publish`, { method: "POST", headers })).json();
  assert.equal(published.task.status, "ready");
  assert.equal(published.task.source, "github");
  assert.equal(published.task.issueNumber, 88);
  assert.equal(published.task.issueUrl, "https://github.com/owner/demo/issues/88");
  const approveRepo = await fetch(`${context.baseUrl}/v1/tasks/${repoTask.id}/approve`, { method: "POST", headers });
  assert.equal(approveRepo.status, 202);
  const repoCompleted = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/tasks/${repoTask.id}`, { headers });
    const body = await response.json();
    return body.task.status === "succeeded" ? body.task : null;
  }, "repo task success");
  assert.equal(repoCompleted.output, "fake worker done\n");
  assert.ok(existsSync(join(repoProject, "worker-note.txt")));
});
