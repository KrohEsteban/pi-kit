import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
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

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-review-delegation-"));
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
  writeFileSync(outputsFile, "[]");
  writeFileSync(argsLog, "");

  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  const initialSha = git(project, ["rev-parse", "HEAD"]);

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
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    project,
    paths,
    runtime,
    initialSha,
    argsLog,
    outputsFile,
    setOutputs(outputs) {
      writeFileSync(outputsFile, JSON.stringify(outputs));
    },
    roles() {
      const lines = readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean);
      return lines.map((line) => {
        const args = JSON.parse(line);
        return args[args.indexOf("--append-system-prompt") + 1].split("/").at(-1);
      });
    },
    prompts() {
      const lines = readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean);
      return lines.map((line) => JSON.parse(line).message);
    },
  };
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function reviewRequest(context, task = "Implement the feature.") {
  return context.runtime.validate({
    role: "reviewer",
    directory: context.project,
    task,
    plan: "# Plan\n\n1. Implement and verify the change.",
    baseSha: context.initialSha,
  });
}

test("APPROVE with non-blocking findings returns one structured review without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "**VERDICT: APPROVE**\n\n## Blocking findings\nNone.\n\n## Non-blocking findings\n- `src/a.ts:12` consider a clearer name\n\n## Out-of-scope findings\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-approve", reviewRequest(context));
  assert.equal(result.output.includes("VERDICT: APPROVE"), true);
  assert.equal(result.review.action, "approved");
  assert.equal(result.review.verdict, "APPROVE");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.blocking, []);
  assert.deepEqual(result.review.nonBlocking, ["`src/a.ts:12` consider a clearer name"]);
  assert.deepEqual(result.review.outOfScope, []);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);
});

test("REQUEST CHANGES returns request_changes findings without spawning developer rework", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "**VERDICT: REQUEST_CHANGES**\n\n**Blocking findings:**\n- `src/a.ts:1` fix the bug\n\n**Non-blocking findings:** None.\n**Out-of-scope findings:** None.\n",
  ]);
  const result = await context.runtime.run("chat-request-changes", reviewRequest(context));
  assert.equal(result.review.action, "request_changes");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.blocking, ["`src/a.ts:1` fix the bug"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
  assert.equal(context.prompts().length, 1);
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);
  assert.equal(result.baseSha, context.initialSha);
});

test("COMMENT escalates to the operator with an explicit question and no developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: COMMENT\n\n## Blocking findings\n- `src/a.ts:1` unclear requirement\n\n## Non-blocking findings\nNone.\n\n## Out-of-scope findings\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-comment", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "COMMENT");
  assert.equal(result.review.escalationReason, "comment");
  assert.deepEqual(result.review.blocking, ["`src/a.ts:1` unclear requirement"]);
  assert.match(result.review.question, /VERDICT: COMMENT/);
  assert.match(result.review.question, /\?/);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("missing and invalid verdicts escalate explicitly without matching later lines", { timeout: 30_000 }, async (t) => {
  const missing = setup(t);
  missing.setOutputs(["Blocking findings:\n- `src/a.ts:1` issue\n\nVERDICT: APPROVE\n"]);
  const missingResult = await missing.runtime.run("chat-missing", reviewRequest(missing));
  assert.equal(missingResult.review.action, "escalate");
  assert.equal(missingResult.review.verdict, null);
  assert.equal(missingResult.review.parseStatus, "missing");
  assert.equal(missingResult.review.escalationReason, "missing_verdict");
  assert.match(missingResult.review.question, /verdict line/);
  assert.deepEqual(missing.roles(), ["reviewer.md"]);

  const invalid = setup(t);
  invalid.setOutputs(["VERDICT: LGTM\n\nBlocking findings: none.\n"]);
  const invalidResult = await invalid.runtime.run("chat-invalid", reviewRequest(invalid));
  assert.equal(invalidResult.review.action, "escalate");
  assert.equal(invalidResult.review.verdict, null);
  assert.equal(invalidResult.review.parseStatus, "invalid");
  assert.equal(invalidResult.review.escalationReason, "invalid_verdict");
  assert.match(invalidResult.review.question, /unrecognized verdict/);
  assert.deepEqual(invalid.roles(), ["reviewer.md"]);
});

test("non-blocking-only REQUEST CHANGES escalates as disagreement without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Blocking findings\nNone.\n\n## Non-blocking findings\n- `src/a.ts:3` naming suggestion\n\n## Out-of-scope findings\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-non-blocking", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.escalationReason, "disagreement");
  assert.deepEqual(result.review.blocking, []);
  assert.deepEqual(result.review.nonBlocking, ["`src/a.ts:3` naming suggestion"]);
  assert.match(result.review.question, /conflicts with its findings/);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("out-of-scope findings escalate without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Blocking findings\n- `src/a.ts:1` fix the bug\n\n## Non-blocking findings\nNone.\n\n## Out-of-scope findings\n- Blocking: `docs/other.md:3` unrelated rewrite\n",
  ]);
  const result = await context.runtime.run("chat-out-of-scope", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.escalationReason, "out_of_scope");
  assert.deepEqual(result.review.blocking, ["`src/a.ts:1` fix the bug"]);
  assert.deepEqual(result.review.outOfScope, ["Blocking: `docs/other.md:3` unrelated rewrite"]);
  assert.match(result.review.question, /outside the approved plan/);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("cancelling a chat during reviewer execution releases the directory without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const pidFile = join(context.root, "reviewer.pid");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_DELEGATE_PID_FILE", pidFile);
  context.setOutputs(["VERDICT: APPROVE\n\nBlocking findings: none.\n"]);

  const pending = context.runtime.run("chat-review-cancel", reviewRequest(context));
  const startDeadline = Date.now() + 10_000;
  while (!existsSync(pidFile) && Date.now() < startDeadline) await delay(40);
  assert.ok(existsSync(pidFile), "reviewer child must start");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(pid), true);

  context.runtime.cancelChat("chat-review-cancel");
  await assert.rejects(() => pending, (error) => {
    assert.equal(error.code, "delegation_cancelled");
    return true;
  });
  const exitDeadline = Date.now() + 5_000;
  while (isAlive(pid) && Date.now() < exitDeadline) await delay(40);
  assert.equal(isAlive(pid), false);
  assert.equal(context.runtime.isDirectoryBusy(context.project), false);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});
