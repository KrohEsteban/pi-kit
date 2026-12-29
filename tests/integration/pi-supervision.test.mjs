import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DreamService } from "../../dist/application/dream-service.js";
import { MemoryService } from "../../dist/application/memory-service.js";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { RpcPiChildRunner } from "../../dist/infrastructure/pi-child-runner.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const ROLES = loadRoleRegistry(process.cwd());
const DEVELOPER_TOOLS = ROLES.get("developer").tools.join(",");

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function fakePiFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-pi-supervision-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  const fakePiScript = join(bin, "fake-pi.mjs");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePiScript);
  // Keep the child active while Node boots, then stop once the fixture reports
  // that it emitted the partial output and reached its hang. This makes the stall
  // window start at the partial regardless of host load.
  writeFileSync(fakePi, `#!/bin/sh
if [ -n "\${FAKE_ROLE_HANG_READY_FILE:-}" ] && [ "\${FAKE_ROLE_HANG:-}" = "1" ]; then
  printf '{"type":"session_info_changed"}\\n'
  (
    parent=$$
    while [ ! -e "\${FAKE_ROLE_HANG_READY_FILE}" ] && kill -0 "$parent" 2>/dev/null; do
      printf '{"type":"session_info_changed"}\\n'
      sleep 0.05
    done
  ) &
fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePiScript)} "$@"
`);
  chmodSync(fakePi, 0o755);
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, project, bin };
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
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

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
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
    await delay(30);
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runDirectory(paths, runId) {
  return join(paths.agentRunsDirectory, runId);
}

function buildRequest(runId, project, overrides = {}) {
  return {
    runId,
    role: "developer",
    label: "developer",
    artifactDirectory: overrides.artifactDirectory,
    prompt: "Implement and verify the task.",
    systemPromptPaths: [resolve("roles/developer.md")],
    tools: DEVELOPER_TOOLS,
    cwd: project,
    extraEnv: { PI_KIT_DEVELOPER_MODE: "1" },
    timeoutMs: 8_000,
    requireOutput: true,
    outputArtifactFiles: ["output.md"],
    meta: { id: runId, role: "developer" },
    extensionPath: resolve("extensions/index.ts"),
    baseEnv: process.env,
    progressIntervalMs: 60_000,
    now: () => new Date(),
    ...overrides,
  };
}

function disabledSupervision(overrides = {}) {
  return {
    stallTimeoutMs: 0,
    stallAbortMultiplier: 2,
    maxChangedFiles: 0,
    driftGraceMs: 0,
    driftHardMaxChangedFiles: 0,
    ...overrides,
  };
}

function readSteerLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("hanging child emits stall warning then aborts with partial output and durable metadata", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "role.pid");
  const readyFile = join(context.root, "role.ready");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial stalled work");
  setEnv(t, "FAKE_ROLE_PID_FILE", pidFile);
  setEnv(t, "FAKE_ROLE_HANG_READY_FILE", readyFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const progress = [];
  const pendingOutcome = runner.run(buildRequest("stall-run", context.project, {
    artifactDirectory: runDirectory(paths, "stall-run"),
    onProgress: (event) => progress.push(event),
    supervision: {
      stallTimeoutMs: 250,
      stallAbortMultiplier: 2,
      maxChangedFiles: 0,
      driftGraceMs: 0,
      driftHardMaxChangedFiles: 0,
    },
  }));
  await waitFor(() => existsSync(readyFile), "hanging child ready after partial output");
  const outcome = await pendingOutcome;
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureReason, "stalled");
  assert.match(outcome.error, /stalled/i);
  assert.ok(progress.some((event) => event.kind === "stall_warning"));
  assert.ok(progress.some((event) => event.kind === "stall_abort"));
  const warning = progress.find((event) => event.kind === "stall_warning");
  assert.equal(typeof warning.elapsedMs, "number");
  assert.match(warning.message, /stall warning/);
  const abort = progress.find((event) => event.kind === "stall_abort");
  assert.match(abort.message, /stalled and aborted/);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isAlive(pid), "stalled child process exit");
  const directory = runDirectory(paths, "stall-run");
  assert.equal(readFileSync(join(directory, "output.md"), "utf8"), "partial stalled work\n");
  const meta = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.failureReason, "stalled");
  assert.ok(meta.supervision.length >= 2);
  assert.equal(meta.supervision[0].kind, "stall_warning");
  assert.equal(meta.supervision.at(-1).kind, "stall_abort");
  assert.ok(meta.supervision.some((event) => event.kind === "stall_abort"));
  for (const event of meta.supervision) {
    assert.equal(typeof event.at, "string");
    assert.ok(Number.isFinite(Date.parse(event.at)));
    assert.equal(typeof event.inactiveMs, "number");
    assert.equal(typeof event.detail, "string");
  }
  assert.deepEqual(outcome.supervision.map((event) => event.kind), meta.supervision.map((event) => event.kind));
});

test("reviewer and Dream stall map to typed errors while Dream timeout maps to dream_timeout", { timeout: 40_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "role.pid");
  const reviewerReadyFile = join(context.root, "reviewer.ready");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial stalled work");
  setEnv(t, "FAKE_ROLE_PID_FILE", pidFile);
  setEnv(t, "FAKE_ROLE_HANG_READY_FILE", reviewerReadyFile);
  const initialSha = initGitProject(context.project);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 120,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 1_000,
      driftHardMaxChangedFiles: 60,
    },
  });
  const progress = [];
  const reviewerRejection = assert.rejects(
    () => runtime.run(
      "reviewer-stall",
      runtime.validate({
        role: "reviewer",
        directory: context.project,
        task: "Review the delegated change.",
        baseSha: initialSha,
      }),
      (message, meta) => progress.push({ message, ...meta }),
    ),
    (error) => error.code === "delegation_stalled" && /stalled/i.test(error.message),
  );
  await waitFor(() => existsSync(reviewerReadyFile), "reviewer child ready after partial output");
  await reviewerRejection;
  assert.ok(progress.some((event) => event.kind === "stall_warning"));
  assert.ok(progress.some((event) => event.kind === "stall_abort"));
  const runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 1);
  const reviewerMeta = JSON.parse(
    readFileSync(join(paths.agentRunsDirectory, runs[0], "meta.json"), "utf8"),
  );
  assert.equal(reviewerMeta.status, "failed");
  assert.equal(reviewerMeta.failureReason, "stalled");
  assert.equal(readFileSync(join(paths.agentRunsDirectory, runs[0], "output.md"), "utf8"), "partial stalled work\n");

  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000 });
  memory.appendHistory("chat-dream-stall", "user", "remember this");
  memory.propose("pending.md", "pending idea\n");
  const dream = new DreamService(memory, store, paths, childRunner, process.cwd(), {
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    supervision: {
      stallTimeoutMs: 120,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 1_000,
      driftHardMaxChangedFiles: 60,
    },
  });
  const dreamProgress = [];
  const dreamReadyFile = join(context.root, "dream.ready");
  process.env.FAKE_ROLE_HANG_READY_FILE = dreamReadyFile;
  const dreamRejection = assert.rejects(
    () => dream.run((event) => dreamProgress.push(event)),
    (error) => error.code === "dream_stalled" && /stalled/i.test(error.message),
  );
  await waitFor(() => existsSync(dreamReadyFile), "Dream child ready after partial output");
  await dreamRejection;
  assert.ok(dreamProgress.some((event) => event.kind === "stall_warning"));
  const dreamRuns = readdirSync(paths.agentRunsDirectory);
  const failedDreamId = dreamRuns.find((id) => id !== runs[0]);
  assert.ok(failedDreamId);
  const dreamDirectory = join(paths.agentRunsDirectory, failedDreamId);
  assert.equal(readFileSync(join(dreamDirectory, "output.md"), "utf8"), "partial stalled work\n");
  assert.equal(readFileSync(join(dreamDirectory, "report.md"), "utf8"), "partial stalled work\n");
  const dreamMeta = JSON.parse(readFileSync(join(dreamDirectory, "meta.json"), "utf8"));
  assert.equal(dreamMeta.status, "failed");
  assert.equal(dreamMeta.failureReason, "stalled");
  assert.ok(dreamMeta.supervision.some((event) => event.kind === "stall_abort"));
  assert.deepEqual(dreamMeta.cursorAfter, null);
  assert.equal(dreamMeta.sliceRemoved, false);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
  assert.equal(existsSync(join(paths.memoryDirectory, "staging", "pending.md")), true);
  assert.equal(existsSync(join(paths.memoryDirectory, "archive")), false);

  delete process.env.FAKE_ROLE_HANG_READY_FILE;
  const timeoutDream = new DreamService(memory, store, paths, childRunner, process.cwd(), {
    timeoutMs: 150,
    progressIntervalMs: 60_000,
  });
  await assert.rejects(
    () => timeoutDream.run(),
    (error) => error.code === "dream_timeout" && /timed out/.test(error.message),
  );
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
});

test("drift counts committed and untracked files, sends one bounded steer, and completes after wrap-up", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const initialSha = initGitProject(context.project);
  const steerLog = join(context.root, "steers.jsonl");
  setEnv(t, "FAKE_DRIFT_FILES", "31");
  setEnv(t, "FAKE_DRIFT_COMMITS", "20");
  setEnv(t, "FAKE_STEER_LOG", steerLog);
  setEnv(t, "FAKE_STEER_OUTPUT", "wrapped up after scope steer");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "450");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 2_000,
      driftHardMaxChangedFiles: 60,
    },
  });
  const progress = [];
  const result = await runtime.run(
    "drift-complete",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Implement the change.",
    }),
    (message, meta) => progress.push({ message, ...meta }),
  );
  assert.equal(result.review, null);
  assert.equal(result.baseSha, initialSha);
  assert.match(result.output, /wrapped up after scope steer/);
  const kinds = result.supervision?.map((event) => event.kind) ?? [];
  assert.ok(kinds.includes("drift_warning"));
  assert.ok(kinds.includes("drift_steer"));
  assert.equal(kinds.includes("drift_abort"), false);
  const steers = readSteerLog(steerLog);
  assert.equal(steers.length, 1);
  assert.equal(steers[0].id, `${result.runId}-drift-steer`);
  assert.ok(steers[0].message.length <= 400);
  assert.match(steers[0].message, /31 files changed/);
  assert.match(steers[0].message, /limit 30/);
  assert.doesNotMatch(steers[0].message, /revert|restore|reset|discard|undo/i);
  assert.ok(progress.some((event) => event.kind === "drift_warning"));
  assert.ok(progress.some((event) => event.kind === "drift_steer"));
  const meta = JSON.parse(readFileSync(join(result.artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "completed");
  assert.equal(meta.failureReason, null);
  assert.deepEqual(
    meta.supervision.map((event) => event.kind),
    ["drift_warning", "drift_steer"],
  );
  assert.equal(meta.supervision[1].changedFiles, 31);
  assert.equal(meta.supervision[1].limit, 30);
});

test("drift grace abort kills the child, preserves partial output, and records drift events", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  initGitProject(context.project);
  const steerLog = join(context.root, "steers.jsonl");
  const pidFile = join(context.root, "role.pid");
  setEnv(t, "FAKE_DRIFT_FILES", "31");
  setEnv(t, "FAKE_DRIFT_IGNORE_STEER", "1");
  setEnv(t, "FAKE_STEER_LOG", steerLog);
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial drift work");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "5000");
  setEnv(t, "FAKE_ROLE_PID_FILE", pidFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 15_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 10_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 150,
      driftHardMaxChangedFiles: 60,
    },
  });
  await assert.rejects(
    () => runtime.run(
      "drift-grace",
      runtime.validate({
        role: "developer",
        directory: context.project,
        task: "Implement too much.",
      }),
    ),
    (error) => error.code === "delegation_drift" && /drift/i.test(error.message),
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isAlive(pid), "drift-aborted child exit");
  assert.equal(readSteerLog(steerLog).length, 1);
  const runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 1);
  const directory = join(paths.agentRunsDirectory, runs[0]);
  assert.equal(readFileSync(join(directory, "output.md"), "utf8"), "partial drift work\n");
  const meta = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.failureReason, "drift");
  assert.deepEqual(
    meta.supervision.map((event) => event.kind),
    ["drift_warning", "drift_steer", "drift_abort"],
  );
  assert.equal(meta.supervision.at(-1).changedFiles, 31);
  assert.equal(meta.supervision.at(-1).limit, 30);
});

// The fixture publishes all drift files atomically, so reaching the hard max cannot
// observe a partial soft-limit band and is tested without timing assumptions.
test("drift hard max aborts immediately without steering", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  initGitProject(context.project);
  const steerLog = join(context.root, "steers.jsonl");
  setEnv(t, "FAKE_DRIFT_FILES", "61");
  setEnv(t, "FAKE_DRIFT_IGNORE_STEER", "1");
  setEnv(t, "FAKE_STEER_LOG", steerLog);
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial hard max");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "5000");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 15_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 10_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 5_000,
      driftHardMaxChangedFiles: 60,
    },
  });
  await assert.rejects(
    () => runtime.run(
      "drift-hard-max",
      runtime.validate({
        role: "developer",
        directory: context.project,
        task: "Implement way too much.",
      }),
    ),
    (error) => error.code === "delegation_drift",
  );
  assert.equal(readSteerLog(steerLog).length, 0);
  const runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 1);
  const meta = JSON.parse(readFileSync(join(paths.agentRunsDirectory, runs[0], "meta.json"), "utf8"));
  assert.deepEqual(
    meta.supervision.map((event) => event.kind),
    ["drift_warning", "drift_abort"],
  );
  assert.equal(meta.supervision.at(-1).limit, 60);
  assert.equal(meta.supervision.at(-1).changedFiles, 61);
  assert.equal(readFileSync(join(paths.agentRunsDirectory, runs[0], "output.md"), "utf8"), "partial hard max\n");
});

test("rejected steer records drift_steer_failed once and never retries", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  initGitProject(context.project);
  const steerLog = join(context.root, "steers.jsonl");
  setEnv(t, "FAKE_DRIFT_FILES", "31");
  setEnv(t, "FAKE_STEER_LOG", steerLog);
  setEnv(t, "FAKE_STEER_REJECT", "1");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "700");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 5_000,
      driftHardMaxChangedFiles: 60,
    },
  });
  const result = await runtime.run(
    "drift-reject",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Implement the change.",
    }),
  );
  assert.equal(readSteerLog(steerLog).length, 1);
  const kinds = result.supervision?.map((event) => event.kind) ?? [];
  assert.equal(kinds.filter((kind) => kind === "drift_steer_failed").length, 1);
  assert.equal(kinds.includes("drift_steer"), true);
  assert.equal(kinds.includes("drift_abort"), false);
  assert.match(result.output, /implemented delegated feature/);
});

test("read-only reviewer skips drift supervision but still reports changed files", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const initialSha = initGitProject(context.project);
  for (let index = 0; index < 3; index += 1) {
    writeFileSync(join(context.project, `existing-${index}.txt`), "existing\n");
  }
  setEnv(t, "FAKE_DRIFT_FILES", "2");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "120");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 1,
      driftGraceMs: 50,
      driftHardMaxChangedFiles: 5,
    },
  });
  const reviewerProgress = [];
  const review = await runtime.run(
    "read-only-review",
    runtime.validate({
      role: "reviewer",
      directory: context.project,
      task: "Review the change.",
      baseSha: initialSha,
    }),
    (message, meta) => reviewerProgress.push({ message, ...meta }),
  );
  assert.equal(review.review?.action, "approved");
  assert.equal(review.supervision, undefined);
  assert.equal(reviewerProgress.some((event) => String(event.kind).startsWith("drift_")), false);
  const reviewEnd = reviewerProgress.find((event) => event.kind === "end");
  assert.ok(reviewEnd?.message.includes("existing-0.txt"));
});

test("disabled drift, disabled stall, and non-git directories do not trigger supervision aborts", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });

  setEnv(t, "FAKE_DRIFT_FILES", "31");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "180");
  const disabledRuntime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 0,
      driftGraceMs: 0,
      driftHardMaxChangedFiles: 0,
    },
  });
  const completed = await disabledRuntime.run(
    "disabled-drift",
    disabledRuntime.validate({
      role: "developer",
      directory: context.project,
      task: "Implement the change in a non-git directory.",
    }),
  );
  assert.equal(completed.baseSha, null);
  assert.equal(completed.supervision, undefined);
  assert.match(completed.output, /wrapped up after scope steer|implemented delegated feature/);

  const hangRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const stallDisabled = await hangRunner.run(buildRequest("stall-disabled", context.project, {
    artifactDirectory: runDirectory(paths, "stall-disabled"),
    timeoutMs: 180,
    extraEnv: { PI_KIT_DEVELOPER_MODE: "1", FAKE_ROLE_HANG: "1" },
    supervision: disabledSupervision(),
  }));
  assert.equal(stallDisabled.status, "timed_out");
  assert.equal(stallDisabled.failureReason, "timeout");
  assert.deepEqual(stallDisabled.supervision, []);
});

test("disabled drift does not trigger drift events in a git repository", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const initialSha = initGitProject(context.project);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });

  setEnv(t, "FAKE_DRIFT_FILES", "31");
  setEnv(t, "FAKE_ROLE_DELAY_MS", "180");
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 0,
      driftGraceMs: 0,
      driftHardMaxChangedFiles: 0,
    },
  });
  const progress = [];
  const completed = await runtime.run(
    "disabled-drift-git",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Implement the change in a git repository.",
    }),
    (message, meta) => progress.push({ message, ...meta }),
  );
  assert.equal(completed.baseSha, initialSha);
  assert.equal(completed.supervision, undefined);
  assert.equal(progress.some((event) => String(event.kind).startsWith("drift_")), false);
  assert.match(completed.output, /wrapped up after scope steer|implemented delegated feature/);
  assert.equal(
    readdirSync(join(context.project, "drift-files")).filter((name) => name.startsWith("drift-file-")).length,
    31,
  );
});

test("orchestrator-driven developer rework gets drift supervision without reviewer auto-rework", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const initialSha = initGitProject(context.project);
  writeFileSync(join(context.project, "pre-existing-a.txt"), "a\n");
  writeFileSync(join(context.project, "pre-existing-b.txt"), "b\n");
  const outputsFile = join(context.root, "review-outputs.json");
  writeFileSync(outputsFile, JSON.stringify([
    "VERDICT: REQUEST CHANGES\n\n## Findings\n- `src/a.ts:1` fix the bug\n\n## Notes\nNone.\n",
    "VERDICT: APPROVE\nSCOPE: OK\n\n## Findings\nNone.\n\n## Notes\nNone.\n",
  ]));
  const steerLog = join(context.root, "steers.jsonl");
  const counters = join(context.root, "counters");
  mkdirSync(counters, { recursive: true });
  setEnv(t, "FAKE_REVIEW_OUTPUTS_FILE", outputsFile);
  setEnv(t, "FAKE_COUNTER_DIR", counters);
  setEnv(t, "FAKE_STEER_LOG", steerLog);
  setEnv(t, "FAKE_ROLE_DELAY_MS", "250");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const childRunner = new RpcPiChildRunner(new SystemProcessRunner(), {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
  });
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    timeoutMs: 10_000,
    progressIntervalMs: 60_000,
    childRunner,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 1,
      driftGraceMs: 2_000,
      driftHardMaxChangedFiles: 10,
    },
  });
  const reviewerRequest = runtime.validate({
    role: "reviewer",
    directory: context.project,
    task: "Review the delegated change.",
    baseSha: initialSha,
  });
  const firstReview = await runtime.run("review-first", reviewerRequest);
  assert.equal(firstReview.review?.action, "request_changes");
  assert.equal(firstReview.supervision, undefined);
  assert.equal(readSteerLog(steerLog).length, 0, "reviewer being read-only must not trigger drift supervision");
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);

  const rework = await runtime.run(
    "rework-supervised",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Review the delegated change.",
      feedback: "- `src/a.ts:1` fix the bug",
      baseSha: initialSha,
    }),
  );
  assert.match(rework.output, /wrapped up after scope steer|implemented delegated feature/);
  const kinds = rework.supervision?.map((event) => event.kind) ?? [];
  assert.ok(kinds.includes("drift_warning"));
  assert.ok(kinds.includes("drift_steer"));
  assert.equal(kinds.includes("drift_abort"), false);
  assert.equal(readSteerLog(steerLog).length, 1);
  assert.equal(readFileSync(join(context.project, "delegated-feature.txt"), "utf8"), "built pass 1\n");

  const secondReview = await runtime.run("review-second", reviewerRequest);
  assert.equal(secondReview.review?.action, "approved");
  assert.equal(secondReview.supervision, undefined);
});

function ndjson(text) {
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("failing supervision git probes log errors with stack without aborting the run", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const initialSha = initGitProject(context.project);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const logs = [];
  const failingProcessRunner = {
    run() {
      throw new Error("supervision git probe exploded");
    },
  };
  const childRunner = new RpcPiChildRunner(failingProcessRunner, {
    terminateGraceMs: 100,
    supervisionTickMs: 25,
    log: (entry) => logs.push(entry),
  });
  const outcome = await childRunner.run(buildRequest("supervision-failure-log", context.project, {
    artifactDirectory: runDirectory(paths, "supervision-failure-log"),
    workspace: { git: true, baseSha: initialSha },
    driftSupervision: true,
    supervision: {
      stallTimeoutMs: 5_000,
      stallAbortMultiplier: 2,
      maxChangedFiles: 30,
      driftGraceMs: 50,
      driftHardMaxChangedFiles: 60,
    },
    extraEnv: {
      PI_KIT_DEVELOPER_MODE: "1",
      FAKE_DRIFT_FILES: "1",
      FAKE_ROLE_DELAY_MS: "200",
    },
  }));
  assert.equal(outcome.status, "completed");
  assert.ok(
    logs.some((entry) => (
      entry.event === "pi_child_supervision_tick_failed"
      && /supervision git probe exploded/.test(entry.message)
      && typeof entry.stack === "string"
      && entry.stack.includes("supervision git probe exploded")
    )),
    JSON.stringify(logs),
  );
  assert.ok(
    logs.some((entry) => (
      entry.event === "pi_child_git_probe_failed"
      && typeof entry.stack === "string"
    )),
    JSON.stringify(logs),
  );
});

test("engine ignores retired supervision keys, streams progress NDJSON, and keeps history pure", { timeout: 60_000 }, async (t) => {
  const context = fakePiFixture(t);
  const home = context.home;
  const project = context.project;
  initGitProject(project);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      version: 1,
      delegation_progress_interval_seconds: 60,
      delegation_stall_timeout_seconds: 30,
      delegation_stall_abort_multiplier: 2,
      delegation_max_changed_files: 1,
      delegation_drift_grace_seconds: 0.15,
      delegation_drift_hard_max_changed_files: 5,
    }),
  );
  const port = 21_900 + Math.floor(Math.random() * 300);
  const token = "d".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const engine = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_DRIFT_FILES: "3",
      FAKE_ROLE_DELAY_MS: "220",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (engine.exitCode !== null || engine.signalCode !== null) return;
    engine.kill("SIGTERM");
    let forceTimer;
    try {
      await Promise.race([
        new Promise((resolvePromise) => engine.once("close", resolvePromise)),
        new Promise((resolvePromise) => {
          forceTimer = setTimeout(() => {
            engine.kill("SIGKILL");
            resolvePromise();
          }, 8_000);
        }),
      ]);
    } finally {
      if (forceTimer !== undefined) clearTimeout(forceTimer);
    }
  });
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/healthz`);
    return response.ok && existsSync(join(home, "run", "delegation.json"));
  }, "engine health and credential");
  const credential = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));

  const delegationResponse = await fetch(`${baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: project,
      task: "Trigger engine drift supervision.",
      sessionId: "supervision-session-1",
      sessionMode: "tui",
    }),
  });
  assert.equal(delegationResponse.status, 200);
  const records = ndjson(await delegationResponse.text());
  const progress = records.filter((record) => record.type === "progress");
  assert.ok(progress.length >= 2);
  for (const record of progress) {
    assert.equal(typeof record.message, "string");
    if (record.kind !== undefined) assert.equal(typeof record.kind, "string");
    if (record.elapsedMs !== undefined) assert.equal(typeof record.elapsedMs, "number");
  }
  assert.equal(progress[0].kind, "start");
  assert.equal(progress.at(-1).kind, "end");
  assert.equal(progress.some((record) => String(record.kind).startsWith("drift_")), false);
  const resultRecord = records.find((record) => record.type === "result");
  assert.equal(resultRecord?.result.role, "developer");
  assert.equal(resultRecord.result.supervision, undefined);
  assert.equal(records.some((record) => record.type === "error"), false);
  assert.equal(
    readdirSync(join(project, "drift-files")).filter((name) => name.startsWith("drift-file-")).length,
    3,
  );

  const historyFile = join(home, "memory", "history.jsonl");
  const history = existsSync(historyFile) ? readFileSync(historyFile, "utf8") : "";
  assert.doesNotMatch(history, /stall_warning|drift_|progress|elapsed|supervision/);
  assert.equal(history.trim(), "");
});
