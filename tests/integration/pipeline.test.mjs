import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

test("runs the four-phase pipeline and delivers a ready draft PR", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-pipeline-integration-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });

  git(root, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  git(project, ["remote", "add", "origin", remote]);

  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, [
    "#!/bin/sh",
    "echo \"$@\" >> \"$FAKE_GH_LOG\"",
    "case \"$1 $2\" in",
    "  \"issue view\") printf '{\"title\":\"Repo change\",\"body\":\"Change the repo.\",\"state\":\"OPEN\",\"url\":\"https://github.com/owner/demo/issues/88\"}\\n' ;;",
    "  \"issue create\") { cat; printf '\\n---\\n'; } >> \"$FAKE_GH_BODIES\"; echo \"https://github.com/owner/demo/issues/88\" ;;",
    "  \"issue comment\") { cat; printf '\\n---\\n'; } >> \"$FAKE_GH_BODIES\"; echo \"https://github.com/owner/demo/issues/88#issuecomment-1\" ;;",
    "  \"pr create\") { cat; printf '\\n---\\n'; } >> \"$FAKE_GH_BODIES\"; echo \"https://github.com/owner/demo/pull/55\" ;;",
    "  \"pr comment\") { cat; printf '\\n---\\n'; } >> \"$FAKE_GH_BODIES\"; echo \"https://github.com/owner/demo/pull/55#issuecomment-1\" ;;",
    "  \"pr ready\") echo \"\" ;;",
    "  *) echo \"\" ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(fakeGh, 0o755);

  const ghLog = join(root, "gh.log");
  const ghBodies = join(root, "gh.bodies");
  const argsLog = join(root, "pi-args.jsonl");
  const counterDir = join(root, "counters");
  mkdirSync(counterDir, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.projectsFile, JSON.stringify([{ id: "repo-demo", path: project, repository: "owner/demo" }]));
  const setupRepository = new TaskRepository(paths.databaseFile);
  const setupService = new TaskService(
    setupRepository,
    paths,
    { run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }), cancel() {}, async dispose() {} },
    { createIssue: async () => ({ number: 0, url: "" }) },
  );
  const task = setupService.createTask({ title: "Repo change", brief: "Change the repo.", project: "repo-demo" });
  setupService.dispose();

  const port = 19_500 + Math.floor(Math.random() * 300);
  const token = "c".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  let child;
  t.after(async () => {
    if (child !== undefined && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolvePromise(); }, 4_000);
        child.once("close", () => { clearTimeout(timer); resolvePromise(); });
      });
    }
    rmSync(root, { recursive: true, force: true });
  });

  child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_BODIES: ghBodies,
      FAKE_COUNTER_DIR: counterDir,
      FAKE_PLAN_REJECTS: "1",
      FAKE_CODE_REJECTS: "1",
      FAKE_PI_ARGS_APPEND: argsLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const published = await (await fetch(`${baseUrl}/v1/tasks/${task.id}/publish`, { method: "POST", headers })).json();
  assert.equal(published.task.status, "ready");
  assert.equal(published.task.issueNumber, 88);

  const approve = await fetch(`${baseUrl}/v1/tasks/${task.id}/approve`, { method: "POST", headers });
  assert.equal(approve.status, 202);

  const completed = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/tasks/${task.id}`, { headers });
    const body = await response.json();
    return ["succeeded", "failed"].includes(body.task.status) ? body.task : null;
  }, "pipeline task completion");
  assert.equal(completed.status, "succeeded", completed.error ?? "no error");
  assert.equal(completed.phase, "code-review");
  assert.equal(completed.branch, `feat/pi-kit-${task.id.slice(0, 8)}`);
  assert.equal(completed.prNumber, 55);
  assert.equal(completed.prUrl, "https://github.com/owner/demo/pull/55");
  assert.match(completed.output, /PR #55 ready/);

  assert.equal(existsSync(join(project, "phase-feature.txt")), false);
  assert.equal(git(project, ["show", `${completed.branch}:phase-feature.txt`]), "built pass 2");
  assert.equal(git(project, ["log", "-1", "--format=%s", completed.branch]), "[FEAT] Repo change");
  assert.equal(git(project, ["rev-list", "--count", completed.branch]), "2");
  assert.equal(git(project, ["branch", "--show-current"]), "main");
  assert.equal(git(project, ["status", "--porcelain"]), "");
  const remoteBranches = git(remote, ["branch", "--list", completed.branch]);
  assert.match(remoteBranches, new RegExp(completed.branch));
  assert.equal(git(remote, ["rev-parse", completed.branch]), git(project, ["rev-parse", completed.branch]));

  const artifacts = join(paths.tasksDirectory, task.id);
  for (const name of [
    "issue.json",
    "plan-v1.md",
    "plan-review-v1.md",
    "plan-v2.md",
    "plan-review-v2.md",
    "build-v1.md",
    "build-v2.md",
    "code-review-v1.md",
    "code-review-v2.md",
  ]) {
    assert.ok(existsSync(join(artifacts, name)), `missing artifact ${name}`);
  }
  const log = readFileSync(ghLog, "utf8");
  for (const expected of ["issue view", "issue create", "issue comment", "pr create", "pr comment", "pr ready"]) {
    assert.ok(log.includes(expected), `missing gh call ${expected}`);
  }
  assert.equal((log.match(/pr create/g) ?? []).length, 1);
  assert.equal((log.match(/pr comment/g) ?? []).length, 2);
  assert.equal((log.match(/pr ready/g) ?? []).length, 1);
  const bodies = readFileSync(ghBodies, "utf8");
  assert.match(bodies, /## Plan v1/);
  assert.match(bodies, /## Review v1/);
  assert.match(bodies, /## Plan v2/);
  assert.match(bodies, /## Review v2/);
  assert.match(bodies, /VERDICT: REQUEST CHANGES/);
  assert.match(bodies, /VERDICT: APPROVE/);

  const phaseArgs = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const roles = new Set(phaseArgs.map((args) => args[args.indexOf("--append-system-prompt") + 1].split("/").at(-1)));
  for (const role of ["planner.md", "plan-reviewer.md", "builder.md", "code-reviewer.md"]) {
    assert.ok(roles.has(role), `missing role ${role}`);
  }
  for (const args of phaseArgs) {
    assert.ok(args.includes("--extension"), "phase must load the package extension");
    assert.match(args[args.indexOf("--tools") + 1], /web_search/);
  }
});
