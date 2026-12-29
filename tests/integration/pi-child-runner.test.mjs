import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { DreamService } from "../../dist/application/dream-service.js";
import { MemoryService } from "../../dist/application/memory-service.js";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { RpcPiChildRunner } from "../../dist/infrastructure/pi-child-runner.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const ROLES = loadRoleRegistry(process.cwd());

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
  const root = mkdtempSync(join(tmpdir(), "pi-kit-pi-child-runner-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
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

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
    await delay(40);
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function baseRequest(runId, role, artifactDirectory, project, overrides = {}) {
  const definition = ROLES.get(role);
  const tools = definition.tools.join(",");
  const rolePath = resolve("roles", definition.prompt);
  return {
    runId,
    role,
    label: `${role} test`,
    artifactDirectory,
    prompt: `hello ${role}`,
    systemPromptPaths: [rolePath],
    tools,
    cwd: project,
    timeoutMs: 5_000,
    requireOutput: true,
    outputArtifactFiles: role === "dream" ? ["output.md", "report.md"] : ["output.md"],
    meta: { id: runId, role, custom: "kept" },
    extensionPath: resolve("extensions/index.ts"),
    baseEnv: {
      ...process.env,
      PI_KIT_ENGINE_TOKEN: "engine-secret",
      PI_KIT_WEB_TOKEN: "web-secret",
      SEARXNG_SECRET: "search-secret",
      CLOUDFLARED_TOKEN: "cloudflare-secret",
      PI_KIT_DELEGATION_TOKEN: "delegation-secret",
    },
    progressIntervalMs: 50,
    now: () => new Date("2026-12-14T12:00:00.000Z"),
    ...overrides,
  };
}

test("shared runner launches all roles over RPC, sends prompts on stdin, and writes atomic artifacts", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const argsLog = join(context.root, "args.jsonl");
  const envLog = join(context.root, "env.jsonl");
  const promptLog = join(context.root, "prompts.jsonl");
  setEnv(t, "FAKE_PI_ARGS_APPEND", argsLog);
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  setEnv(t, "FAKE_PROMPT_LOG", promptLog);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());

  const cases = [
    {
      role: "developer",
      expected: "implemented delegated feature",
      extraEnv: {},
    },
    {
      role: "reviewer",
      expected: "VERDICT: APPROVE",
      extraEnv: { PI_KIT_REVIEWER_MODE: "1" },
    },
    {
      role: "dream",
      expected: "fake dream ok",
      extraEnv: { PI_KIT_DREAM_MODE: "1" },
    },
  ];
  for (const [index, testCase] of cases.entries()) {
    const runId = `run-${index}`;
    const artifactDirectory = join(paths.agentRunsDirectory, runId);
    const progress = [];
    const session = testCase.role === "dream"
      ? {}
      : {
        sessionDir: join(paths.sessionsDirectory, "delegated", testCase.role),
        sessionId: (testCase.role === "developer" ? "a" : "b").repeat(64),
      };
    const outcome = await runner.run(baseRequest(runId, testCase.role, artifactDirectory, context.project, {
      ...session,
      extraEnv: testCase.extraEnv,
      onProgress: (event) => progress.push(event),
    }));
    assert.equal(outcome.status, "completed", `${testCase.role}: ${outcome.error}`);
    assert.match(outcome.output, new RegExp(testCase.expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.error, null);
    assert.equal(statSync(artifactDirectory).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(artifactDirectory, "prompt.md"), "utf8"), `hello ${testCase.role}\n`);
    assert.equal(readFileSync(join(artifactDirectory, "output.md"), "utf8"), `${outcome.output}\n`);
    for (const name of ["prompt.md", "output.md", "meta.json"]) {
      assert.equal(statSync(join(artifactDirectory, name)).mode & 0o777, 0o600, `${name} mode`);
    }
    if (testCase.role === "dream") {
      assert.equal(readFileSync(join(artifactDirectory, "report.md"), "utf8"), `${outcome.output}\n`);
      assert.equal(statSync(join(artifactDirectory, "report.md")).mode & 0o777, 0o600);
    } else {
      assert.equal(existsSync(join(artifactDirectory, "report.md")), false);
      assert.equal(statSync(session.sessionDir).mode & 0o777, 0o700);
      const sessionMatches = readdirSync(session.sessionDir)
        .filter((name) => name.endsWith(`_${session.sessionId}.jsonl`));
      assert.equal(sessionMatches.length, 1, "role session file must use Pi naming");
      assert.match(sessionMatches[0], new RegExp(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z_${session.sessionId}\\.jsonl$`));
      const sessionFile = join(session.sessionDir, sessionMatches[0]);
      assert.equal(existsSync(sessionFile), true, "role session file must be written");
      assert.equal(statSync(sessionFile).mode & 0o777, 0o600);
      const records = readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(records.some((record) => record.type === "message" && record.message?.role === "user"));
      assert.ok(records.some((record) => record.type === "message" && record.message?.role === "assistant"));
    }
    const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
    assert.equal(meta.status, "completed");
    assert.equal(meta.id, runId);
    assert.equal(meta.custom, "kept");
    assert.equal(meta.startedAt, "2026-12-14T12:00:00.000Z");
    assert.equal(meta.finishedAt, "2026-12-14T12:00:00.000Z");
    assert.equal(meta.exitCode, 0);
    assert.equal(meta.error, null);
    assert.equal(progress[0].kind, "start");
    assert.match(progress[0].message, new RegExp(`${testCase.role} test started in`));
    assert.equal(typeof progress[0].elapsedMs, "number");
    assert.ok(Date.parse(progress[0].lastActivityAt) > 0);
    assert.equal(progress.at(-1).kind, "end");
    assert.match(progress.at(-1).message, /finished/);
  }

  const argsLines = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(argsLines.length, 3);
  for (const [index, args] of argsLines.entries()) {
    const role = cases[index].role;
    assert.ok(!args.includes("--print"), "no role child may use --print");
    assert.equal(args[args.indexOf("--mode") + 1], "rpc");
    if (role === "dream") {
      assert.ok(args.includes("--no-session"));
      assert.ok(!args.includes("--session-dir"));
      assert.ok(!args.includes("--session-id"));
    } else {
      assert.ok(!args.includes("--no-session"));
      assert.equal(
        args[args.indexOf("--session-dir") + 1],
        join(paths.sessionsDirectory, "delegated", role),
      );
      assert.equal(
        args[args.indexOf("--session-id") + 1],
        (role === "developer" ? "a" : "b").repeat(64),
      );
    }
    assert.ok(args.includes("--no-context-files"));
    assert.ok(args.includes("--no-extensions"));
    assert.ok(args.includes("--extension"));
    assert.ok(args.includes("--no-prompt-templates"));
    if (role === "dream") assert.ok(args.includes("--no-skills"));
    else assert.ok(!args.includes("--no-skills"), `${role} must keep package skills enabled`);
    assert.ok(args.includes("--tools"));
    assert.ok(!args.some((arg) => arg.startsWith("hello ")), "prompt must not appear on argv");
    assert.ok(args.includes(resolve(`roles/${cases[index].role}.md`)));
  }
  const envLines = readFileSync(envLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(envLines.length, 3);
  for (const env of envLines) {
    for (const key of [
      "PI_KIT_ENGINE_TOKEN",
      "PI_KIT_WEB_TOKEN",
      "SEARXNG_SECRET",
      "CLOUDFLARED_TOKEN",
      "PI_KIT_DELEGATION_TOKEN",
    ]) {
      assert.ok(!(key in env), `${key} must not reach a Pi child`);
    }
  }
  assert.equal(envLines[1].PI_KIT_REVIEWER_MODE, "1");
  assert.equal(envLines[2].PI_KIT_DREAM_MODE, "1");
  const promptLines = readFileSync(promptLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(promptLines.map((line) => [line.role, line.message]), [
    ["developer", "hello developer"],
    ["reviewer", "hello reviewer"],
    ["dream", "hello dream"],
  ]);
});

function writeScript(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function isolationProbes() {
  return {
    platform: "linux",
    env: process.env,
    uid: () => 1000,
    systemdRunPresent: () => true,
    userBusReachable: () => true,
    readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n",
  };
}

test("delegated child keeps the host umask for project files while session files stay 0600", { timeout: 30_000, concurrency: false }, async (t) => {
  const context = fakePiFixture(t);
  const modeFile = join(context.project, "mode-fixture.txt");
  const defaultReference = join(context.root, "default-reference.txt");
  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));
  setEnv(t, "FAKE_ROLE_MODE_FILE", modeFile);
  writeFileSync(defaultReference, "reference\n");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const sessionDir = join(paths.sessionsDirectory, "delegated", "developer");
  const sessionId = "f".repeat(64);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const outcome = await runner.run(baseRequest(
    "session-umask-run",
    "developer",
    join(paths.agentRunsDirectory, "session-umask-run"),
    context.project,
    { sessionDir, sessionId },
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(
    statSync(modeFile).mode & 0o777,
    0o640,
    "mode-sensitive project fixture must keep the host umask",
  );
  assert.equal(
    statSync(join(context.project, "delegated-feature.txt")).mode & 0o777,
    statSync(defaultReference).mode & 0o777,
    "default-mode project files must match the host process umask",
  );
  assert.equal(statSync(sessionDir).mode & 0o777, 0o700);
  const matches = readdirSync(sessionDir).filter((name) => name.endsWith(`_${sessionId}.jsonl`));
  assert.equal(matches.length, 1);
  const sessionFile = join(sessionDir, matches[0]);
  assert.equal(statSync(sessionFile).mode & 0o777, 0o600);
  const header = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]);
  assert.equal(header.type, "session");
  assert.equal(header.version, 3);
  assert.equal(header.id, sessionId);
  assert.equal(header.cwd, resolve(context.project));
});

test("delegated session header uses the physical project cwd for symlinked paths", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const linkedProject = join(context.root, "project-link");
  symlinkSync(context.project, linkedProject, "dir");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const sessionDir = join(paths.sessionsDirectory, "delegated", "developer");
  const sessionId = "d".repeat(64);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const outcome = await runner.run(baseRequest(
    "symlink-cwd-run",
    "developer",
    join(paths.agentRunsDirectory, "symlink-cwd-run"),
    linkedProject,
    { sessionDir, sessionId },
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  const matches = readdirSync(sessionDir).filter((name) => name.endsWith(`_${sessionId}.jsonl`));
  assert.equal(matches.length, 1);
  const header = JSON.parse(readFileSync(join(sessionDir, matches[0]), "utf8").split("\n")[0]);
  assert.equal(header.cwd, realpathSync(context.project));
});

test("early-cancelled delegated run creates no session file", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const sessionDir = join(paths.sessionsDirectory, "delegated", "developer");
  const sessionId = "c".repeat(64);
  const controller = new AbortController();
  controller.abort();
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const outcome = await runner.run(baseRequest(
    "early-cancel-run",
    "developer",
    join(paths.agentRunsDirectory, "early-cancel-run"),
    context.project,
    { sessionDir, sessionId, signal: controller.signal },
  ));
  assert.equal(outcome.status, "cancelled");
  if (existsSync(sessionDir)) assert.deepEqual(readdirSync(sessionDir), []);
});

test("spawn-failing delegated run removes its pre-created session header", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const emptyBin = join(context.root, "empty-bin");
  mkdirSync(emptyBin);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const sessionDir = join(paths.sessionsDirectory, "delegated", "developer");
  const sessionId = "b".repeat(64);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const outcome = await runner.run(baseRequest(
    "spawn-failure-run",
    "developer",
    join(paths.agentRunsDirectory, "spawn-failure-run"),
    context.project,
    {
      sessionDir,
      sessionId,
      baseEnv: { ...process.env, PATH: emptyBin },
    },
  ));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureReason, "spawn");
  assert.equal(existsSync(sessionDir), true);
  assert.deepEqual(readdirSync(sessionDir), [], "spawn failure must leave no header-only session file");
});

test("session header setup failure is not treated or retried as a spawn failure", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const context = fakePiFixture(t);
  const systemdRunLog = join(context.root, "systemd-run.log");
  setEnv(t, "FAKE_SYSTEMD_RUN_LOG", systemdRunLog);
  writeScript(join(context.bin, "systemd-run"), `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_SYSTEMD_RUN_LOG"
exit 1
`);
  let longSessionDir = context.root;
  while (longSessionDir.length < 4010) {
    const remaining = 4010 - longSessionDir.length;
    longSessionDir = join(longSessionDir, "d".repeat(Math.min(200, remaining)));
  }
  longSessionDir = join(longSessionDir, "sessions");
  mkdirSync(longSessionDir, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { isolation: isolationProbes() });
  await assert.rejects(
    () => runner.run(baseRequest(
      "setup-failure-run",
      "developer",
      join(paths.agentRunsDirectory, "setup-failure-run"),
      context.project,
      { sessionDir: longSessionDir, sessionId: "a".repeat(64) },
    )),
    (error) => {
      assert.equal(error.code, "ENAMETOOLONG");
      return true;
    },
  );
  assert.equal(existsSync(systemdRunLog), false, "session setup failure must not reach spawn");
});

test("delegated session files are created mode 0600 before child completion", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "session-mode.pid");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_ROLE_HANG_READY_FILE", pidFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const sessionDir = join(paths.sessionsDirectory, "delegated", "developer");
  const sessionId = "e".repeat(64);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { terminateGraceMs: 50 });
  const controller = new AbortController();
  const pending = runner.run(baseRequest(
    "session-mode-run",
    "developer",
    join(paths.agentRunsDirectory, "session-mode-run"),
    context.project,
    { sessionDir, sessionId, signal: controller.signal, timeoutMs: 10_000 },
  ));
  await waitFor(() => existsSync(pidFile), "hanging child ready after writing its session");
  const matches = readdirSync(sessionDir).filter((name) => name.endsWith(`_${sessionId}.jsonl`));
  assert.equal(matches.length, 1, "child must create one Pi-style session file");
  const sessionFile = join(sessionDir, matches[0]);
  assert.equal(statSync(sessionFile).mode & 0o777, 0o600, "session file must be 0600 before completion");
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
});

test("settled child that ignores stdin EOF completes after shutdown escalation", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "settled-shutdown.pid");
  setEnv(t, "FAKE_ROLE_HANG_AFTER_SETTLE", "1");
  setEnv(t, "FAKE_ROLE_PID_FILE", pidFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runId = "settled-shutdown-run";
  const artifactDirectory = join(paths.agentRunsDirectory, runId);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { terminateGraceMs: 100 });
  const outcome = await runner.run(baseRequest(
    runId,
    "developer",
    artifactDirectory,
    context.project,
  ));
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isAlive(pid), "settled stubborn child killed after grace");
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(outcome.failureReason, null);
  assert.equal(outcome.error, null);
  assert.equal(outcome.exitCode, null);
  assert.match(outcome.output, /implemented delegated feature/);
  assert.equal(readFileSync(join(artifactDirectory, "output.md"), "utf8"), `${outcome.output}\n`);
  const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "completed");
  assert.equal(meta.failureReason, null);
  assert.equal(meta.error, null);
  assert.equal(meta.exitCode, null);
});

test("settled child that ignores SIGTERM completes after SIGKILL escalation", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "settled-sigkill.pid");
  setEnv(t, "FAKE_ROLE_HANG_AFTER_SETTLE", "1");
  setEnv(t, "FAKE_ROLE_HANG_AFTER_SETTLE_IGNORE_SIGTERM", "1");
  setEnv(t, "FAKE_ROLE_PID_FILE", pidFile);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runId = "settled-sigkill-run";
  const artifactDirectory = join(paths.agentRunsDirectory, runId);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { terminateGraceMs: 100 });
  const outcome = await runner.run(baseRequest(
    runId,
    "developer",
    artifactDirectory,
    context.project,
  ));
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isAlive(pid), "settled SIGKILL child killed after grace");
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(outcome.failureReason, null);
  assert.equal(outcome.error, null);
  assert.equal(outcome.exitCode, null);
  assert.match(outcome.output, /implemented delegated feature/);
  const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "completed");
  assert.equal(meta.failureReason, null);
  assert.equal(meta.error, null);
  assert.equal(meta.exitCode, null);
});

test("settled stubborn child with empty required output fails empty_output", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  setEnv(t, "FAKE_ROLE_HANG_AFTER_SETTLE", "1");
  setEnv(t, "FAKE_ROLE_OUTPUT", "");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runId = "settled-empty-output-run";
  const artifactDirectory = join(paths.agentRunsDirectory, runId);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { terminateGraceMs: 100 });
  const outcome = await runner.run(baseRequest(
    runId,
    "developer",
    artifactDirectory,
    context.project,
  ));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureReason, "empty_output");
  assert.equal(outcome.exitCode, null);
  assert.equal(outcome.output, "");
  assert.equal(outcome.error, "developer test returned empty output");
  assert.equal(readFileSync(join(artifactDirectory, "output.md"), "utf8"), "");
  const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.failureReason, "empty_output");
  assert.equal(meta.exitCode, null);
  assert.equal(meta.error, "developer test returned empty output");
});

test("unsettled child killed by signal reports the signal without using assistant output", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "unsettled-signal.pid");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_ROLE_HANG_READY_FILE", pidFile);
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial before signal");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runId = "unsettled-signal-run";
  const artifactDirectory = join(paths.agentRunsDirectory, runId);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { terminateGraceMs: 100 });
  const pending = runner.run(baseRequest(
    runId,
    "developer",
    artifactDirectory,
    context.project,
  ));
  await waitFor(() => existsSync(pidFile), "hanging child ready before signal");
  process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  const outcome = await pending;
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureReason, "exit");
  assert.equal(outcome.exitCode, null);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.output, "partial before signal");
  assert.equal(outcome.error, "child exited before agent_settled (signal SIGKILL)");
  assert.notEqual(outcome.error, outcome.output);
  const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.failureReason, "exit");
  assert.equal(meta.exitCode, null);
  assert.equal(meta.error, "child exited before agent_settled (signal SIGKILL)");
});

test("non-settled non-zero child exit reports the exit code without using assistant output as the error", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  setEnv(t, "FAKE_ROLE_OUTPUT", "assistant crash output");
  setEnv(t, "FAKE_ROLE_EXIT_CODE", "7");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runId = "crash-exit-run";
  const artifactDirectory = join(paths.agentRunsDirectory, runId);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const outcome = await runner.run(baseRequest(
    runId,
    "developer",
    artifactDirectory,
    context.project,
  ));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureReason, "exit");
  assert.equal(outcome.exitCode, 7);
  assert.equal(outcome.output, "assistant crash output");
  assert.equal(outcome.error, "exit 7");
  assert.notEqual(outcome.error, outcome.output);
  assert.equal(readFileSync(join(artifactDirectory, "output.md"), "utf8"), "assistant crash output\n");
  const meta = JSON.parse(readFileSync(join(artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.failureReason, "exit");
  assert.equal(meta.exitCode, 7);
  assert.equal(meta.error, "exit 7");
});

test("isolated Pi child falls back to direct spawn when systemd-run dispatch fails", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const systemdRunLog = join(context.root, "systemd-run.log");
  const envLog = join(context.root, "env.jsonl");
  setEnv(t, "FAKE_SYSTEMD_RUN_LOG", systemdRunLog);
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  writeScript(join(context.bin, "systemd-run"), `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_SYSTEMD_RUN_LOG"
printf '%s\n' "Failed to connect to bus: No such file or directory" >&2
exit 1
`);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { isolation: isolationProbes() });
  const outcome = await runner.run(baseRequest(
    "fallback-run",
    "developer",
    join(paths.agentRunsDirectory, "fallback-run"),
    context.project,
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.match(outcome.output, /implemented delegated feature/);
  assert.equal(outcome.stderr, "", "dispatcher failure stderr is discarded before direct retry");
  const dispatches = readFileSync(systemdRunLog, "utf8").trim().split("\n");
  assert.equal(dispatches.length, 1);
  assert.match(dispatches[0], /--user --scope --quiet --/);
  assert.equal(readFileSync(envLog, "utf8").trim().split("\n").length, 1, "only direct pi runs");
});

test("isolated Pi child falls back once without double prompt when the dispatch marker write fails", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const systemdRunLog = join(context.root, "systemd-run.log");
  const markerLog = join(context.root, "dispatch-marker.log");
  const envLog = join(context.root, "env.jsonl");
  const promptLog = join(context.root, "prompts.jsonl");
  const spacedTmp = join(context.root, "tmp with spaces");
  mkdirSync(spacedTmp, { recursive: true });
  setEnv(t, "TMPDIR", spacedTmp);
  setEnv(t, "FAKE_SYSTEMD_RUN_LOG", systemdRunLog);
  setEnv(t, "FAKE_SYSTEMD_MARKER_LOG", markerLog);
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  setEnv(t, "FAKE_PROMPT_LOG", promptLog);
  writeScript(join(context.bin, "systemd-run"), `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_SYSTEMD_RUN_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
printf '%s\n' "$5" > "$FAKE_SYSTEMD_MARKER_LOG"
shell_path=$1
shell_mode=$2
wrapper=$3
label=$4
marker=$5
shift 5
blocker="\${marker}.blocker"
: > "$blocker"
exec "$shell_path" "$shell_mode" "$wrapper" "$label" "$blocker/nested.marker" "$@"
`);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { isolation: isolationProbes() });
  const outcome = await runner.run(baseRequest(
    "marker-failure-run",
    "developer",
    join(paths.agentRunsDirectory, "marker-failure-run"),
    context.project,
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.match(outcome.output, /implemented delegated feature/);
  assert.equal(outcome.stderr, "", "dispatcher failure stderr is discarded before direct retry");
  const dispatches = readFileSync(systemdRunLog, "utf8").trim().split("\n");
  assert.equal(dispatches.length, 1);
  assert.match(dispatches[0], /--user --scope --quiet --/);
  const markerPath = readFileSync(markerLog, "utf8").trim();
  assert.match(markerPath, /tmp with spaces/);
  assert.equal(existsSync(markerPath), false, "failed marker write leaves no dispatch marker");
  assert.equal(readFileSync(envLog, "utf8").trim().split("\n").length, 1, "exactly one pi execution");
  const promptLines = readFileSync(promptLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(promptLines, [{ role: "developer", message: "hello developer", images: 0 }]);
});

test("isolated Pi child runs through a transient systemd user scope when dispatch succeeds", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const systemdRunLog = join(context.root, "systemd-run.log");
  const markerLog = join(context.root, "dispatch-marker.log");
  setEnv(t, "FAKE_SYSTEMD_RUN_LOG", systemdRunLog);
  setEnv(t, "FAKE_SYSTEMD_MARKER_LOG", markerLog);
  writeScript(join(context.bin, "systemd-run"), `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_SYSTEMD_RUN_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
printf '%s\n' "$5" > "$FAKE_SYSTEMD_MARKER_LOG"
exec "$@"
`);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner(), { isolation: isolationProbes() });
  const outcome = await runner.run(baseRequest(
    "isolated-run",
    "developer",
    join(paths.agentRunsDirectory, "isolated-run"),
    context.project,
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.match(outcome.output, /implemented delegated feature/);
  const dispatches = readFileSync(systemdRunLog, "utf8").trim().split("\n");
  assert.equal(dispatches.length, 1);
  assert.match(dispatches[0], /--user --scope --quiet --/);
  assert.match(dispatches[0], /pi-kit-dispatch/);
  const markerPath = readFileSync(markerLog, "utf8").trim();
  assert.match(markerPath, /pi-kit-pi-child-dispatch-/);
  assert.equal(existsSync(markerPath), false, "dispatch marker is removed after the run");
});

test("auto-cancels extension UI dialogs so a child cannot block", { timeout: 15_000 }, async (t) => {
  const context = fakePiFixture(t);
  const responseLog = join(context.root, "ui-responses.jsonl");
  setEnv(t, "FAKE_ROLE_UI_REQUEST", "1");
  setEnv(t, "FAKE_ROLE_UI_RESPONSE_LOG", responseLog);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const started = Date.now();
  const outcome = await runner.run(baseRequest(
    "ui-run",
    "developer",
    join(paths.agentRunsDirectory, "ui-run"),
    context.project,
    { timeoutMs: 12_000 },
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.match(outcome.output, /implemented delegated feature/);
  assert.ok(Date.now() - started < 5_000, "auto-cancelled dialog must not wait for the dialog timeout");
  const responses = readFileSync(responseLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(responses, [{ id: "fake-dialog-1", cancelled: true }]);
});

test("emits throttled periodic progress with bounded fields between milestones", { timeout: 15_000 }, async (t) => {
  const context = fakePiFixture(t);
  setEnv(t, "FAKE_ROLE_DELAY_MS", "260");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const progress = [];
  const outcome = await runner.run(baseRequest(
    "progress-run",
    "developer",
    join(paths.agentRunsDirectory, "progress-run"),
    context.project,
    { progressIntervalMs: 50, onProgress: (event) => progress.push(event) },
  ));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(progress[0].kind, "start");
  assert.equal(progress.at(-1).kind, "end");
  const periodic = progress.filter((event) => event.kind === "periodic");
  assert.ok(periodic.length >= 2, `expected periodic progress, got ${periodic.length}`);
  assert.ok(periodic.length <= 10, `progress must be throttled, got ${periodic.length} records`);
  assert.ok(periodic.some((event) => event.elapsedMs > 0));
  assert.ok(periodic.every((event) => event.message.length <= 600));
  assert.ok(periodic.some((event) => event.currentTool === "write"));
  assert.ok(periodic.some((event) => event.filesTouched.includes("delegated-feature.txt")));
  assert.ok(periodic.some((event) => event.lastThinking.includes("Thinking")));
  assert.ok(periodic.some((event) => event.lastAssistantText.includes("implemented delegated feature")));
});

test("reviewer returns request_changes without auto-rework and developer progress surfaces git-observed files", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  mkdirSync(context.home, { recursive: true });
  git(context.project, ["init", "-b", "main"]);
  git(context.project, ["config", "user.email", "test@example.com"]);
  git(context.project, ["config", "user.name", "Test"]);
  writeFileSync(join(context.project, "README.md"), "# demo\n");
  git(context.project, ["add", "."]);
  git(context.project, ["commit", "-m", "Initial commit"]);
  const initialSha = git(context.project, ["rev-parse", "HEAD"]);
  writeFileSync(join(context.project, "untracked-notes.txt"), "scratch\n");
  const outputsFile = join(context.root, "review-outputs.json");
  writeFileSync(outputsFile, JSON.stringify([
    "VERDICT: REQUEST CHANGES\n\n## Findings\n- `src/a.ts:1` fix the bug\n\n## Notes\nNone.\n",
  ]));
  const counters = join(context.root, "counters");
  mkdirSync(counters, { recursive: true });
  setEnv(t, "FAKE_ROLE_DELAY_MS", "240");
  setEnv(t, "FAKE_REVIEW_OUTPUTS_FILE", outputsFile);
  setEnv(t, "FAKE_COUNTER_DIR", counters);
  setEnv(t, "FAKE_BUILD_EXTRA_FILE", "build-git-observed.txt");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    progressIntervalMs: 180_000,
  });
  const reviewProgress = [];
  const reviewResult = await runtime.run(
    "review-chat",
    runtime.validate({
      role: "reviewer",
      directory: context.project,
      task: "Review the delegated change.",
      baseSha: initialSha,
    }),
    (message, meta) => reviewProgress.push({ message, ...meta }),
  );
  assert.equal(reviewResult.review?.action, "request_changes");
  assert.equal(reviewProgress.some((event) => event.kind === "rework"), false);
  assert.equal(reviewProgress.some((event) => event.message.includes("developer")), false);
  assert.equal(readFileSync(join(context.project, "README.md"), "utf8"), "# demo\n");

  const buildProgress = [];
  const buildResult = await runtime.run(
    "rework-chat",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Review the delegated change.",
      feedback: "- `src/a.ts:1` fix the bug",
      baseSha: initialSha,
    }),
    (message, meta) => buildProgress.push({ message, ...meta }),
  );
  assert.match(buildResult.output, /implemented delegated feature/);
  assert.equal(
    buildProgress.some((event) => event.kind === "periodic"),
    false,
    "the default interval must not rely on periodic ticks for git-observed files",
  );
  const buildStart = buildProgress.find(
    (event) => event.kind === "start" && event.message.startsWith("developer started"),
  );
  assert.ok(buildStart?.message.includes("untracked-notes.txt"), "build start must include git-observed files");
  assert.equal(buildStart.message.includes("build-git-observed.txt"), false);
  const buildEnd = buildProgress.find(
    (event) => event.kind === "end" && event.message.startsWith("developer finished"),
  );
  assert.ok(buildEnd?.message.includes("untracked-notes.txt"));
  assert.ok(
    buildEnd?.message.includes("build-git-observed.txt"),
    "build end must include files observed by a fresh git probe",
  );
});

test("rejects non-finite progress intervals before spawning a child", { timeout: 15_000 }, async (t) => {
  const context = fakePiFixture(t);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    assert.throws(
      () => new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
        baseEnv: process.env,
        progressIntervalMs: invalid,
      }),
      (error) => error.code === "invalid_delegation_progress_interval",
    );
  }
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  await assert.rejects(
    () => runner.run(baseRequest(
      "invalid-progress",
      "developer",
      join(paths.agentRunsDirectory, "invalid-progress"),
      context.project,
      { progressIntervalMs: Number.NaN },
    )),
    (error) => error.code === "invalid_delegation_progress_interval",
  );
});

test("cancellation and timeout write partial output and map typed delegation errors", { timeout: 45_000 }, async (t) => {
  const context = fakePiFixture(t);
  const pidFile = join(context.root, "child.pid");
  setEnv(t, "FAKE_DELEGATE_HANG", "1");
  setEnv(t, "FAKE_DELEGATE_PID_FILE", pidFile);
  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "partial work");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const processRunner = new SystemProcessRunner();

  const runtime = new PiDelegationRuntime(process.cwd(), paths, processRunner, {
    baseEnv: process.env,
    timeoutMs: 60_000,
    progressIntervalMs: 50,
  });
  const pending = runtime.run(
    "cancel-chat",
    runtime.validate({
      role: "developer",
      directory: context.project,
      task: "Cancel with partial output.",
    }),
  );
  await waitFor(() => existsSync(pidFile), "hanging delegated child pid");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await delay(150);
  runtime.cancelChat("cancel-chat");
  await assert.rejects(() => pending, (error) => {
    assert.equal(error.code, "delegation_cancelled");
    return true;
  });
  await waitFor(() => !isAlive(pid), "cancelled child exit");
  let runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 1);
  let runDirectory = join(paths.agentRunsDirectory, runs[0]);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "partial work\n");
  let meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "cancelled");
  assert.equal(meta.error, "Delegated run cancelled");
  assert.equal(existsSync(join(runDirectory, "prompt.md")), true);

  setEnv(t, "FAKE_ROLE_PARTIAL_OUTPUT", "timed out partial");
  const runsBeforeTimeout = new Set(readdirSync(paths.agentRunsDirectory));
  const timeoutRuntime = new PiDelegationRuntime(process.cwd(), paths, processRunner, {
    baseEnv: process.env,
    timeoutMs: 250,
    progressIntervalMs: 50,
  });
  await assert.rejects(
    () => timeoutRuntime.run(
      "timeout-chat",
      timeoutRuntime.validate({
        role: "developer",
        directory: context.project,
        task: "Timeout with partial output.",
      }),
    ),
    (error) => {
      assert.equal(error.code, "delegation_timeout");
      assert.match(error.message, /timed out after 250ms/);
      return true;
    },
  );
  const timeoutPid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isAlive(timeoutPid), "timed out child exit");
  runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 2);
  const timeoutRun = runs.find((run) => !runsBeforeTimeout.has(run));
  assert.ok(timeoutRun);
  runDirectory = join(paths.agentRunsDirectory, timeoutRun);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "timed out partial\n");
  meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "timed_out");
  assert.match(meta.error, /timed out after 250ms/);
  assert.equal(meta.exitCode, null);
});

test("Dream keeps its result shape and unified artifacts, cursor, archive, and failure state", { timeout: 30_000 }, async (t) => {
  const context = fakePiFixture(t);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000 });
  const runner = new RpcPiChildRunner(new SystemProcessRunner());
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), {
    progressIntervalMs: 50,
  });
  memory.appendHistory("chat-1", "user", "first");
  memory.appendHistory("chat-1", "assistant", "second");
  memory.propose("pending.md", "pending idea\n");
  const progress = [];
  const result = await dream.run((event) => progress.push(event));
  assert.deepEqual(result, { ran: true, processed: 2, cursor: 2, output: "fake dream ok" });
  assert.ok(progress.some((event) => event.kind === "start"));
  assert.ok(progress.some((event) => event.kind === "end"));
  assert.equal(progress[0].message.includes("dream started"), true);
  assert.match(progress.at(-1).message, /dream finished/);
  const runs = readdirSync(paths.agentRunsDirectory);
  assert.equal(runs.length, 1);
  const runDirectory = join(paths.agentRunsDirectory, runs[0]);
  assert.equal(statSync(runDirectory).mode & 0o777, 0o700);
  assert.ok(readFileSync(join(runDirectory, "prompt.md"), "utf8").includes("Consolidate 2 pending memory history entries"));
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "fake dream ok\n");
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "fake dream ok\n");
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "completed");
  assert.equal(meta.processed, 2);
  assert.equal(meta.proposals, 1);
  assert.equal(meta.cursorAfter, 2);
  assert.equal(meta.sliceRemoved, true);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), false);
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), "2\n");
  assert.equal(existsSync(join(paths.memoryDirectory, "staging", "pending.md")), false);
  assert.equal(readdirSync(join(paths.memoryDirectory, "archive")).length, 1);

  memory.appendHistory("chat-1", "user", "third");
  memory.propose("pending2.md", "pending idea 2\n");
  setEnv(t, "FAKE_ROLE_OUTPUT", "partial dream");
  setEnv(t, "FAKE_ROLE_EXIT_CODE", "1");
  setEnv(t, "FAKE_ROLE_STDERR", "dream boom");
  await assert.rejects(() => dream.run(), /dream boom/);
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), "2\n");
  const failedRuns = readdirSync(paths.agentRunsDirectory);
  assert.equal(failedRuns.length, 2);
  const failedId = failedRuns.find((run) => run !== runs[0]);
  const failedDirectory = join(paths.agentRunsDirectory, failedId);
  assert.ok(existsSync(join(failedDirectory, "slice.jsonl")));
  assert.equal(readFileSync(join(failedDirectory, "output.md"), "utf8"), "partial dream\n");
  assert.equal(readFileSync(join(failedDirectory, "report.md"), "utf8"), "partial dream\n");
  const failedMeta = JSON.parse(readFileSync(join(failedDirectory, "meta.json"), "utf8"));
  assert.equal(failedMeta.status, "failed");
  assert.equal(failedMeta.exitCode, 1);
  assert.equal(failedMeta.error, "dream boom");
  assert.equal(failedMeta.sliceRemoved, false);
  assert.equal(existsSync(join(paths.memoryDirectory, "staging", "pending2.md")), true);
  assert.equal(readdirSync(join(paths.memoryDirectory, "archive")).length, 1);
});

test("engine streams NDJSON progress and extension tool updates without touching history", { timeout: 60_000 }, async (t) => {
  const context = fakePiFixture(t);
  const home = context.home;
  const project = context.project;
  mkdirSync(home, { recursive: true });
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ version: 1, delegation_progress_interval_seconds: 0.05 }),
  );
  const argsLog = join(context.root, "args.jsonl");
  const promptLog = join(context.root, "prompts.jsonl");
  const port = 21_500 + Math.floor(Math.random() * 300);
  const token = "c".repeat(64);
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
      FAKE_ROLE_DELAY_MS: "220",
      FAKE_PI_ARGS_APPEND: argsLog,
      FAKE_PROMPT_LOG: promptLog,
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
      task: "Stream progress through the engine.",
      sessionId: "progress-session-1",
      sessionMode: "tui",
    }),
  });
  assert.equal(delegationResponse.status, 200);
  const records = (await delegationResponse.text()).trim().split("\n").map((line) => JSON.parse(line));
  const progressRecords = records.filter((record) => record.type === "progress");
  assert.ok(progressRecords.length >= 2, "expected start and end progress records");
  assert.ok(progressRecords.every((record) => typeof record.message === "string"));
  assert.equal(progressRecords[0].kind, "start");
  assert.equal(typeof progressRecords[0].elapsedMs, "number");
  assert.match(progressRecords[0].message, /developer started/);
  assert.equal(
    progressRecords.some((record) => record.kind === "periodic"),
    false,
    "retired config progress interval must be ignored",
  );
  assert.equal(progressRecords.at(-1).kind, "end");
  const resultRecord = records.find((record) => record.type === "result");
  assert.equal(resultRecord.result.role, "developer");
  assert.match(resultRecord.result.output, /implemented delegated feature/);
  assert.ok(existsSync(join(resultRecord.result.artifactDirectory, "prompt.md")));
  assert.ok(existsSync(join(resultRecord.result.artifactDirectory, "output.md")));
  assert.ok(existsSync(join(resultRecord.result.artifactDirectory, "meta.json")));

  const argsLines = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(argsLines.every((args) => !args.includes("--print") && args[args.indexOf("--mode") + 1] === "rpc"));
  const promptLines = readFileSync(promptLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(promptLines[0].role, "developer");
  assert.match(promptLines[0].message, /Stream progress through the engine/);

  const previousEnv = {};
  for (const key of ["PI_KIT_HOME", "PI_KIT_DELEGATION_URL", "PI_KIT_DELEGATION_TOKEN"]) {
    previousEnv[key] = process.env[key];
  }
  process.env.PI_KIT_HOME = home;
  process.env.PI_KIT_DELEGATION_URL = baseUrl;
  process.env.PI_KIT_DELEGATION_TOKEN = credential.token;
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  assert.equal(tools.has("dream"), false, "Dream must not be registered as a Pi tool");
  const updates = [];
  const toolResult = await tools.get("developer").execute(
    "call-progress",
    { directory: project, task: "Stream progress to the extension tool." },
    undefined,
    (update) => updates.push(update),
    { sessionManager: { getSessionId: () => "progress-session-2" }, mode: "tui" },
  );
  assert.ok(updates.length >= 2, `expected tool progress updates, got ${updates.length}`);
  assert.match(updates[0].details.progress, /developer started/);
  assert.ok(updates.some((update) => /developer finished/.test(update.details.progress)));
  assert.match(toolResult.content[0].text, /developer completed/);
  assert.equal(toolResult.details.role, "developer");

  const historyFile = join(home, "memory", "history.jsonl");
  const history = existsSync(historyFile) ? readFileSync(historyFile, "utf8") : "";
  assert.doesNotMatch(history, /developer started|running|elapsed|progress/);
  assert.equal(history.trim(), "", "delegation progress must never enter memory history");
});
