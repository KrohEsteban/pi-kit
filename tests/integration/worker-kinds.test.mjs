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

test("runs research, prototype, and personal workers with their role and tools", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-worker-kinds-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const projects = {
    research: join(root, "research"),
    prototype: join(root, "prototype"),
    personal: join(root, "personal"),
  };
  for (const directory of Object.values(projects)) mkdirSync(directory, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([
    { id: "research-project", path: projects.research },
    { id: "prototype-project", path: projects.prototype },
    { id: "personal-project", path: projects.personal },
  ]));
  const repository = new TaskRepository(paths.databaseFile);
  const setupService = new TaskService(
    repository,
    paths,
    { run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }), cancel() {}, async dispose() {} },
    { createIssue: async () => ({ number: 0, url: "" }) },
  );
  const tasks = {
    research: setupService.createTask({ title: "Research task", brief: "Investigate.", project: "research-project", kind: "research" }),
    prototype: setupService.createTask({ title: "Prototype task", brief: "Demo.", project: "prototype-project", kind: "prototype" }),
    personal: setupService.createTask({ title: "Personal task", brief: "Tweak.", project: "personal-project", kind: "personal" }),
  };
  setupService.dispose();

  const argsLog = join(root, "args.jsonl");
  const port = 19_900 + Math.floor(Math.random() * 80);
  const token = "d".repeat(64);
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
  for (const [kind, task] of Object.entries(tasks)) {
    const approve = await fetch(`${baseUrl}/v1/tasks/${task.id}/approve`, { method: "POST", headers });
    assert.equal(approve.status, 202, `${kind} approve`);
    const completed = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/v1/tasks/${task.id}`, { headers });
      const body = await response.json();
      return body.task.status === "succeeded" ? body.task : null;
    }, `${kind} task success`);
    assert.equal(completed.output, "fake worker done\n");
    const outputPath = join(paths.tasksDirectory, task.id, "output.md");
    assert.ok(existsSync(outputPath), `missing output.md for ${kind}`);
    assert.equal(readFileSync(outputPath, "utf8"), "fake worker done\n");
  }

  const lines = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  const byRole = new Map();
  for (const args of lines) {
    const role = args[args.indexOf("--append-system-prompt") + 1];
    byRole.set(role.split("/").at(-1), args);
  }
  const research = byRole.get("researcher.md");
  assert.ok(research);
  assert.equal(research[research.indexOf("--tools") + 1], "read,grep,find,ls,memory_search,web_search");
  assert.ok(research.includes("--extension"));

  for (const role of ["prototyper.md", "personal.md"]) {
    const args = byRole.get(role);
    assert.ok(args, `missing ${role}`);
    assert.equal(args[args.indexOf("--tools") + 1], "read,write,edit,grep,find,ls,bash");
    assert.ok(!args.includes("--extension"));
  }
});
