import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { GhIssuePublisher } from "../../dist/infrastructure/gh-issue-publisher.js";
import { PiPipelineRunner } from "../../dist/infrastructure/pi-pipeline-runner.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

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

function writePi(bin, source) {
  const script = join(bin, "pi-script.mjs");
  writeFileSync(script, source);
  const wrapper = join(bin, "pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
}

function setupFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-restore-test-"));
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const ghLog = join(root, "gh.log");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(ghLog, "");

  git(root, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.name", "Test"]);
  git(project, ["config", "user.email", "test@example.com"]);
  if (options.ignored) writeFileSync(join(project, ".gitignore"), "ignored.log\n");
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  git(project, ["remote", "add", "origin", remote]);
  if (options.ignored) writeFileSync(join(project, "ignored.log"), "keep me\n");
  const initialSha = git(project, ["rev-parse", "HEAD"]);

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
  setEnv(t, "GIT_CONFIG_GLOBAL", emptyConfig);
  setEnv(t, "GIT_CONFIG_SYSTEM", emptyConfig);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, remote, bin, paths, initialSha, ghLog };
}

function task(project, id, title) {
  return {
    id,
    title,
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

const SUCCESS_PI = `
import { writeFileSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
if (role.endsWith("planner.md")) process.stdout.write("# Plan\\n");
else if (role.endsWith("plan-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
else if (role.endsWith("builder.md")) {
  writeFileSync("phase-feature.txt", "built\\n");
  process.stdout.write("built summary\\n");
} else if (role.endsWith("code-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
`;

test("restores base branch after success and the next task starts from the original base commit", { timeout: 60_000 }, async (t) => {
  const context = setupFixture(t);
  writePi(context.bin, SUCCESS_PI);
  const pipeline = pipelineFor(context.paths);

  const firstProgress = [];
  const first = await pipeline.run(task(context.project, "task-first123", "Repo change"), (patch) => firstProgress.push(patch));
  assert.match(first.output, /PR #55 ready/);
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);
  assert.equal(existsSync(join(context.project, "phase-feature.txt")), false);
  assert.equal(git(context.project, ["show", "feat/pi-kit-task-fir:phase-feature.txt"]), "built");
  assert.match(git(context.remote, ["branch", "--list", "feat/pi-kit-task-fir"]), /feat\/pi-kit-task-fir/);
  const firstMerged = Object.assign({}, ...firstProgress);
  assert.equal(firstMerged.baseBranch, "main");
  assert.equal(firstMerged.baseSha, context.initialSha);
  assert.equal(firstMerged.branch, "feat/pi-kit-task-fir");
  assert.equal(firstMerged.prNumber, 55);
  assert.equal(firstMerged.prUrl, "https://github.com/owner/demo/pull/55");

  const secondProgress = [];
  const second = await pipeline.run(task(context.project, "task-second2", "[FIX] second thing."), (patch) => secondProgress.push(patch));
  assert.match(second.output, /PR #55 ready/);
  assert.ok(secondProgress.some((patch) =>
    patch.baseBranch === "main" && patch.baseSha === context.initialSha && patch.branch === "feat/pi-kit-task-sec"));
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);
  assert.equal(git(context.project, ["log", "-1", "--format=%s", "feat/pi-kit-task-sec"]), "[FIX] Second thing");
  assert.match(git(context.remote, ["branch", "--list", "feat/pi-kit-task-sec"]), /feat\/pi-kit-task-sec/);
});

test("failed pipeline returns to base and removes pipeline changes without touching pre-existing files", { timeout: 60_000 }, async (t) => {
  const context = setupFixture(t, { ignored: true });
  writePi(context.bin, `
import { writeFileSync, writeSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
if (role.endsWith("planner.md")) process.stdout.write("# Plan\\n");
else if (role.endsWith("plan-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
else if (role.endsWith("builder.md")) {
  writeFileSync("README.md", "dirty change\\n");
  writeFileSync("scratch.txt", "temporary\\n");
  writeSync(2, "build failed\\n");
  process.exit(1);
}
`);
  const pipeline = pipelineFor(context.paths);
  await assert.rejects(() => pipeline.run(task(context.project, "task-fail1234", "Failing task"), () => {}), (error) => {
    assert.equal(error.code, "phase_failed");
    assert.match(error.message, /build failed/);
    return true;
  });

  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);
  assert.equal(readFileSync(join(context.project, "README.md"), "utf8"), "# demo\n");
  assert.equal(existsSync(join(context.project, "scratch.txt")), false);
  assert.equal(readFileSync(join(context.project, "ignored.log"), "utf8"), "keep me\n");
  assert.match(git(context.project, ["branch", "--list", "feat/pi-kit-task-fai"]), /feat\/pi-kit-task-fai/);
});

test("cancelled pipeline returns to base and removes partial pipeline changes", { timeout: 60_000 }, async (t) => {
  const context = setupFixture(t);
  writePi(context.bin, `
import { writeFileSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
if (role.endsWith("planner.md")) process.stdout.write("# Plan\\n");
else if (role.endsWith("plan-reviewer.md")) process.stdout.write("VERDICT: APPROVE\\n");
else if (role.endsWith("builder.md")) {
  writeFileSync("generated.txt", "partial\\n");
  process.stdout.write("building\\n");
  setInterval(() => {}, 1000);
}
`);
  const pipeline = pipelineFor(context.paths);
  const running = pipeline.run(task(context.project, "task-cancel12", "Cancelled task"), () => {});
  await waitFor(() => existsSync(join(context.project, "generated.txt")), "builder output");
  pipeline.cancel("task-cancel12");
  await assert.rejects(running, (error) => {
    assert.equal(error.code, "task_cancelled");
    return true;
  });

  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);
  assert.equal(existsSync(join(context.project, "generated.txt")), false);
  assert.equal(readFileSync(join(context.project, "README.md"), "utf8"), "# demo\n");
});

test("unsafe restoration fails with repository state and preserves the original error", { timeout: 60_000 }, async (t) => {
  const context = setupFixture(t);
  writePi(context.bin, `
import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
const role = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
if (role.endsWith("planner.md")) {
  const switched = spawnSync("git", ["switch", "main"], { cwd: process.cwd(), encoding: "utf8" });
  if (switched.status !== 0) {
    writeSync(2, switched.stderr);
    process.exit(1);
  }
  process.stdout.write("# Plan\\n");
} else if (role.endsWith("plan-reviewer.md")) {
  process.stdout.write("VERDICT: COMMENT\\n\\nCannot conclude.\\n");
}
`);
  const pipeline = pipelineFor(context.paths);
  await assert.rejects(() => pipeline.run(task(context.project, "task-unsafe1", "Unsafe task"), () => {}), (error) => {
    assert.equal(error.code, "restore_unsafe");
    assert.match(error.message, /Plan review verdict: COMMENT/);
    assert.match(error.message, /expected the task branch feat\/pi-kit-task-uns/);
    assert.ok(error.message.includes(context.project), "restoration error must name the repository");
    assert.match(error.message, /branch main/);
    assert.match(error.message, /status: clean/);
    return true;
  });
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
});
