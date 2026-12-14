import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

test("runs a local worker with extension tools and saves output.md", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-local-worker-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const project = join(root, "project");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "personal-project", path: project }]));
  const repository = new TaskRepository(paths.databaseFile);
  const setupService = new TaskService(
    repository,
    paths,
    { run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }), cancel() {}, async dispose() {} },
    { createIssue: async () => ({ number: 0, url: "" }) },
  );
  const task = setupService.createTask({ title: "Prototype task", brief: "Build a demo and write decisions.md.", project: "personal-project" });
  assert.equal(task.kind, "local");
  setupService.dispose();

  const argsLog = join(root, "args.jsonl");
  const port = 19_950 + Math.floor(Math.random() * 40);
  const token = "e".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_ARGS_APPEND: argsLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolvePromise(); }, 4_000);
        child.once("close", () => { clearTimeout(timer); resolvePromise(); });
      });
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const approve = await fetch(`${baseUrl}/v1/tasks/${task.id}/approve`, { method: "POST", headers });
  assert.equal(approve.status, 202);
  const completed = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/tasks/${task.id}`, { headers });
    const body = await response.json();
    return body.task.status === "succeeded" ? body.task : null;
  }, "local task success");
  assert.equal(completed.kind, "local");
  assert.equal(completed.output, "fake worker done\n");
  assert.equal(existsSync(join(project, "worker-note.txt")), true);
  const outputPath = join(paths.tasksDirectory, task.id, "output.md");
  assert.ok(existsSync(outputPath));
  assert.equal(readFileSync(outputPath, "utf8"), "fake worker done\n");

  const args = JSON.parse(readFileSync(argsLog, "utf8").trim());
  assert.equal(args[args.indexOf("--append-system-prompt") + 1].split("/").at(-1), "worker.md");
  assert.equal(args[args.indexOf("--tools") + 1], "read,write,edit,grep,find,ls,bash,web_search");
  assert.ok(args.includes("--extension"));
});
