import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { delegationBaseContextKey } from "../../dist/domain/delegation-base.js";
import { FileDelegationBaseStore } from "../../dist/infrastructure/delegation-base-store.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function initGitProject(project) {
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  return git(project, ["rev-parse", "HEAD"]);
}

function commitFile(project, name, content, message) {
  writeFileSync(join(project, name), content);
  git(project, ["add", "--", name]);
  git(project, ["commit", "-m", message]);
  return git(project, ["rev-parse", "HEAD"]);
}

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegation-base-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  const counterDir = join(root, "counters");
  const argsLog = join(root, "pi-args.jsonl");
  const promptLog = join(root, "pi-prompts.jsonl");
  const outputsFile = join(root, "review-outputs.json");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(counterDir, { recursive: true });
  writeFileSync(argsLog, "");
  writeFileSync(promptLog, "");
  writeFileSync(outputsFile, "[]");
  const initialSha = initGitProject(project);

  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_PI_ARGS_APPEND", argsLog);
  setEnv(t, "FAKE_PROMPT_LOG", promptLog);
  setEnv(t, "FAKE_COUNTER_DIR", counterDir);
  setEnv(t, "FAKE_REVIEW_OUTPUTS_FILE", outputsFile);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    home,
    project,
    paths,
    runtime,
    initialSha,
    argsLog,
    promptLog,
    outputsFile,
    recordPrompt: (record) => writeFileSync(outputsFile, JSON.stringify(record)),
    prompts() {
      return readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    argsCount() {
      return readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).length;
    },
  };
}

function planRequest(runtime, project, task, extra = {}) {
  return runtime.validate({
    role: "developer",
    mode: "plan",
    directory: project,
    task,
    ...extra,
  });
}

function buildRequest(runtime, project, task, plan = "# Plan\n\n1. Implement and verify.", extra = {}) {
  return runtime.validate({
    role: "developer",
    mode: "build",
    directory: project,
    task,
    plan,
    ...extra,
  });
}

function reviewRequest(runtime, project, task, plan = "# Plan\n\n1. Implement and verify.", extra = {}) {
  return runtime.validate({
    role: "reviewer",
    directory: project,
    task,
    plan,
    ...extra,
  });
}

function readBaseEntries(paths) {
  return JSON.parse(readFileSync(paths.delegationBaseFile, "utf8"));
}

function readMeta(result) {
  return JSON.parse(readFileSync(join(result.artifactDirectory, "meta.json"), "utf8"));
}

async function waitFor(check, description, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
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

async function stopEngine(child) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("tasks capture fresh bases per chat and task while plan and build share a base across HEAD changes", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const taskA = "Task alpha";
  const taskB = "Task beta";

  const planA = await context.runtime.run(
    "chat-1",
    planRequest(context.runtime, context.project, taskA),
  );
  assert.equal(planA.baseSha, context.initialSha);

  const firstCommit = commitFile(context.project, "first.txt", "first\n", "first task commit");
  const planB = await context.runtime.run(
    "chat-1",
    planRequest(context.runtime, context.project, taskB),
  );
  assert.equal(planB.baseSha, firstCommit);

  const secondCommit = commitFile(context.project, "second.txt", "second\n", "second task commit");
  const planAOtherChat = await context.runtime.run(
    "chat-2",
    planRequest(context.runtime, context.project, taskA),
  );
  assert.equal(planAOtherChat.baseSha, secondCommit);

  const thirdCommit = commitFile(context.project, "third.txt", "third\n", "third commit");
  assert.notEqual(thirdCommit, secondCommit);
  const buildAOtherChat = await context.runtime.run(
    "chat-2",
    buildRequest(context.runtime, context.project, taskA),
  );
  assert.equal(buildAOtherChat.baseSha, secondCommit);
  assert.equal(readMeta(buildAOtherChat).baseSha, secondCommit);
  assert.match(buildAOtherChat.output, /implemented delegated feature/);

  const buildAChatOne = await context.runtime.run(
    "chat-1",
    buildRequest(context.runtime, context.project, taskA),
  );
  assert.equal(buildAChatOne.baseSha, context.initialSha);

  const file = readBaseEntries(context.paths);
  assert.equal(file.version, 1);
  assert.equal(file.entries.length, 3);
  const byKey = new Map(file.entries.map((entry) => [entry.contextKey, entry]));
  assert.equal(
    byKey.get(delegationBaseContextKey({ chatId: "chat-1", directory: context.project, task: taskA })).baseSha,
    context.initialSha,
  );
  assert.equal(
    byKey.get(delegationBaseContextKey({ chatId: "chat-1", directory: context.project, task: taskB })).baseSha,
    firstCommit,
  );
  assert.equal(
    byKey.get(delegationBaseContextKey({ chatId: "chat-2", directory: context.project, task: taskA })).baseSha,
    secondCommit,
  );
});

test("explicit baseSha overrides and updates persisted records for developer and reviewer", { timeout: 60_000 }, async (t) => {
  let nowMs = Date.parse("2026-12-21T12:00:00.000Z");
  const context = setup(t, { now: () => new Date(nowMs) });
  const secondSha = commitFile(context.project, "second.txt", "second\n", "second commit");
  const task = "Explicit base override task";

  const plan = await context.runtime.run(
    "chat-explicit",
    planRequest(context.runtime, context.project, task, { baseSha: context.initialSha }),
  );
  assert.equal(plan.baseSha, context.initialSha);
  assert.equal(readMeta(plan).baseSha, context.initialSha);
  const contextKey = delegationBaseContextKey({
    chatId: "chat-explicit",
    directory: context.project,
    task,
  });
  let record = new FileDelegationBaseStore(context.paths.delegationBaseFile).get(contextKey);
  assert.equal(record.baseSha, context.initialSha);
  assert.equal(record.updatedAt, "2026-12-21T12:00:00.000Z");

  nowMs += 1_000;
  const build = await context.runtime.run(
    "chat-explicit",
    buildRequest(context.runtime, context.project, task, "# Plan\n\n1. Build.", { baseSha: secondSha }),
  );
  assert.equal(build.baseSha, secondSha);
  assert.equal(readMeta(build).baseSha, secondSha);
  record = new FileDelegationBaseStore(context.paths.delegationBaseFile).get(contextKey);
  assert.equal(record.baseSha, secondSha);
  assert.equal(record.updatedAt, "2026-12-21T12:00:01.000Z");

  const review = await context.runtime.run(
    "chat-explicit",
    reviewRequest(context.runtime, context.project, task),
  );
  assert.equal(review.baseSha, secondSha);
  assert.equal(readMeta(review).baseSha, secondSha);
  assert.match(context.prompts().at(-1).message, new RegExp(`Base commit: ${secondSha}`));

  const overridden = await context.runtime.run(
    "chat-explicit",
    reviewRequest(context.runtime, context.project, task, "# Plan\n\n1. Review.", {
      baseSha: context.initialSha,
    }),
  );
  assert.equal(overridden.baseSha, context.initialSha);
  assert.equal(readMeta(overridden).baseSha, context.initialSha);
  assert.match(context.prompts().at(-1).message, new RegExp(`Base commit: ${context.initialSha}`));

  const persistedOverride = await context.runtime.run(
    "chat-explicit",
    reviewRequest(context.runtime, context.project, task),
  );
  assert.equal(persistedOverride.baseSha, context.initialSha);
  const file = readBaseEntries(context.paths);
  const matching = file.entries.filter((entry) => entry.contextKey === contextKey);
  assert.equal(matching.length, 1);
  assert.equal(matching[0].baseSha, context.initialSha);
});

test("commit between build and review keeps the stored base and reviewer prompt covers committed plus uncommitted changes", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const task = "Commit between build and review";
  await context.runtime.run("chat-commit-review", planRequest(context.runtime, context.project, task));
  const build = await context.runtime.run(
    "chat-commit-review",
    buildRequest(context.runtime, context.project, task),
  );
  assert.equal(build.baseSha, context.initialSha);

  git(context.project, ["add", "--", "delegated-feature.txt"]);
  git(context.project, ["commit", "-m", "commit built feature"]);
  const committedSha = git(context.project, ["rev-parse", "HEAD"]);
  assert.notEqual(committedSha, context.initialSha);
  writeFileSync(join(context.project, "uncommitted-note.txt"), "still uncommitted\n");

  const progress = [];
  const review = await context.runtime.run(
    "chat-commit-review",
    reviewRequest(context.runtime, context.project, task),
    (message, meta) => progress.push({ message, ...meta }),
  );
  assert.equal(review.baseSha, context.initialSha);
  assert.equal(readMeta(review).baseSha, context.initialSha);
  const prompt = context.prompts().at(-1).message;
  assert.match(prompt, new RegExp(`Base commit: ${context.initialSha}`));
  assert.match(prompt, /committed and uncommitted/i);
  assert.match(prompt, /git diff <base>\.\.HEAD/);
  assert.match(prompt, /never infer the base commit from HEAD/i);
  const start = progress.find((event) => event.kind === "start");
  assert.ok(start);
  assert.match(start.message, /delegated-feature\.txt/);
  assert.match(start.message, /uncommitted-note\.txt/);
  const end = progress.find((event) => event.kind === "end");
  assert.ok(end);
  assert.match(end.message, /delegated-feature\.txt/);
  assert.match(end.message, /uncommitted-note\.txt/);
});

test("a fresh runtime instance reuses the persisted task base after a restart", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const task = "Runtime restart task";
  const plan = await context.runtime.run(
    "chat-runtime-restart",
    planRequest(context.runtime, context.project, task),
  );
  assert.equal(plan.baseSha, context.initialSha);
  commitFile(context.project, "after-plan.txt", "after plan\n", "commit after plan");

  const restarted = new PiDelegationRuntime(process.cwd(), context.paths, new SystemProcessRunner(), {
    baseEnv: process.env,
  });
  const review = await restarted.run(
    "chat-runtime-restart",
    reviewRequest(restarted, context.project, task),
  );
  assert.equal(review.baseSha, context.initialSha);
  assert.equal(readMeta(review).baseSha, context.initialSha);
  assert.match(context.prompts().at(-1).message, new RegExp(`Base commit: ${context.initialSha}`));
});

test("engine restart preserves the persisted task base", { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegation-base-engine-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const initialSha = initGitProject(project);
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  let port = 22_300 + Math.floor(Math.random() * 300);
  const engineToken = "c".repeat(64);
  let engine = null;
  const task = "Engine restart task";

  const start = async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    engine = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        PI_KIT_HOME: home,
        PI_KIT_ENGINE_BIND: "127.0.0.1",
        PI_KIT_ENGINE_PORT: String(port),
        PI_KIT_ENGINE_TOKEN: engineToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitFor(async () => {
      const health = await fetch(`${baseUrl}/healthz`);
      return health.ok && existsSync(join(home, "run", "delegation.json"));
    }, "engine health and credential");
    return baseUrl;
  };

  const stop = async () => {
    await stopEngine(engine);
    engine = null;
    port += 1;
  };

  t.after(async () => {
    await stopEngine(engine);
    rmSync(root, { recursive: true, force: true });
  });

  const postDelegation = async (baseUrl, body, token) => {
    const response = await fetch(`${baseUrl}/v1/delegations`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const records = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return records.find((record) => record.type === "result").result;
  };

  let baseUrl = await start();
  let credential = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));
  const plan = await postDelegation(baseUrl, {
    role: "developer",
    mode: "plan",
    directory: project,
    task,
    sessionId: "engine-chat",
    sessionMode: "tui",
  }, credential.token);
  assert.equal(plan.baseSha, initialSha);
  await stop();

  commitFile(project, "engine-restart.txt", "after plan\n", "commit before engine restart");
  baseUrl = await start();
  credential = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));
  const review = await postDelegation(baseUrl, {
    role: "reviewer",
    directory: project,
    task,
    plan: "# Plan\n\n1. Implement and verify.",
    sessionId: "engine-chat",
    sessionMode: "tui",
  }, credential.token);
  assert.equal(review.baseSha, initialSha);
  const meta = JSON.parse(readFileSync(join(review.artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.baseSha, initialSha);
});

test("non-git directory captures no base and reviewer fails closed with delegation_base_required", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const plain = join(context.root, "plain");
  mkdirSync(plain, { recursive: true });
  const task = "Task in a non-git directory";
  const plan = await context.runtime.run(
    "chat-non-git",
    planRequest(context.runtime, plain, task),
  );
  assert.equal(plan.baseSha, null);
  assert.equal(readMeta(plan).baseSha, null);
  assert.equal(existsSync(context.paths.delegationBaseFile), false, "non-git developer run must not record a base");

  const argsBefore = context.argsCount();
  await assert.rejects(
    () => context.runtime.run(
      "chat-non-git",
      reviewRequest(context.runtime, plain, task),
    ),
    (error) => {
      assert.equal(error.code, "delegation_base_required");
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
  assert.equal(context.argsCount(), argsBefore, "reviewer without a base must not spawn a child");
});

test("standalone reviewer without a base rejects delegation_base_required before spawning or resolving HEAD", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const calls = [];
  let childCalls = 0;
  const runner = {
    async run(command, args) {
      calls.push(`${command} ${args.join(" ")}`);
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const runtime = new PiDelegationRuntime(process.cwd(), context.paths, runner, {
    baseEnv: process.env,
    baseStore: new FileDelegationBaseStore(context.paths.delegationBaseFile),
    childRunner: {
      async run() {
        childCalls += 1;
        throw new Error("child must not run");
      },
    },
  });
  const argsBefore = context.argsCount();
  await assert.rejects(
    () => runtime.run(
      "chat-standalone-review",
      reviewRequest(runtime, context.project, "Standalone review without base"),
    ),
    (error) => {
      assert.equal(error.code, "delegation_base_required");
      assert.equal(error.httpStatus, 400);
      assert.match(error.message, /baseSha/);
      assert.match(error.message, /never assumes HEAD/i);
      return true;
    },
  );
  assert.deepEqual(calls, []);
  assert.equal(childCalls, 0);
  assert.equal(context.argsCount(), argsBefore);
  assert.deepEqual(readdirSync(context.paths.agentRunsDirectory), []);
});

test("orchestrator-driven rework preserves the stored base across commits", { timeout: 90_000 }, async (t) => {
  const context = setup(t);
  setEnv(t, "FAKE_DELEGATION_COMMIT_BUILDS", "1");
  context.recordPrompt([
    "VERDICT: REQUEST CHANGES\n\nBlocking findings:\n- `src/a.ts:1` fix the bug\n\nNon-blocking findings: none.\nOut-of-scope findings: none.\n",
    "VERDICT: APPROVE\n\nBlocking findings: none.\nNon-blocking findings: none.\nOut-of-scope findings: none.\n",
  ]);
  const task = "Rework keeps base";
  const plan = await context.runtime.run(
    "chat-rework-base",
    planRequest(context.runtime, context.project, task),
  );
  assert.equal(plan.baseSha, context.initialSha);

  const firstReview = await context.runtime.run(
    "chat-rework-base",
    reviewRequest(context.runtime, context.project, task),
  );
  assert.equal(firstReview.review?.action, "request_changes");
  assert.equal(firstReview.baseSha, context.initialSha);
  assert.equal(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);

  const build = await context.runtime.run(
    "chat-rework-base",
    buildRequest(context.runtime, context.project, task, "# Plan\n\n1. Implement and verify.", {
      feedback: "- `src/a.ts:1` fix the bug",
      baseSha: context.initialSha,
    }),
  );
  assert.equal(build.baseSha, context.initialSha);
  assert.notEqual(git(context.project, ["rev-parse", "HEAD"]), context.initialSha);

  const review = await context.runtime.run(
    "chat-rework-base",
    reviewRequest(context.runtime, context.project, task),
  );
  assert.equal(review.review?.action, "approved");
  assert.equal(review.baseSha, context.initialSha);

  const prompts = context.prompts();
  const reviewerPrompts = prompts.filter((entry) => entry.role === "reviewer");
  assert.equal(reviewerPrompts.length, 2);
  for (const entry of reviewerPrompts) {
    assert.match(entry.message, new RegExp(`Base commit: ${context.initialSha}`));
  }
  const runIds = readdirSync(context.paths.agentRunsDirectory);
  assert.equal(runIds.length, 4);
  for (const runId of runIds) {
    const meta = JSON.parse(readFileSync(join(context.paths.agentRunsDirectory, runId, "meta.json"), "utf8"));
    assert.equal(meta.baseSha, context.initialSha);
  }
});

test("drift probes exclude a prior task commit while counting pre-existing uncommitted changes", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const priorTask = "Prior task";
  const nextTask = "Next task";
  const priorPlan = await context.runtime.run(
    "chat-drift-base",
    planRequest(context.runtime, context.project, priorTask),
  );
  assert.equal(priorPlan.baseSha, context.initialSha);
  const priorCommit = commitFile(
    context.project,
    "prior-task.txt",
    "prior task\n",
    "commit prior task",
  );
  writeFileSync(join(context.project, "pre-existing.txt"), "pre-existing\n");

  const progress = [];
  const build = await context.runtime.run(
    "chat-drift-base",
    buildRequest(context.runtime, context.project, nextTask),
    (message, meta) => progress.push({ message, ...meta }),
  );
  assert.equal(build.baseSha, priorCommit);
  const start = progress.find((event) => event.kind === "start");
  assert.ok(start);
  assert.match(start.message, /pre-existing\.txt/);
  assert.doesNotMatch(start.message, /prior-task\.txt/);
  const end = progress.find((event) => event.kind === "end");
  assert.ok(end);
  assert.match(end.message, /pre-existing\.txt/);
  assert.match(end.message, /delegated-feature\.txt/);
  assert.doesNotMatch(end.message, /prior-task\.txt/);
});

test("corrupt and evicted records are never reused and reviewer never falls back to HEAD", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const task = "Corrupt or evicted base";
  const plan = await context.runtime.run(
    "chat-corrupt-base",
    planRequest(context.runtime, context.project, task),
  );
  assert.equal(plan.baseSha, context.initialSha);
  const argsBefore = context.argsCount();

  writeFileSync(context.paths.delegationBaseFile, "{ corrupt\n", { mode: 0o600 });
  await assert.rejects(
    () => context.runtime.run(
      "chat-corrupt-base",
      reviewRequest(context.runtime, context.project, task),
    ),
    (error) => {
      assert.equal(error.code, "delegation_base_required");
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
  assert.equal(context.argsCount(), argsBefore, "missing base must not spawn a reviewer child");

  const entries = Array.from({ length: 256 }, (_, index) => ({
    contextKey: sha256(`evicted-context-${index}`),
    taskFingerprint: sha256(`evicted-task-${index}`),
    baseSha: (index + 1).toString(16).padStart(40, "0"),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
  writeFileSync(
    context.paths.delegationBaseFile,
    JSON.stringify({ version: 1, entries }),
    { mode: 0o600 },
  );
  await assert.rejects(
    () => context.runtime.run(
      "chat-corrupt-base",
      reviewRequest(context.runtime, context.project, task),
    ),
    (error) => {
      assert.equal(error.code, "delegation_base_required");
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
  assert.equal(context.argsCount(), argsBefore, "evicted base must not spawn a reviewer child");
  assert.notEqual(git(context.project, ["rev-parse", "HEAD"]), "");
});
