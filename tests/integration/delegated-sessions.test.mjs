import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { delegationSessionId } from "../../dist/domain/delegation-base.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const ROLES = loadRoleRegistry(process.cwd());
const DEVELOPER_TOOLS = ROLES.get("developer").tools.join(",");
const REVIEWER_TOOLS = ROLES.get("reviewer").tools.join(",");

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function readJsonLines(path) {
  const raw = readFileSync(path, "utf8").trim();
  if (raw === "") return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

function readSessionMessages(path) {
  return readJsonLines(path).filter((record) => record.type === "message");
}

function sessionFileFor(directory, sessionId) {
  const matches = readdirSync(directory).filter((name) => name.endsWith(`_${sessionId}.jsonl`));
  assert.equal(matches.length, 1, `expected one Pi session file for ${sessionId} in ${directory}`);
  assert.match(matches[0], new RegExp(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z_${sessionId}\\.jsonl$`));
  return join(directory, matches[0]);
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegated-sessions-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const otherProject = join(root, "other-project");
  const bin = join(root, "bin");
  const counterDir = join(root, "counters");
  const argsLog = join(root, "pi-args.jsonl");
  const envLog = join(root, "pi-env.jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(otherProject, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(counterDir, { recursive: true });

  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_PI_ARGS_APPEND", argsLog);
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  setEnv(t, "FAKE_COUNTER_DIR", counterDir);

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, otherProject, paths, runtime, argsLog, envLog };
}

function parseArgsLine(args) {
  return {
    sessionDir: args[args.indexOf("--session-dir") + 1],
    sessionId: args[args.indexOf("--session-id") + 1],
    tools: args[args.indexOf("--tools") + 1],
  };
}

test("per-task delegated sessions resume within a task and stay isolated across tasks, roles, chats, and directories", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const task = "Task alpha";
  const otherTask = "Task beta";

  const first = await context.runtime.run(
    "chat-1",
    context.runtime.validate({ role: "developer", directory: context.project, task }),
  );
  assert.equal(first.role, "developer");

  const rework = await context.runtime.run(
    "chat-1",
    context.runtime.validate({
      role: "developer",
      directory: context.project,
      task,
      feedback: "- fix the review finding",
    }),
  );
  assert.equal(rework.role, "developer");

  const review = await context.runtime.run(
    "chat-1",
    context.runtime.validate({
      role: "reviewer",
      directory: context.project,
      task,
      baseSha: "abc1234",
    }),
  );
  assert.equal(review.role, "reviewer");

  await context.runtime.run(
    "chat-1",
    context.runtime.validate({ role: "developer", directory: context.project, task: otherTask }),
  );
  await context.runtime.run(
    "chat-2",
    context.runtime.validate({ role: "developer", directory: context.project, task }),
  );
  await context.runtime.run(
    "chat-1",
    context.runtime.validate({ role: "developer", directory: context.otherProject, task }),
  );
  await context.runtime.run(
    "chat-1",
    context.runtime.validate({
      role: "developer",
      directory: context.project,
      task,
      feedback: "- second continuation",
    }),
  );

  const argsLines = readJsonLines(context.argsLog);
  const envLines = readJsonLines(context.envLog);
  assert.equal(argsLines.length, 7);
  assert.equal(envLines.length, 7);

  const developerDir = join(context.paths.sessionsDirectory, "delegated", "developer");
  const reviewerDir = join(context.paths.sessionsDirectory, "delegated", "reviewer");
  const expectedDeveloperId = delegationSessionId({
    role: "developer",
    chatId: "chat-1",
    directory: context.project,
    task,
  });
  const expectedReviewerId = delegationSessionId({
    role: "reviewer",
    chatId: "chat-1",
    directory: context.project,
    task,
  });

  for (const [index, args] of argsLines.entries()) {
    assert.ok(!args.includes("--no-session"), `invocation ${index} must use its role session`);
    assert.ok(args.includes("--no-context-files"));
    assert.ok(args.includes("--no-extensions"));
    assert.ok(args.includes("--extension"));
    assert.ok(!args.some((arg) => arg.includes("Task:")), "prompts travel on stdin");
    assert.equal(args[args.indexOf("--mode") + 1], "rpc");
  }

  const names = argsLines.map((args) => parseArgsLine(args));
  assert.equal(names[0].sessionDir, developerDir);
  assert.equal(names[0].sessionId, expectedDeveloperId);
  assert.equal(names[0].tools, DEVELOPER_TOOLS);
  assert.match(names[0].sessionId, /^[0-9a-f]{64}$/);

  assert.equal(names[1].sessionDir, developerDir);
  assert.equal(names[1].sessionId, names[0].sessionId, "feedback rework resumes the same task session");
  assert.equal(names[1].tools, DEVELOPER_TOOLS);

  assert.equal(names[2].sessionDir, reviewerDir);
  assert.equal(names[2].sessionId, expectedReviewerId);
  assert.notEqual(names[2].sessionId, names[0].sessionId, "reviewer never shares the developer session");
  assert.notEqual(names[2].sessionDir, names[0].sessionDir);
  assert.equal(names[2].tools, REVIEWER_TOOLS);

  assert.equal(names[3].sessionDir, developerDir);
  assert.notEqual(names[3].sessionId, names[0].sessionId, "a new task starts a fresh session");

  assert.notEqual(names[4].sessionId, names[0].sessionId, "a different chat never shares a session");
  assert.notEqual(names[5].sessionId, names[0].sessionId, "a different directory never shares a session");
  assert.equal(names[6].sessionId, names[0].sessionId, "later same-task continuation resumes the original session");
  assert.equal(names[6].sessionDir, developerDir);

  assert.equal(statSync(developerDir).mode & 0o777, 0o700);
  assert.equal(statSync(reviewerDir).mode & 0o777, 0o700);

  const developerFile = sessionFileFor(developerDir, expectedDeveloperId);
  const reviewerFile = sessionFileFor(reviewerDir, expectedReviewerId);
  for (const file of [developerFile, reviewerFile]) {
    assert.equal(existsSync(file), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const developerMessages = readSessionMessages(developerFile);
  assert.equal(developerMessages.filter((record) => record.message.role === "user").length, 3);
  assert.match(JSON.stringify(developerMessages), /fix the review finding/);
  assert.match(JSON.stringify(developerMessages), /second continuation/);

  const reviewerMessages = readSessionMessages(reviewerFile);
  assert.equal(reviewerMessages.filter((record) => record.message.role === "user").length, 1);
  assert.doesNotMatch(
    JSON.stringify(reviewerMessages),
    /fix the review finding/,
    "reviewer session never sees developer feedback or history",
  );

  const otherTaskFile = sessionFileFor(developerDir, names[3].sessionId);
  assert.equal(readSessionMessages(otherTaskFile).filter((record) => record.message.role === "user").length, 1);
  const otherChatFile = sessionFileFor(developerDir, names[4].sessionId);
  assert.equal(readSessionMessages(otherChatFile).filter((record) => record.message.role === "user").length, 1);

  for (const env of [envLines[0], envLines[1], envLines[6]]) {
    assert.equal(env.PI_KIT_DEVELOPER_MODE, "1");
    assert.equal(env.PI_KIT_DELEGATION_CWD, context.project);
    assert.equal(env.PI_KIT_REVIEWER_MODE, undefined);
  }
  assert.equal(envLines[2].PI_KIT_REVIEWER_MODE, "1");
  assert.equal(envLines[2].PI_KIT_DEVELOPER_MODE, undefined);
});
