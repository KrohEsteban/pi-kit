import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { GhIssuePublisher } from "../../dist/infrastructure/gh-issue-publisher.js";
import { PiPipelineRunner } from "../../dist/infrastructure/pi-pipeline-runner.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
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

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-preflight-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, [
    "#!/bin/sh",
    "echo \"$@\" >> \"$FAKE_GH_LOG\"",
    "case \"$1 $2\" in",
    "  \"auth status\") if [ \"$FAKE_GH_AUTH_FAIL\" = \"1\" ]; then echo \"not logged in\" >&2; exit 1; fi; echo \"ok\" ;;",
    "  \"repo view\") if [ \"$FAKE_GH_REPO_FAIL\" = \"1\" ]; then echo \"repository not found\" >&2; exit 1; fi; echo '{\"nameWithOwner\":\"owner/demo\"}' ;;",
    "  \"issue view\") printf '{\"title\":\"Task\",\"body\":\"Body\",\"state\":\"OPEN\",\"url\":\"https://github.com/owner/demo/issues/7\"}\\n' ;;",
    "  \"issue comment\") cat >/dev/null; echo \"\" ;;",
    "  \"pr create\") cat >/dev/null; echo \"https://github.com/owner/demo/pull/55\" ;;",
    "  \"pr comment\") cat >/dev/null; echo \"\" ;;",
    "  \"pr ready\") echo \"\" ;;",
    "  *) echo \"\" ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(fakeGh, 0o755);
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const emptyConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  const ghLog = join(root, "gh.log");
  writeFileSync(ghLog, "");

  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "GIT_CONFIG_GLOBAL", emptyConfig);
  setEnv(t, "GIT_CONFIG_SYSTEM", emptyConfig);
  setEnv(t, "FAKE_GH_LOG", ghLog);
  setEnv(t, "FAKE_GH_AUTH_FAIL", "0");
  setEnv(t, "FAKE_GH_REPO_FAIL", "0");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "home") });
  return { root, paths, ghLog };
}

function initRepo(project, remote, options = {}) {
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-b", "main"]);
  if (options.identity !== false) {
    git(project, ["config", "user.name", "Test"]);
    git(project, ["config", "user.email", "test@example.com"]);
  }
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial commit"]);
  if (remote !== null) {
    git(dirname(project), ["init", "--bare", remote]);
    git(project, ["remote", "add", "origin", remote]);
  }
}

function baseTask(project, overrides = {}) {
  return {
    id: "task-12345678",
    title: "Test task",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
    ...overrides,
  };
}

async function runPipeline(paths, task, progress = []) {
  const runner = new SystemProcessRunner();
  const github = new GhIssuePublisher(runner);
  const pipeline = new PiPipelineRunner(process.cwd(), paths, runner, github);
  try {
    const result = await pipeline.run(task, (patch) => progress.push(patch));
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

test("preflight rejects invalid repositories before switching branches", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const runFailure = async (project, expectedCode, expectedMessage) => {
    const progress = [];
    const { error } = await runPipeline(context.paths, baseTask(project), progress);
    assert.ok(error !== null, `expected ${expectedCode}`);
    assert.equal(error.code, expectedCode);
    assert.match(error.message, expectedMessage);
    assert.deepEqual(progress, [], "preflight failures must not publish pipeline progress");
    return error;
  };
  const assertUntouched = (project, branch = "main") => {
    assert.equal(git(project, ["branch", "--show-current"]), branch);
    assert.equal(git(project, ["branch", "--list", "feat/pi-kit-*"]), "");
  };

  const notRepo = join(context.root, "not-repo");
  mkdirSync(notRepo);
  await runFailure(notRepo, "not_git_repo", /not a git repository/);

  const dirty = join(context.root, "dirty");
  initRepo(dirty, join(context.root, "dirty-remote.git"));
  writeFileSync(join(dirty, "README.md"), "dirty\n");
  await runFailure(dirty, "dirty_worktree", /working tree must be clean/);
  assertUntouched(dirty);

  const detached = join(context.root, "detached");
  initRepo(detached, join(context.root, "detached-remote.git"));
  writeFileSync(join(detached, "second.txt"), "second\n");
  git(detached, ["add", "."]);
  git(detached, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Second"]);
  git(detached, ["checkout", "--detach", "HEAD"]);
  await runFailure(detached, "detached_head", /detached HEAD/);
  assertUntouched(detached, "");
  assert.equal(git(detached, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");

  const noOrigin = join(context.root, "no-origin");
  initRepo(noOrigin, null);
  await runFailure(noOrigin, "missing_origin", /no origin remote/);
  assertUntouched(noOrigin);

  const noIdentity = join(context.root, "no-identity");
  initRepo(noIdentity, join(context.root, "no-identity-remote.git"), { identity: false });
  await runFailure(noIdentity, "missing_git_identity", /missing git user\.name or user\.email/);
  assertUntouched(noIdentity);

  const authFail = join(context.root, "auth-fail");
  initRepo(authFail, join(context.root, "auth-fail-remote.git"));
  process.env.FAKE_GH_AUTH_FAIL = "1";
  await runFailure(authFail, "gh_not_authenticated", /gh is not authenticated for repository owner\/demo/);
  process.env.FAKE_GH_AUTH_FAIL = "0";
  assertUntouched(authFail);
  const authLog = readFileSync(context.ghLog, "utf8");
  assert.match(authLog, /auth status/);
  assert.doesNotMatch(authLog, /issue view/);

  writeFileSync(context.ghLog, "");
  process.env.FAKE_GH_REPO_FAIL = "1";
  await runFailure(authFail, "gh_not_authenticated", /gh cannot access repository owner\/demo/);
  process.env.FAKE_GH_REPO_FAIL = "0";
  assertUntouched(authFail);
  const accessLog = readFileSync(context.ghLog, "utf8");
  assert.match(accessLog, /repo view owner\/demo/);
  assert.doesNotMatch(accessLog, /issue view/);
});

test("delivers a repo_change task using the commit type from the task title", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const envLog = join(context.root, "phase-env.jsonl");
  writeFileSync(envLog, "");
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  setEnv(t, "PI_KIT_ENGINE_TOKEN", "engine-secret");
  setEnv(t, "PI_KIT_WEB_TOKEN", "web-secret");
  setEnv(t, "SEARXNG_SECRET", "search-secret");
  setEnv(t, "CLOUDFLARED_TOKEN", "cloudflare-secret");
  setEnv(t, "OPENAI_API_KEY", "provider-key");
  setEnv(t, "PI_KIT_SEARXNG_PORT", "8899");
  setEnv(t, "PI_KIT_HOME", join(context.root, "home"));
  const project = join(context.root, "project");
  const remote = join(context.root, "remote.git");
  initRepo(project, remote);

  const progress = [];
  const task = baseTask(project, {
    id: "task-abcdef12",
    title: "[FIX] correct the thing.",
    brief: "Fix it.",
  });
  const { result, error } = await runPipeline(context.paths, task, progress);
  assert.equal(error, null, error?.stack ?? "");
  assert.match(result.output, /PR #55 ready/);
  assert.equal(git(project, ["log", "-1", "--format=%s", "feat/pi-kit-task-abc"]), "[FIX] Correct the thing");
  assert.equal(git(project, ["branch", "--show-current"]), "main");
  assert.equal(git(project, ["status", "--porcelain"]), "");
  assert.match(git(project, ["branch", "--list", "feat/pi-kit-task-abc"]), /feat\/pi-kit-task-abc/);
  assert.match(git(remote, ["branch", "--list", "feat/pi-kit-task-abc"]), /feat\/pi-kit-task-abc/);
  assert.ok(progress.some((patch) => patch.baseBranch === "main" && patch.baseSha !== ""));

  const ghLog = readFileSync(context.ghLog, "utf8");
  for (const expected of ["auth status", "repo view owner/demo", "issue view 7", "pr create", "pr ready"]) {
    assert.ok(ghLog.includes(expected), `missing gh call ${expected}`);
  }

  const phaseEnvs = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(phaseEnvs.length, 4);
  const phases = new Set();
  for (const entry of phaseEnvs) {
    for (const secret of ["PI_KIT_ENGINE_TOKEN", "PI_KIT_WEB_TOKEN", "SEARXNG_SECRET", "CLOUDFLARED_TOKEN"]) {
      assert.ok(!(secret in entry), `${secret} must not reach pipeline phases`);
    }
    phases.add(entry.PI_KIT_PHASE_MODE);
    assert.equal(entry.OPENAI_API_KEY, "provider-key");
    assert.equal(entry.PI_KIT_SEARXNG_PORT, "8899");
    assert.equal(entry.PI_KIT_HOME, join(context.root, "home"));
    assert.ok(!("PI_KIT_DREAM_MODE" in entry));
  }
  assert.deepEqual([...phases].sort(), ["build", "code-review", "plan", "plan-review"]);
});
