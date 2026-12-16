import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskService } from "../../dist/application/task-service.js";
import { GhIssuePublisher } from "../../dist/infrastructure/gh-issue-publisher.js";
import { PiPipelineRunner } from "../../dist/infrastructure/pi-pipeline-runner.js";
import { PiTaskRunner } from "../../dist/infrastructure/pi-task-runner.js";
import { TaskRepository } from "../../dist/infrastructure/task-repository.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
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

function writePi(bin) {
  const script = join(bin, "pi-script.mjs");
  writeFileSync(script, `
import { appendFileSync, writeFileSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
appendFileSync(process.env.FAKE_PI_ROLE_LOG, \`\${role.split("/").at(-1)}\\n\`);
if (role.endsWith("planner.md")) process.stdout.write("# Plan\\n");
else if (role.endsWith("plan-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
else if (role.endsWith("builder.md")) {
  writeFileSync("phase-feature.txt", "built\\n");
  process.stdout.write("built summary\\n");
} else if (role.endsWith("code-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
`);
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
}

function setupFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-cancel-test-"));
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const ghLog = join(root, "gh.log");
  const roleLog = join(root, "roles.log");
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
  const initialSha = git(project, ["rev-parse", "HEAD"]);

  writeFileSync(join(bin, "gh"), [
    "#!/bin/sh",
    "echo \"$@\" >> \"$FAKE_GH_LOG\"",
    "if [ -n \"$FAKE_GH_HOOK\" ] && [ ! -f \"$FAKE_GH_MARKER\" ]; then",
    "  case \"$FAKE_GH_HOOK:$1:$2\" in",
    "    \"issue-view:issue:view\"|\"issue-comment:issue:comment\")",
    "      touch \"$FAKE_GH_MARKER\"",
    "      if [ -n \"$FAKE_GH_RELEASE\" ]; then",
    "        while [ ! -f \"$FAKE_GH_RELEASE\" ]; do sleep 0.05; done",
    "      else",
    "        sleep 0.6",
    "      fi ;;",
    "  esac",
    "fi",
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
  writePi(bin);

  if (options.gitHook) {
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      "if [ \"$1\" = \"add\" ] && [ \"$2\" = \"-A\" ] && [ ! -f \"$FAKE_GIT_MARKER\" ]; then",
      "  touch \"$FAKE_GIT_MARKER\"",
      "  sleep 0.6",
      "fi",
      `exec ${JSON.stringify(REAL_GIT)} "$@"`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "git"), 0o755);
  }

  const emptyConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_GH_LOG", ghLog);
  setEnv(t, "FAKE_GH_HOOK", options.ghHook ?? "");
  setEnv(t, "FAKE_GH_MARKER", join(root, "gh-hook.marker"));
  setEnv(t, "FAKE_GH_RELEASE", "");
  setEnv(t, "FAKE_GIT_MARKER", join(root, "git-hook.marker"));
  setEnv(t, "FAKE_PI_ROLE_LOG", roleLog);
  setEnv(t, "GIT_CONFIG_GLOBAL", emptyConfig);
  setEnv(t, "GIT_CONFIG_SYSTEM", emptyConfig);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    project,
    remote,
    paths,
    initialSha,
    ghLog,
    roleLog,
    ghMarker: join(root, "gh-hook.marker"),
    gitMarker: join(root, "git-hook.marker"),
    release: join(root, "gh-hook.release"),
  };
}

function makeTask(project, id) {
  return {
    id,
    title: "Cancel task",
    brief: "Do the work.",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
}

function pipelineFor(paths) {
  const runner = new SystemProcessRunner();
  return new PiPipelineRunner(process.cwd(), paths, runner, new GhIssuePublisher(runner), 20_000);
}

function readLines(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

test("cancellation during issue lookup stops before branch creation and phases", { timeout: 30_000 }, async (t) => {
  const context = setupFixture(t, { ghHook: "issue-view" });
  const pipeline = pipelineFor(context.paths);
  const running = pipeline.run(makeTask(context.project, "task-before12"), () => {});
  await waitFor(() => existsSync(context.ghMarker), "issue view hook");
  pipeline.cancel("task-before12");
  await assert.rejects(running, (error) => {
    assert.equal(error.code, "task_cancelled");
    return true;
  });
  assert.deepEqual(readLines(context.roleLog), []);
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["branch", "--list", "feat/pi-kit-*"]), "");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  const ghLog = readFileSync(context.ghLog, "utf8");
  assert.match(ghLog, /issue view/);
  assert.doesNotMatch(ghLog, /issue comment|pr create|pr comment|pr ready/);
});

test("cancellation between plan and plan-review blocks later phases and comments", { timeout: 30_000 }, async (t) => {
  const context = setupFixture(t, { ghHook: "issue-comment" });
  const pipeline = pipelineFor(context.paths);
  const taskId = "task-between1";
  const running = pipeline.run(makeTask(context.project, taskId), () => {});
  await waitFor(() => existsSync(context.ghMarker), "issue comment hook");
  pipeline.cancel(taskId);
  await assert.rejects(running, (error) => {
    assert.equal(error.code, "task_cancelled");
    return true;
  });

  assert.deepEqual(readLines(context.roleLog), ["planner.md"]);
  const ghLog = readFileSync(context.ghLog, "utf8");
  assert.equal((ghLog.match(/issue comment/g) ?? []).length, 1);
  assert.doesNotMatch(ghLog, /pr create|pr comment|pr ready/);
  const artifacts = join(context.paths.tasksDirectory, taskId);
  assert.ok(existsSync(join(artifacts, "plan-v1.md")));
  assert.equal(existsSync(join(artifacts, "plan-review-v1.md")), false);
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
});

test("cancellation before build delivery blocks commit, push, and pull request", { timeout: 30_000 }, async (t) => {
  const context = setupFixture(t, { gitHook: true });
  const pipeline = pipelineFor(context.paths);
  const taskId = "task-deliver1";
  const running = pipeline.run(makeTask(context.project, taskId), () => {});
  await waitFor(() => existsSync(context.gitMarker), "git add hook");
  pipeline.cancel(taskId);
  await assert.rejects(running, (error) => {
    assert.equal(error.code, "task_cancelled");
    return true;
  });

  assert.deepEqual(readLines(context.roleLog), ["planner.md", "plan-reviewer.md", "builder.md"]);
  const ghLog = readFileSync(context.ghLog, "utf8");
  assert.doesNotMatch(ghLog, /pr create|pr comment|pr ready/);
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);
  assert.equal(git(context.project, ["rev-list", "--count", "HEAD"]), "1");
  assert.equal(git(context.project, ["log", "-1", "--format=%s"]), "Initial commit");
  assert.equal(git(context.remote, ["branch", "--list", "feat/pi-kit-*"]), "");
  assert.equal(existsSync(join(context.project, "phase-feature.txt")), false);
  const artifacts = join(context.paths.tasksDirectory, taskId);
  assert.ok(existsSync(join(artifacts, "build-v1.md")));
  assert.equal(existsSync(join(artifacts, "code-review-v1.md")), false);
});

test("cancellation from another process stops a running pipeline", { timeout: 30_000 }, async (t) => {
  const context = setupFixture(t, { ghHook: "issue-comment" });
  setEnv(t, "FAKE_GH_RELEASE", context.release);
  writeFileSync(context.paths.projectsFile, JSON.stringify([
    { id: "repo-demo", path: context.project, repository: "owner/demo" },
  ]));
  const repository = new TaskRepository(context.paths.databaseFile);
  const service = new TaskService(
    repository,
    context.paths,
    new PiTaskRunner(process.cwd()),
    { createIssue: async () => ({ number: 7, url: "https://github.com/owner/demo/issues/7" }) },
    () => new Date(),
    pipelineFor(context.paths),
  );
  t.after(async () => {
    await service.dispose();
  });

  const task = service.createTask({ title: "Repo change", brief: "Do the work.", project: "repo-demo" });
  await service.publishIssue(task.id);
  service.approve(task.id);
  await waitFor(() => existsSync(context.ghMarker), "issue comment hook");

  const cli = spawnSync(process.execPath, [resolve("dist/cli.js"), "task", "cancel", task.id], {
    env: { ...process.env, PI_KIT_HOME: context.paths.home },
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.equal(JSON.parse(cli.stdout).status, "cancelled");
  writeFileSync(context.release, "go\n");
  await service.waitForIdle();

  const final = service.getTask(task.id);
  assert.equal(final.status, "cancelled");
  assert.equal(final.output, "");
  assert.deepEqual(readLines(context.roleLog), ["planner.md"]);
  const ghLog = readFileSync(context.ghLog, "utf8");
  assert.equal((ghLog.match(/issue comment/g) ?? []).length, 1);
  assert.doesNotMatch(ghLog, /pr create|pr comment|pr ready/);
  assert.ok(existsSync(join(context.paths.tasksDirectory, task.id, "plan-v1.md")));
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
});
