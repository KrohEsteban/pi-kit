import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { PiTaskRunner } from "../../dist/infrastructure/pi-task-runner.js";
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

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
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

function writePi(bin, source) {
  const script = join(bin, "pi-script.mjs");
  writeFileSync(script, source);
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
}

function setupFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-shutdown-test-"));
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const ghLog = join(root, "gh.log");
  const roleLog = join(root, "roles.log");
  const processFile = join(root, "phase.pid");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(ghLog, "");

  git(root, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.name", "Test"]);
  git(project, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  git(project, ["remote", "add", "origin", remote]);

  writeFileSync(join(bin, "gh"), [
    "#!/bin/sh",
    "echo \"$@\" >> \"$FAKE_GH_LOG\"",
    "case \"$1 $2\" in",
    "  \"auth status\") echo \"ok\" ;;",
    "  \"repo view\") echo '{\"nameWithOwner\":\"owner/demo\"}' ;;",
    "  \"issue view\") printf '{\"title\":\"Task\",\"body\":\"Body\",\"state\":\"OPEN\",\"url\":\"https://github.com/owner/demo/issues/7\"}\\n' ;;",
    "  \"issue comment\") cat >/dev/null; echo \"\" ;;",
    "  \"pr create\") cat >/dev/null; echo \"https://github.com/owner/demo/pull/55\" ;;",
    "  \"pr comment\") cat >/dev/null; echo \"\" ;;",
    "  \"pr ready\") echo \"\" ;;",
    "  *) echo \"\" ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(join(bin, "gh"), 0o755);

  const emptyConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_GH_LOG", ghLog);
  setEnv(t, "FAKE_PI_ROLE_LOG", roleLog);
  setEnv(t, "FAKE_PI_PID_FILE", processFile);
  setEnv(t, "GIT_CONFIG_GLOBAL", emptyConfig);
  setEnv(t, "GIT_CONFIG_SYSTEM", emptyConfig);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, remote, bin, home, paths, ghLog, roleLog, processFile };
}

const PHASE_PI = `
import { appendFileSync, writeFileSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
appendFileSync(process.env.FAKE_PI_ROLE_LOG, \`\${role.split("/").at(-1)}\\n\`);
if (role.endsWith("planner.md")) process.stdout.write("# Plan\\n");
else if (role.endsWith("plan-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
else if (role.endsWith("builder.md")) {
  writeFileSync("phase-feature.txt", "built\\n");
  writeFileSync(process.env.FAKE_PI_PID_FILE, String(process.pid));
  process.on("SIGTERM", () => {});
  process.stdout.write("builder started\\n");
  setInterval(() => {}, 1000);
} else if (role.endsWith("code-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
`;

test("engine SIGTERM terminates a running phase child and records the interrupted task", { timeout: 40_000 }, async (t) => {
  const context = setupFixture(t);
  writePi(context.bin, PHASE_PI);
  t.after(() => {
    if (existsSync(context.processFile)) {
      killPid(Number(readFileSync(context.processFile, "utf8")));
    }
  });

  writeFileSync(context.paths.projectsFile, JSON.stringify([
    { id: "repo-demo", path: context.project, repository: "owner/demo" },
  ]));
  const seedRepository = new TaskRepository(context.paths.databaseFile);
  const seedService = new TaskService(
    seedRepository,
    context.paths,
    { run: async () => ({ code: 0, stdout: "", stderr: "", cancelled: false }), cancel() {}, async dispose() {} },
    { createIssue: async () => ({ number: 7, url: "https://github.com/owner/demo/issues/7" }) },
  );
  const task = seedService.createTask({ title: "Repo change", brief: "Do the work.", project: "repo-demo" });
  await seedService.publishIssue(task.id);
  await seedService.dispose();

  const port = 19_850 + Math.floor(Math.random() * 100);
  const token = "s".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const engine = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: context.paths.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (engine.exitCode === null) engine.kill("SIGKILL");
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const approved = await fetch(`${baseUrl}/v1/tasks/${task.id}/approve`, { method: "POST", headers });
  assert.equal(approved.status, 202, await approved.clone().text());

  await waitFor(() => existsSync(context.processFile), "builder child start");
  await waitFor(() => readFileSync(context.roleLog, "utf8").includes("builder.md"), "builder role log");
  const phaseProcessId = Number(readFileSync(context.processFile, "utf8"));
  assert.equal(isProcessAlive(phaseProcessId), true);

  const started = Date.now();
  engine.kill("SIGTERM");
  await waitFor(() => engine.exitCode !== null, "engine exit");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1_500, `shutdown must wait for SIGKILL escalation (took ${elapsed}ms)`);
  assert.ok(elapsed < 12_000, `shutdown must be bounded (took ${elapsed}ms)`);
  assert.equal(isProcessAlive(phaseProcessId), false, "phase child must be terminated before the engine exits");

  const verification = new TaskRepository(context.paths.databaseFile);
  try {
    const final = verification.require(task.id);
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Interrupted by engine shutdown");
    assert.ok(final.finishedAt);
    assert.equal(final.output, "");
  } finally {
    verification.close();
  }
  assert.equal(readFileSync(context.roleLog, "utf8").includes("code-reviewer.md"), false);
  const artifacts = join(context.paths.tasksDirectory, task.id);
  assert.ok(existsSync(join(artifacts, "plan-v1.md")));
  assert.ok(existsSync(join(artifacts, "plan-review-v1.md")));
  assert.equal(existsSync(join(artifacts, "build-v1.md")), false);
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(readFileSync(join(context.project, "README.md"), "utf8"), "# demo\n");
  assert.equal(existsSync(join(context.project, "phase-feature.txt")), false);
  assert.equal(git(context.remote, ["branch", "--list", "feat/pi-kit-*"]), "");
});

test("TaskService dispose terminates a hanging local worker and records the interruption", { timeout: 30_000 }, async (t) => {
  const context = setupFixture(t);
  writePi(context.bin, `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_PI_PID_FILE, String(process.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`);
  t.after(() => {
    if (existsSync(context.processFile)) {
      killPid(Number(readFileSync(context.processFile, "utf8")));
    }
  });

  const localProject = join(context.root, "local-project");
  mkdirSync(localProject, { recursive: true });
  writeFileSync(context.paths.projectsFile, JSON.stringify([
    { id: "local-demo", path: localProject },
  ]));
  const repository = new TaskRepository(context.paths.databaseFile);
  const service = new TaskService(
    repository,
    context.paths,
    new PiTaskRunner(process.cwd()),
    { createIssue: async () => { throw new Error("unused"); } },
  );
  const task = service.createTask({ title: "Local task", brief: "Do the work.", project: "local-demo" });
  service.approve(task.id);
  await waitFor(() => existsSync(context.processFile), "worker child start");
  const workerProcessId = Number(readFileSync(context.processFile, "utf8"));
  assert.equal(isProcessAlive(workerProcessId), true);

  const started = Date.now();
  await service.dispose();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1_500, `dispose must wait for SIGKILL escalation (took ${elapsed}ms)`);
  assert.ok(elapsed < 10_000, `dispose must be bounded (took ${elapsed}ms)`);
  assert.equal(isProcessAlive(workerProcessId), false, "worker child must be terminated on dispose");

  const verification = new TaskRepository(context.paths.databaseFile);
  try {
    const final = verification.require(task.id);
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Interrupted by engine shutdown");
    assert.ok(final.finishedAt);
  } finally {
    verification.close();
  }
});
