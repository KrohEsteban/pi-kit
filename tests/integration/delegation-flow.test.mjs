import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DirectoryLocks } from "../../dist/application/directory-locks.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const ROLES = loadRoleRegistry(process.cwd());
const DEVELOPER_PLAN_TOOLS = ROLES.get("developer-plan").tools.join(",");
const DEVELOPER_BUILD_TOOLS = ROLES.get("developer-build").tools.join(",");
const REVIEWER_TOOLS = ROLES.get("reviewer").tools.join(",");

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
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegation-flow-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const counterDir = join(root, "counters");
  const argsLog = join(root, "pi-args.jsonl");
  const promptLog = join(root, "pi-prompts.jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(counterDir, { recursive: true });

  git(root, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  git(project, ["remote", "add", "origin", remote]);
  const initialSha = git(project, ["rev-parse", "HEAD"]);

  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_PI_ARGS_APPEND", argsLog);
  setEnv(t, "FAKE_PROMPT_LOG", promptLog);
  setEnv(t, "FAKE_COUNTER_DIR", counterDir);
  setEnv(t, "FAKE_REVIEW_REJECTS", "1");

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const locks = new DirectoryLocks();
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    locks,
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, project, remote, binary: bin, paths, locks, runtime, initialSha, argsLog, promptLog };
}

test("orchestrator-driven developer/reviewer loop and artifacts", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const task = "Add a delegated feature file with verification.";
  const plan = "# Plan\n\n1. Create delegated-feature.txt and verify it exists.";
  const progress = [];
  const record = (message) => progress.push(message);

  const planRequest = context.runtime.validate({
    role: "developer",
    mode: "plan",
    directory: context.project,
    task,
  });
  const firstPlan = await context.runtime.run("chat-flow", planRequest, record);
  assert.match(firstPlan.output, /^# Plan/);
  assert.equal(firstPlan.baseSha, context.initialSha);
  assert.equal(firstPlan.role, "developer");
  assert.equal(firstPlan.mode, "plan");

  const revisedPlan = await context.runtime.run(
    "chat-flow",
    context.runtime.validate({
      role: "developer",
      mode: "plan",
      directory: context.project,
      task,
      feedback: "Keep the verification step explicit.",
    }),
    record,
  );
  assert.match(revisedPlan.output, /# Plan/);

  const build = await context.runtime.run(
    "chat-flow",
    context.runtime.validate({
      role: "developer",
      mode: "build",
      directory: context.project,
      task,
      plan,
    }),
    record,
  );
  assert.match(build.output, /implemented delegated feature/);
  assert.equal(build.baseSha, context.initialSha);
  assert.equal(readFileSync(join(context.project, "delegated-feature.txt"), "utf8"), "built pass 1\n");

  const firstReview = await context.runtime.run(
    "chat-flow",
    context.runtime.validate({
      role: "reviewer",
      directory: context.project,
      task,
      plan,
    }),
    record,
  );
  assert.match(firstReview.output, /VERDICT: REQUEST CHANGES/);
  assert.equal(firstReview.baseSha, context.initialSha);
  assert.equal(firstReview.review?.action, "request_changes");
  assert.equal(firstReview.review?.verdict, "REQUEST CHANGES");
  assert.deepEqual(firstReview.review?.blocking, ["fix the implementation."]);
  assert.equal(firstReview.review?.question, null);
  assert.equal(readFileSync(join(context.project, "delegated-feature.txt"), "utf8"), "built pass 1\n");

  const rework = await context.runtime.run(
    "chat-flow",
    context.runtime.validate({
      role: "developer",
      mode: "build",
      directory: context.project,
      task,
      plan,
      feedback: "- fix the implementation",
    }),
    record,
  );
  assert.match(rework.output, /implemented delegated feature/);
  assert.equal(rework.baseSha, context.initialSha);
  assert.equal(readFileSync(join(context.project, "delegated-feature.txt"), "utf8"), "built pass 2\n");

  const review = await context.runtime.run(
    "chat-flow",
    context.runtime.validate({
      role: "reviewer",
      directory: context.project,
      task,
      plan,
    }),
    record,
  );
  assert.match(review.output, /VERDICT: APPROVE/);
  assert.equal(review.baseSha, context.initialSha);
  assert.equal(review.review?.action, "approved");
  assert.equal(review.review?.verdict, "APPROVE");
  assert.equal(review.review?.question, null);
  assert.equal(readFileSync(join(context.project, "delegated-feature.txt"), "utf8"), "built pass 2\n");

  assert.equal(progress.filter((message) => message.includes("developer (plan) started")).length, 2);
  assert.equal(progress.filter((message) => message.includes("developer (build) started")).length, 2);
  assert.equal(progress.filter((message) => message.includes("reviewer started")).length, 2);

  const runs = readdirSync(context.paths.agentRunsDirectory);
  assert.equal(runs.length, 6);
  for (const runId of runs) {
    const directory = join(context.paths.agentRunsDirectory, runId);
    assert.ok(existsSync(join(directory, "prompt.md")));
    assert.ok(existsSync(join(directory, "output.md")));
    const meta = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
    assert.equal(meta.status, "completed");
    assert.equal(meta.chatId, "chat-flow");
    assert.equal(meta.directory, context.project);
    assert.equal(meta.finishedAt !== null, true);
  }

  const argsLines = readFileSync(context.argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(argsLines.length, 6);
  const roles = argsLines.map((args) => args[args.indexOf("--append-system-prompt") + 1].split("/").at(-1));
  assert.deepEqual(roles, [
    "developer.md",
    "developer.md",
    "developer.md",
    "reviewer.md",
    "developer.md",
    "reviewer.md",
  ]);
  for (const args of argsLines) {
    assert.ok(!args.includes("--print"));
    assert.equal(args[args.indexOf("--mode") + 1], "rpc");
    assert.ok(args.includes("--no-session"));
    assert.ok(args.includes("--no-context-files"));
    assert.ok(args.includes("--no-extensions"));
    assert.ok(args.includes("--extension"));
    assert.ok(args.includes("--tools"));
    assert.ok(!args.some((arg) => arg.includes("Task:")), "prompts travel over stdin, not argv");
  }
  assert.equal(argsLines[0][argsLines[0].indexOf("--tools") + 1], DEVELOPER_PLAN_TOOLS);
  assert.equal(argsLines[1][argsLines[1].indexOf("--tools") + 1], DEVELOPER_PLAN_TOOLS);
  assert.equal(argsLines[2][argsLines[2].indexOf("--tools") + 1], DEVELOPER_BUILD_TOOLS);
  assert.equal(argsLines[3][argsLines[3].indexOf("--tools") + 1], REVIEWER_TOOLS);
  const prompts = readFileSync(context.promptLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(prompts.length, 6);
  assert.deepEqual(prompts.map((prompt) => prompt.role), [
    "developer",
    "developer",
    "developer",
    "reviewer",
    "developer",
    "reviewer",
  ]);
  assert.match(prompts[1].message, /Keep the verification step explicit/);
  assert.match(prompts[2].message, /Approved plan:/);
  assert.match(prompts[3].message, new RegExp(`Base commit: ${context.initialSha}`));
  assert.match(prompts[4].message, /Review findings to address:/);
  assert.match(prompts[4].message, /fix the implementation/);
  assert.match(prompts[5].message, new RegExp(`Base commit: ${context.initialSha}`));
});

test("delegation works in a non-git directory and rejects concurrent runs on one directory", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const plain = join(context.root, "plain");
  mkdirSync(plain, { recursive: true });
  const result = await context.runtime.run(
    "chat-plain",
    context.runtime.validate({
      role: "developer",
      mode: "plan",
      directory: plain,
      task: "Plan a change in a plain directory.",
    }),
  );
  assert.equal(result.baseSha, null);
  assert.match(result.output, /# Plan/);

  const pidFile = join(context.root, "delegate.pid");
  setEnv(t, "FAKE_DELEGATE_HANG", "1");
  setEnv(t, "FAKE_DELEGATE_PID_FILE", pidFile);
  const hanging = context.runtime.run(
    "chat-busy",
    context.runtime.validate({
      role: "developer",
      mode: "plan",
      directory: context.project,
      task: "Hang while testing concurrency.",
    }),
  );
  const deadline = Date.now() + 10_000;
  while (!existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
  assert.ok(existsSync(pidFile), "hanging delegated child must start");
  await assert.rejects(
    () => context.runtime.run(
      "chat-other",
      context.runtime.validate({
        role: "developer",
        mode: "plan",
        directory: context.project,
        task: "Second run in the same directory.",
      }),
    ),
    (error) => {
      assert.equal(error.code, "delegation_busy");
      assert.equal(error.httpStatus, 409);
      return true;
    },
  );
  context.runtime.cancelChat("chat-busy");
  await assert.rejects(() => hanging, (error) => {
    assert.equal(error.code, "delegation_cancelled");
    return true;
  });
});

test("same-tick runs reserve the directory synchronously", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const request = (task) => context.runtime.validate({
    role: "developer",
    mode: "plan",
    directory: context.project,
    task,
  });
  const first = context.runtime.run("chat-race-a", request("First same-tick plan."));
  const second = context.runtime.run("chat-race-b", request("Second same-tick plan."));
  await assert.rejects(() => second, (error) => {
    assert.equal(error.code, "delegation_busy");
    assert.equal(error.httpStatus, 409);
    return true;
  });
  const firstResult = await first;
  assert.match(firstResult.output, /# Plan/);
  assert.equal(context.runtime.isDirectoryBusy(context.project), false);
  assert.equal(context.locks.isLocked(context.project), false);
});

test("cancellation during base-SHA resolution prevents spawning and releases the directory", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  let releaseResolve = () => {};
  const gate = new Promise((resolvePromise) => { releaseResolve = resolvePromise; });
  const blockingRunner = {
    async run(command, args) {
      if (command === "git" && args.join(" ") === "rev-parse --is-inside-work-tree") {
        await gate;
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  };
  const runtime = new PiDelegationRuntime(process.cwd(), context.paths, blockingRunner, {
    baseEnv: process.env,
  });
  const pending = runtime.run(
    "chat-early-cancel",
    runtime.validate({
      role: "developer",
      mode: "plan",
      directory: context.project,
      task: "Cancel while resolving base SHA.",
    }),
  );
  runtime.cancelChat("chat-early-cancel");
  releaseResolve();
  await assert.rejects(() => pending, (error) => {
    assert.equal(error.code, "delegation_cancelled");
    return true;
  });
  assert.equal(runtime.isDirectoryBusy(context.project), false);
  const spawnedBefore = existsSync(context.argsLog) ? readFileSync(context.argsLog, "utf8").trim() : "";
  assert.equal(spawnedBefore, "", "cancelled run must not spawn a delegated child");

  const next = await runtime.run(
    "chat-after-cancel",
    runtime.validate({
      role: "developer",
      mode: "plan",
      directory: context.project,
      task: "Run after a cancelled early start.",
    }),
  );
  assert.match(next.output, /# Plan/);
});
