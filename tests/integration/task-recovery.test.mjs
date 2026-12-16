import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

function git(cwd, args) {
  const result = spawnSync(REAL_GIT, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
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
  const deadline = Date.now() + 20_000;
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

function initRepo(path) {
  mkdirSync(path, { recursive: true });
  git(path, ["init", "-b", "main"]);
  git(path, ["config", "user.name", "Test"]);
  git(path, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(path, "README.md"), "# demo\n");
  git(path, ["add", "."]);
  git(path, ["commit", "-m", "Initial commit"]);
  return git(path, ["rev-parse", "HEAD"]);
}

function configureTask(repository, id, patch) {
  const task = repository.require(id);
  Object.assign(task, patch);
  repository.save(task);
}

test("engine startup recovers interrupted running and queued tasks safely", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-recovery-test-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const toolLog = join(root, "tools.log");
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  const projectC = join(root, "project-c");
  mkdirSync(bin, { recursive: true });

  for (const tool of ["pi", "gh"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $@" >> "${toolLog}"\nexit 1\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);

  const shaA = initRepo(projectA);
  git(projectA, ["switch", "-c", "feat/pi-kit-recover-a"]);
  writeFileSync(join(projectA, "README.md"), "pipeline dirty change\n");
  writeFileSync(join(projectA, "scratch.txt"), "pipeline scratch\n");

  const shaB = initRepo(projectB);
  git(projectB, ["branch", "feat/pi-kit-recover-b"]);
  git(projectB, ["switch", "-c", "other"]);
  writeFileSync(join(projectB, "README.md"), "user change\n");
  writeFileSync(join(projectB, "external.txt"), "user file\n");

  initRepo(projectC);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([
    { id: "repo-a", path: projectA, repository: "owner/demo" },
    { id: "repo-b", path: projectB, repository: "owner/demo" },
    { id: "repo-c", path: projectC, repository: "owner/demo" },
  ]));

  const seedRepository = new TaskRepository(paths.databaseFile);
  const seedService = new TaskService(
    seedRepository,
    paths,
    { run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }), cancel() {}, async dispose() {} },
    { createIssue: async () => ({ number: 7, url: "https://github.com/owner/demo/issues/7" }) },
  );
  const taskA = seedService.createTask({ title: "Interrupted A", brief: "Work A", project: "repo-a" });
  const taskB = seedService.createTask({ title: "Interrupted B", brief: "Work B", project: "repo-b" });
  const taskC = seedService.createTask({ title: "Queued C", brief: "Work C", project: "repo-c" });
  configureTask(seedRepository, taskA.id, {
    status: "running",
    phase: "build",
    branch: "feat/pi-kit-recover-a",
    baseBranch: "main",
    baseSha: shaA,
    issueNumber: 7,
    issueUrl: "https://github.com/owner/demo/issues/7",
    prNumber: 12,
    prUrl: "https://github.com/owner/demo/pull/12",
    startedAt: "2026-12-16T20:00:00.000Z",
  });
  configureTask(seedRepository, taskB.id, {
    status: "running",
    phase: "code-review",
    branch: "feat/pi-kit-recover-b",
    baseBranch: "main",
    baseSha: shaB,
    issueNumber: 7,
    issueUrl: "https://github.com/owner/demo/issues/7",
    prNumber: 13,
    prUrl: "https://github.com/owner/demo/pull/13",
    startedAt: "2026-12-16T20:00:00.000Z",
  });
  configureTask(seedRepository, taskC.id, {
    status: "queued",
    startedAt: null,
  });
  mkdirSync(join(paths.tasksDirectory, taskA.id), { recursive: true });
  writeFileSync(join(paths.tasksDirectory, taskA.id, "plan-v1.md"), "# Plan A\n");
  writeFileSync(join(paths.tasksDirectory, taskA.id, "issue.json"), "{}\n");
  mkdirSync(join(paths.tasksDirectory, taskB.id), { recursive: true });
  writeFileSync(join(paths.tasksDirectory, taskB.id, "plan-review-v1.md"), "VERDICT: APPROVE\n");
  await seedService.dispose();

  const port = 19_900 + Math.floor(Math.random() * 80);
  const token = "r".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const engine = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: paths.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (engine.exitCode === null) {
      engine.kill("SIGTERM");
      await Promise.race([
        new Promise((resolvePromise) => engine.once("close", resolvePromise)),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000)),
      ]);
      if (engine.exitCode === null) engine.kill("SIGKILL");
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  engine.kill("SIGTERM");
  await waitFor(() => engine.exitCode !== null, "engine exit");

  const toolCalls = existsSync(toolLog) ? readFileSync(toolLog, "utf8").trim() : "";
  assert.equal(toolCalls, "", "startup recovery must not invoke pi or gh");

  const verification = new TaskRepository(paths.databaseFile);
  try {
    const recoveredA = verification.require(taskA.id);
    assert.equal(recoveredA.status, "failed");
    assert.match(recoveredA.error, /^Interrupted by engine restart; restored feat\/pi-kit-recover-a to main/);
    assert.equal(recoveredA.branch, "feat/pi-kit-recover-a");
    assert.equal(recoveredA.baseBranch, "main");
    assert.equal(recoveredA.baseSha, shaA);
    assert.equal(recoveredA.phase, "build");
    assert.equal(recoveredA.prNumber, 12);
    assert.equal(recoveredA.prUrl, "https://github.com/owner/demo/pull/12");
    assert.ok(recoveredA.finishedAt);
    assert.equal(readFileSync(join(paths.tasksDirectory, taskA.id, "plan-v1.md"), "utf8"), "# Plan A\n");
    assert.equal(readFileSync(join(paths.tasksDirectory, taskA.id, "issue.json"), "utf8"), "{}\n");

    const recoveredB = verification.require(taskB.id);
    assert.equal(recoveredB.status, "failed");
    assert.match(recoveredB.error, /^Interrupted by engine restart; manual recovery required/);
    assert.match(recoveredB.error, /expected the task branch feat\/pi-kit-recover-b/);
    assert.match(recoveredB.error, /branch other/);
    assert.ok(recoveredB.error.includes(projectB));
    assert.equal(recoveredB.branch, "feat/pi-kit-recover-b");
    assert.equal(recoveredB.baseBranch, "main");
    assert.equal(recoveredB.prNumber, 13);
    assert.equal(recoveredB.prUrl, "https://github.com/owner/demo/pull/13");
    assert.ok(recoveredB.finishedAt);
    assert.equal(readFileSync(join(paths.tasksDirectory, taskB.id, "plan-review-v1.md"), "utf8"), "VERDICT: APPROVE\n");

    const recoveredC = verification.require(taskC.id);
    assert.equal(recoveredC.status, "failed");
    assert.equal(recoveredC.error, "Interrupted by engine restart while queued");
    assert.ok(recoveredC.finishedAt);
    assert.equal(recoveredC.branch, null);
  } finally {
    verification.close();
  }

  assert.equal(git(projectA, ["branch", "--show-current"]), "main");
  assert.equal(git(projectA, ["status", "--porcelain"]), "");
  assert.equal(readFileSync(join(projectA, "README.md"), "utf8"), "# demo\n");
  assert.equal(existsSync(join(projectA, "scratch.txt")), false);
  assert.match(git(projectA, ["branch", "--list", "feat/pi-kit-recover-a"]), /feat\/pi-kit-recover-a/);

  assert.equal(git(projectB, ["branch", "--show-current"]), "other");
  const statusB = git(projectB, ["status", "--porcelain"]);
  assert.match(statusB, /README\.md/);
  assert.match(statusB, /external\.txt/);
  assert.equal(readFileSync(join(projectB, "README.md"), "utf8"), "user change\n");
  assert.equal(readFileSync(join(projectB, "external.txt"), "utf8"), "user file\n");

  assert.equal(git(projectC, ["branch", "--show-current"]), "main");
  assert.equal(git(projectC, ["status", "--porcelain"]), "");
  assert.equal(git(projectC, ["branch", "--list", "feat/pi-kit-*"]), "");
});
