import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DoctorService } from "../../../dist/application/doctor-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";
import { MAX_DOCTOR_UPDATE_DETAIL_CHARS } from "../../../dist/domain/update.js";

class FakeRunner {
  calls = [];
  failures = new Map();
  git = { root: "/repo", prefix: "", status: "" };

  async run(command, args, timeoutMs) {
    this.calls.push({ command, args, timeoutMs });
    const failure = this.failures.get(command);
    if (failure !== undefined) throw failure;
    if (command === "git") {
      if (args.includes("rev-parse") && args.includes("--show-toplevel")) {
        return { code: 0, stdout: `${this.git.root}\n`, stderr: "" };
      }
      if (args.includes("rev-parse") && args.includes("--show-prefix")) {
        return { code: 0, stdout: `${this.git.prefix}\n`, stderr: "" };
      }
      if (args.includes("status")) {
        return { code: 0, stdout: this.git.status, stderr: "" };
      }
    }
    return { code: 0, stdout: `${command} version 1`, stderr: "" };
  }
}

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-doctor-test-"));
  const packageRoot = join(home, "package");
  mkdirSync(join(packageRoot, "skills", "demo-skill"), { recursive: true });
  writeFileSync(
    join(packageRoot, "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo packaged skill.\n---\n",
  );
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const runner = new FakeRunner();
  const doctor = new DoctorService(packageRoot, paths, runner, options);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, packageRoot, paths, runner, doctor };
}

test("doctor reports prerequisites without creating runtime state", async (t) => {
  const { paths, doctor } = fixture(t);
  const checks = await doctor.check();
  assert.ok(checks.find((check) => check.name === "pi").ok);
  assert.equal(checks.find((check) => check.name === "runtime-config").ok, false);
  const launcher = checks.find((check) => check.name === "cli-launcher");
  assert.equal(launcher.ok, false);
  assert.match(launcher.detail, /not installed/);
  const sharedAgents = checks.find((check) => check.name === "orchestrator-instructions");
  assert.equal(sharedAgents.ok, false);
  assert.match(sharedAgents.detail, /not installed/);
  const credential = checks.find((check) => check.name === "delegation-credential");
  assert.equal(credential.required, false);
  assert.equal(credential.ok, false);
  assert.match(credential.detail, /pi-kit start/);
  const packagedSkills = checks.find((check) => check.name === "packaged-skills");
  assert.equal(packagedSkills.required, false);
  assert.equal(packagedSkills.ok, true);
  assert.equal(packagedSkills.detail, "no shadowed packaged skills (1 checked)");
  const packagedPrompts = checks.find((check) => check.name === "packaged-prompts");
  assert.deepEqual(packagedPrompts, {
    name: "packaged-prompts",
    required: false,
    ok: true,
    detail: "no shadowed packaged prompts (0 checked)",
  });
  assert.ok(paths.home !== "");
});


test("doctor reports memory-context truncation as an optional warning without changing overall ok", async (t) => {
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(4_000));
  const truncated = (await doctor.check()).find((check) => check.name === "memory-context");
  assert.equal(truncated.required, false);
  assert.equal(truncated.ok, false);
  assert.match(truncated.detail, /context \d+\/8000 chars/);
  assert.match(truncated.detail, /memory:truncated 3800\/4000 chars \(budget 3800\)/);
  assert.match(truncated.detail, /prune memory sources/);
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional memory-context failure does not change required-only ok");

  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "# Long-term memory\n\nshort core\n");
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "w".repeat(161));
  const oversized = (await doctor.check()).find((check) => check.name === "memory-context");
  assert.equal(oversized.required, false);
  assert.equal(oversized.ok, true, "wiki index over cap is a hygiene advisory, not context unhealthy");
  assert.match(oversized.detail, /advisory:/);
  assert.match(oversized.detail, /hygiene advisory/);
  assert.match(oversized.detail, /memory\/wiki\/index\.md:161\/160 chars over cap/);

  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "# Wiki index\n\n- one page\n");
  const clean = (await doctor.check()).find((check) => check.name === "memory-context");
  assert.equal(clean.required, false);
  assert.equal(clean.ok, true);
  assert.match(clean.detail, /all sections within budgets/);
  assert.match(clean.detail, /memory\/MEMORY\.md \d+\/3800 chars/);
  assert.match(clean.detail, /memory\/wiki\/index\.md \d+\/160 chars/);
});

test("doctor memory-context ignores a corrupt Dream cursor and reports real context and index state", async (t) => {
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  writeFileSync(join(paths.memoryDirectory, ".dream_cursor"), "not-a-number\n");
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(4_000));
  const truncated = (await doctor.check()).find((check) => check.name === "memory-context");
  assert.equal(truncated.required, false);
  assert.equal(truncated.ok, false);
  assert.match(truncated.detail, /memory:truncated 3800\/4000 chars \(budget 3800\)/);
  assert.doesNotMatch(truncated.detail, /could not compose memory context/);

  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "# Long-term memory\n\nshort core\n");
  const clean = (await doctor.check()).find((check) => check.name === "memory-context");
  assert.equal(clean.required, false);
  assert.equal(clean.ok, true);
  assert.match(clean.detail, /all sections within budgets/);
  assert.match(clean.detail, /memory\/MEMORY\.md \d+\/3800 chars/);
  assert.match(clean.detail, /memory\/wiki\/index\.md \d+\/160 chars/);
});

test("doctor reports packaged-skill shadowing as optional without changing overall ok", async (t) => {
  const { home, doctor } = fixture(t);
  mkdirSync(join(home, ".agents", "skills", "demo-skill"), { recursive: true });
  writeFileSync(
    join(home, ".agents", "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Host override.\n---\n",
  );
  const check = (await doctor.check()).find((item) => item.name === "packaged-skills");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, /packaged skill 'demo-skill' is shadowed/);
  assert.match(check.detail, /no files were changed/);
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional packaged-skills failure does not change required-only ok");
  const reportCheck = report.checks.find((item) => item.name === "packaged-skills");
  assert.equal(reportCheck.ok, false);
  assert.equal(reportCheck.required, false);
});

test("doctor reports packaged-prompt shadowing as optional without changing overall ok", async (t) => {
  const { home, packageRoot, paths, doctor } = fixture(t);
  mkdirSync(join(packageRoot, "prompts"), { recursive: true });
  writeFileSync(join(packageRoot, "prompts", "demo.md"), "# Demo package prompt\n");
  const userPrompt = join(paths.agentDirectory, "prompts", "demo.md");
  mkdirSync(dirname(userPrompt), { recursive: true });
  writeFileSync(userPrompt, "# Demo user prompt\n");

  const check = (await doctor.check()).find((item) => item.name === "packaged-prompts");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, /packaged prompt 'demo' is shadowed/);
  assert.match(check.detail, new RegExp(`Pi loads ${userPrompt}`));
  assert.match(check.detail, /no files were changed/);
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional packaged-prompts failure does not change required-only ok");
  const reportCheck = report.checks.find((item) => item.name === "packaged-prompts");
  assert.equal(reportCheck.ok, false);
  assert.equal(reportCheck.required, false);
});

test("doctor report bounds commands, computes overall ok from required checks, and caches briefly", async (t) => {
  let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
  const { runner, doctor } = fixture(t, {
    now: () => new Date(nowMs),
    commandTimeoutMs: 5_000,
    cacheTtlMs: 10_000,
  });
  const first = await doctor.report();
  assert.equal(first.cached, false);
  assert.equal(first.checkedAt, "2026-12-14T12:00:00.000Z");
  assert.equal(first.ok, true, "optional failures do not fail the report");
  assert.equal(first.checks.find((check) => check.name === "runtime-config").ok, false);
  assert.ok(runner.calls.length > 0);
  assert.ok(runner.calls.every((call) => call.timeoutMs === 5_000), "each command gets the 5 s bound");

  const second = await doctor.report();
  assert.equal(second.cached, true);
  assert.equal(second.checkedAt, first.checkedAt);
  assert.equal(runner.calls.length, 10, "cache hit does not rerun commands or git inspection");

  nowMs += 5_000;
  const forced = await doctor.report({ force: true });
  assert.equal(forced.cached, false);
  assert.equal(forced.checkedAt, "2026-12-14T12:00:05.000Z");
  assert.equal(runner.calls.length, 20);

  nowMs += 10_000;
  const expired = await doctor.report();
  assert.equal(expired.cached, false);
  assert.equal(runner.calls.length, 30);
});

test("doctor report fails overall ok on a required failure and surfaces timeout detail", async (t) => {
  const { runner, doctor } = fixture(t);
  runner.failures.set("pi", new Error("Command timed out: pi"));
  const report = await doctor.report();
  assert.equal(report.ok, false);
  const piCheck = report.checks.find((check) => check.name === "pi");
  assert.equal(piCheck.required, true);
  assert.equal(piCheck.ok, false);
  assert.match(piCheck.detail, /Command timed out: pi/);
  assert.ok(runner.calls.some((call) => call.command === "pi" && call.timeoutMs === 5_000));
});


test("doctor surfaces an optional package-lock check without changing required-only overall ok", async (t) => {
  const { runner, doctor } = fixture(t);
  const clean = (await doctor.check()).find((check) => check.name === "package-lock");
  assert.deepEqual(clean, {
    name: "package-lock",
    required: false,
    ok: true,
    detail: "package-lock.json has no tracked changes",
  });

  runner.git = { root: "/repo", prefix: "", status: " M package-lock.json\0" };
  const dirty = (await doctor.check()).find((check) => check.name === "package-lock");
  assert.equal(dirty.required, false);
  assert.equal(dirty.ok, false);
  assert.match(dirty.detail, /Pi npm peer\/optional pruning/);
  assert.match(
    dirty.detail,
    /git -C '\/repo' restore --source=HEAD --staged --worktree -- 'package-lock\.json'/,
  );

  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional package-lock failure does not change required-only ok");
  const packageLock = report.checks.find((check) => check.name === "package-lock");
  assert.equal(packageLock.ok, false);
  assert.equal(packageLock.required, false);
});

test("doctor reports the latest optional update operation and ignores missing state", async (t) => {
  const { paths, doctor } = fixture(t);
  const initial = (await doctor.check()).find((check) => check.name === "update-operation");
  assert.deepEqual(initial, {
    name: "update-operation",
    required: false,
    ok: true,
    detail: "no host update operations recorded",
  });
  const repository = new UpdateRepository(paths.databaseFile);
  t.after(() => repository.close());
  const scenarios = [
    ["succeeded", true, null],
    ["failed", false, "compose_start_failed"],
    ["interrupted", false, "update_interrupted"],
    ["cancelled", false, "update_cancelled"],
  ];
  for (const [index, [status, ok, errorCode]] of scenarios.entries()) {
    const operationId = `00000000-0000-4000-8000-00000000000${index}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
    repository.insertScheduled({
      operationId,
      tunnel: false,
      packageRoot: "/pkg",
      chatId: "chat-1",
      sessionId: "chat-1",
      createdAt,
    });
    repository.markRunning(
      operationId,
      { pid: 123, starttime: "1", bootId: "boot" },
      createdAt,
    );
    repository.finishOperation(operationId, {
      status,
      errorCode,
      errorMessage: errorCode === null ? null : "failure detail",
      finishedAt: createdAt,
    });
    const check = (await doctor.check()).find((item) => item.name === "update-operation");
    assert.equal(check.required, false);
    assert.equal(check.ok, ok, status);
    assert.match(check.detail, new RegExp(`status=${status} id=${operationId}`));
    assert.match(check.detail, /kind=restart/);
    assert.match(check.detail, new RegExp(`error=${errorCode ?? "-"}`));
    assert.match(check.detail, /previous=- current=-/);
    assert.match(check.detail, /steps=refresh-links:pending,compose-up:pending,restart-engine:pending,verify:pending/);
    assert.ok(check.detail.length <= MAX_DOCTOR_UPDATE_DETAIL_CHARS);
  }
});


test("doctor reports update kind and bounded previous/current revisions read-only", async (t) => {
  const { paths, doctor } = fixture(t);
  const repository = new UpdateRepository(paths.databaseFile);
  t.after(() => repository.close());
  const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const createdAt = "2026-01-01T00:00:00.000Z";
  repository.insertScheduled({
    operationId,
    kind: "update",
    tunnel: false,
    packageRoot: "/pkg",
    chatId: "chat-1",
    sessionId: "chat-1",
    createdAt,
  });
  repository.setRevisions(operationId, {
    previousRevision: "1111111111111111111111111111111111111111",
    currentRevision: "2222222222222222222222222222222222222222",
  });
  repository.markRunning(operationId, { pid: 123, starttime: "1", bootId: "boot" }, createdAt);
  repository.finishOperation(operationId, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt: createdAt,
  });
  const check = (await doctor.check()).find((item) => item.name === "update-operation");
  assert.equal(check.ok, true);
  assert.match(check.detail, /kind=update/);
  assert.match(check.detail, /previous=1111111111111111111111111111111111111111/);
  assert.match(check.detail, /current=2222222222222222222222222222222222222222/);
  assert.match(check.detail, /stop-engine:pending,package-update:pending,reconcile-lockfile:pending,reload-cli:pending,refresh-links:pending,compose-up:pending,start-engine:pending,verify:pending/);
  assert.ok(check.detail.length <= MAX_DOCTOR_UPDATE_DETAIL_CHARS);
});


test("doctor preserves all eight update step statuses in bounded detail for a failed update", async (t) => {
  const { paths, doctor } = fixture(t);
  const repository = new UpdateRepository(paths.databaseFile);
  t.after(() => repository.close());
  const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const createdAt = "2026-01-01T00:00:00.000Z";
  const finishedAt = "2026-01-01T00:01:00.000Z";
  const previousRevision = "1".repeat(40);
  const currentRevision = "2".repeat(40);
  repository.insertScheduled({
    operationId,
    kind: "update",
    tunnel: true,
    packageRoot: "/pkg",
    chatId: "chat-1",
    sessionId: "chat-1",
    createdAt,
  });
  repository.setRevisions(operationId, { previousRevision, currentRevision });
  repository.markRunning(operationId, { pid: 123, starttime: "1", bootId: "boot" }, createdAt);
  const succeededSteps = [
    "stop-engine",
    "package-update",
    "reconcile-lockfile",
    "reload-cli",
    "refresh-links",
    "compose-up",
  ];
  for (const name of succeededSteps) {
    repository.startStep(operationId, name, createdAt);
    repository.finishStep(operationId, name, {
      status: "succeeded",
      finishedAt: createdAt,
      exitCode: 0,
      summary: `${name} ok`,
    });
  }
  repository.startStep(operationId, "start-engine", createdAt);
  repository.finishStep(operationId, "start-engine", {
    status: "failed",
    finishedAt,
    exitCode: 1,
    summary: "systemctl --user start pi-kit-engine.service failed",
  });
  repository.skipPendingSteps(operationId, finishedAt, "Skipped after start-engine failed");
  repository.finishOperation(operationId, {
    status: "failed",
    errorCode: "systemd_start_failed",
    errorMessage: "systemctl --user start pi-kit-engine.service failed",
    finishedAt,
  });

  const check = (await doctor.check()).find((item) => item.name === "update-operation");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.ok(check.detail.length <= MAX_DOCTOR_UPDATE_DETAIL_CHARS);
  assert.match(check.detail, /status=failed/);
  assert.match(check.detail, /kind=update/);
  assert.match(check.detail, /error=systemd_start_failed/);
  assert.match(check.detail, new RegExp(`previous=${previousRevision}`));
  assert.match(check.detail, new RegExp(`current=${currentRevision}`));
  for (const name of succeededSteps) {
    assert.ok(check.detail.includes(`${name}:succeeded`), `${name} status must be present`);
  }
  assert.ok(check.detail.includes("start-engine:failed"), "start-engine status must be present");
  assert.ok(check.detail.includes("verify:skipped"), "verify status must be present");
});

test("doctor reports delegated session and agent run sizes without deleting them", async (t) => {
  const { paths, doctor } = fixture(t);
  const initial = (await doctor.check()).find((check) => check.name === "retention");
  assert.equal(initial.required, false);
  assert.equal(initial.ok, true);
  assert.match(initial.detail, /delegated-sessions 0 files\/0B/);
  assert.match(initial.detail, /agent-runs 0 dirs\/0B/);

  ensureRuntimeConfig(paths);
  const old = new Date("2026-01-01T00:00:00.000Z");
  const delegated = join(paths.sessionsDirectory, "delegated", "developer", "old.jsonl");
  mkdirSync(dirname(delegated), { recursive: true, mode: 0o700 });
  writeFileSync(delegated, "old delegated\n");
  utimesSync(delegated, old, old);
  const runFile = join(paths.agentRunsDirectory, "11111111-1111-4111-8111-111111111111", "prompt.md");
  mkdirSync(dirname(runFile), { recursive: true, mode: 0o700 });
  writeFileSync(runFile, "old run");
  utimesSync(runFile, old, old);
  utimesSync(dirname(runFile), old, old);
  const chatSession = join(paths.sessionsDirectory, "old-chat.jsonl");
  writeFileSync(chatSession, "old chat\n");
  utimesSync(chatSession, old, old);
  const artifact = join(paths.artifactsDirectory, "chat-old", "report.md");
  mkdirSync(dirname(artifact), { recursive: true, mode: 0o700 });
  writeFileSync(artifact, "old artifact\n");
  utimesSync(artifact, old, old);
  writeFileSync(paths.configFile, JSON.stringify({
    delegated_session_retention_days: 30,
    agent_run_retention_days: 30,
    session_retention_days: 30,
    artifact_retention_days: 30,
  }));

  const check = (await doctor.check()).find((item) => item.name === "retention");
  assert.equal(check.required, false);
  assert.equal(check.ok, true);
  assert.match(check.detail, /delegated-sessions 1 files\/14B/);
  assert.match(check.detail, /agent-runs 1 dirs\/7B/);
  assert.ok(existsSync(delegated), "doctor must not delete delegated sessions");
  assert.ok(existsSync(runFile), "doctor must not delete agent runs");
  assert.ok(existsSync(chatSession));
  assert.ok(existsSync(artifact));
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true);
});

test("doctor retention check fails when a retention root is rejected as unsafe", async (t) => {
  const { home, paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  const outside = join(home, "outside-delegated");
  mkdirSync(join(paths.sessionsDirectory), { recursive: true, mode: 0o700 });
  symlinkSync(outside, join(paths.sessionsDirectory, "delegated"), "dir");
  rmSync(paths.agentRunsDirectory, { recursive: true, force: true });
  writeFileSync(paths.agentRunsDirectory, "not a directory");

  const check = (await doctor.check()).find((item) => item.name === "retention");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, /delegated-sessions 0 files\/0B/);
  assert.match(check.detail, /agent-runs 0 dirs\/0B/);
  assert.ok(check.detail.includes(join(paths.sessionsDirectory, "delegated")));
  assert.ok(check.detail.includes(paths.agentRunsDirectory));
  assert.match(check.detail, /delegated_sessions root rejected/);
  assert.match(check.detail, /agent_runs root rejected/);
});

test("doctor retention check fails when a retention root is unreadable", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  mkdirSync(delegatedRoot, { recursive: true, mode: 0o700 });
  chmodSync(delegatedRoot, 0o000);
  try {
    const check = (await doctor.check()).find((item) => item.name === "retention");
    assert.equal(check.required, false);
    assert.equal(check.ok, false);
    assert.match(check.detail, /delegated-sessions 0 files\/0B/);
    assert.ok(check.detail.includes(delegatedRoot));
    assert.match(check.detail, /delegated_sessions root rejected/);
    assert.match(check.detail, /unreadable directory/);
    assert.match(check.detail, /EACCES|EPERM/);
  } finally {
    chmodSync(delegatedRoot, 0o700);
  }
});

test("doctor retention check reports an unreadable ancestor with permission reason", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  mkdirSync(delegatedRoot, { recursive: true, mode: 0o700 });
  chmodSync(paths.sessionsDirectory, 0o000);
  try {
    const check = (await doctor.check()).find((item) => item.name === "retention");
    assert.equal(check.required, false);
    assert.equal(check.ok, false);
    assert.ok(check.detail.includes(delegatedRoot));
    assert.match(check.detail, /delegated_sessions root rejected/);
    assert.match(check.detail, /unreadable path/);
    assert.match(check.detail, /EACCES|EPERM/);
    assert.doesNotMatch(check.detail, /not a regular directory/);
  } finally {
    chmodSync(paths.sessionsDirectory, 0o700);
  }
});

test("doctor retention check reports an unreadable delegated role directory", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  const roleDirectory = join(paths.sessionsDirectory, "delegated", "developer");
  mkdirSync(roleDirectory, { recursive: true, mode: 0o700 });
  chmodSync(roleDirectory, 0o000);
  try {
    const check = (await doctor.check()).find((item) => item.name === "retention");
    assert.equal(check.required, false);
    assert.equal(check.ok, false);
    assert.ok(check.detail.includes(roleDirectory));
    assert.match(check.detail, /delegated_sessions root rejected/);
    assert.match(check.detail, /unreadable directory/);
    assert.match(check.detail, /EACCES|EPERM/);
  } finally {
    chmodSync(roleDirectory, 0o700);
  }
});

test("doctor reports the optional task-store check and flags corrupt task.json with its path", async (t) => {
  const { paths, doctor } = fixture(t);
  const initial = (await doctor.check()).find((check) => check.name === "task-store");
  assert.equal(initial.required, false);
  assert.equal(initial.ok, true);
  assert.match(initial.detail, /no tasks recorded/);

  ensureRuntimeConfig(paths);
  const empty = (await doctor.check()).find((check) => check.name === "task-store");
  assert.equal(empty.ok, true);
  assert.match(empty.detail, /0 task\(s\)/);
  const chatId = "chat-a";
  const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  mkdirSync(join(paths.tasksDirectory, chatId, taskId), { recursive: true, mode: 0o700 });
  const taskFile = join(paths.tasksDirectory, chatId, taskId, "task.json");
  writeFileSync(taskFile, "{ not json");
  const corrupt = (await doctor.check()).find((check) => check.name === "task-store");
  assert.equal(corrupt.required, false);
  assert.equal(corrupt.ok, false);
  assert.match(corrupt.detail, /task store scan failed/);
  assert.ok(corrupt.detail.includes(taskFile));
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional task-store failure does not change required-only ok");

  rmSync(taskFile, { force: true });
  mkdirSync(taskFile, { recursive: true });
  const invalidEntry = (await doctor.check()).find((check) => check.name === "task-store");
  assert.equal(invalidEntry.ok, false);
});

test("doctor sqlite-integrity is optional and passes for a missing or healthy database", async (t) => {
  const { paths, doctor } = fixture(t);
  const missing = (await doctor.check()).find((check) => check.name === "sqlite-integrity");
  assert.equal(missing.required, false);
  assert.equal(missing.ok, true);
  assert.match(missing.detail, /no database yet/);
  assert.ok(missing.detail.includes(paths.databaseFile));

  ensureRuntimeConfig(paths);
  const database = openSqliteDatabase(paths.databaseFile);
  database.exec("CREATE TABLE doctor_demo (id INTEGER PRIMARY KEY, value TEXT)");
  database.exec("INSERT INTO doctor_demo (value) VALUES ('ok')");
  database.close();
  chmodSync(paths.databaseFile, 0o600);
  const before = readdirSync(paths.stateDirectory).sort();
  const healthy = (await doctor.check()).find((check) => check.name === "sqlite-integrity");
  assert.equal(healthy.required, false);
  assert.equal(healthy.ok, true);
  assert.match(healthy.detail, /quick_check ok/);
  assert.ok(healthy.detail.includes(paths.databaseFile));
  assert.deepEqual(readdirSync(paths.stateDirectory).sort(), before, "doctor must not create SQLite sidecars");
});

test("doctor sqlite-integrity reports a corrupt database with bounded detail", async (t) => {
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  writeFileSync(paths.databaseFile, "not a sqlite database", { mode: 0o600 });
  const check = (await doctor.check()).find((item) => item.name === "sqlite-integrity");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, /quick_check failed/);
  assert.ok(check.detail.includes(paths.databaseFile));
  assert.ok(check.detail.length <= 1024);
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional sqlite-integrity failure does not change required-only ok");
});

test("doctor home-permissions accepts missing state and private runtime permissions", async (t) => {
  const { paths, doctor } = fixture(t);
  const missing = (await doctor.check()).find((check) => check.name === "home-permissions");
  assert.equal(missing.required, false);
  assert.equal(missing.ok, true);
  assert.match(missing.detail, /0 path\(s\) checked/);

  ensureRuntimeConfig(paths);
  const database = openSqliteDatabase(paths.databaseFile);
  database.close();
  chmodSync(paths.databaseFile, 0o600);
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    paths.delegationCredentialFile,
    JSON.stringify({ version: 1, url: "http://127.0.0.1:8787", token: "doctor-permission-secret" }),
    { mode: 0o600 },
  );
  const clean = (await doctor.check()).find((item) => item.name === "home-permissions");
  assert.equal(clean.required, false);
  assert.equal(clean.ok, true);
  assert.match(clean.detail, /runtime permissions ok/);
});

test("doctor home-permissions reports lax file and directory modes without secrets or mutation", async (t) => {
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  const database = openSqliteDatabase(paths.databaseFile);
  database.close();
  chmodSync(paths.databaseFile, 0o644);
  chmodSync(paths.envFile, 0o640);
  chmodSync(paths.stateDirectory, 0o755);
  chmodSync(paths.memoryDirectory, 0o750);
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    paths.delegationCredentialFile,
    JSON.stringify({ version: 1, url: "http://127.0.0.1:8787", token: "doctor-permission-secret" }),
    { mode: 0o644 },
  );
  chmodSync(paths.delegationCredentialFile, 0o644);

  const check = (await doctor.check()).find((item) => item.name === "home-permissions");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(`${paths.envFile} mode 0640`));
  assert.ok(check.detail.includes(`${paths.databaseFile} mode 0644`));
  assert.ok(check.detail.includes(`${paths.delegationCredentialFile} mode 0644`));
  assert.ok(check.detail.includes(`${paths.stateDirectory} mode 0755`));
  assert.ok(check.detail.includes(`${paths.memoryDirectory} mode 0750`));
  assert.doesNotMatch(check.detail, /doctor-permission-secret/);
  assert.equal(statSync(paths.envFile).mode & 0o777, 0o640, "doctor must not chmod files");
  assert.equal(statSync(paths.delegationCredentialFile).mode & 0o777, 0o644, "doctor must not chmod files");
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true, "optional home-permissions failure does not change required-only ok");
});

test("doctor home-permissions flags non-regular runtime paths", async (t) => {
  const { home, paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  rmSync(paths.stateDirectory, { recursive: true, force: true });
  const outside = join(home, "outside-state");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, paths.stateDirectory, "dir");
  const check = (await doctor.check()).find((item) => item.name === "home-permissions");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(`${paths.stateDirectory} is not a regular directory`));
});

test("doctor task-store check requires execute/search permission on the tasks directory", async (t) => {
  const { paths, doctor } = fixture(t);
  ensureRuntimeConfig(paths);
  chmodSync(paths.tasksDirectory, 0o600);
  try {
    const blocked = (await doctor.check()).find((check) => check.name === "task-store");
    assert.equal(blocked.required, false);
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /not readable\/writable\/searchable/);
    assert.match(blocked.detail, /execute permission required/);
  } finally {
    chmodSync(paths.tasksDirectory, 0o700);
  }
  const restored = (await doctor.check()).find((check) => check.name === "task-store");
  assert.equal(restored.ok, true);
});
