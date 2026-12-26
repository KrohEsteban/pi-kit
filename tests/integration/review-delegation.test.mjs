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
    baseSha: context.initialSha,
  });
}

test("APPROVE with Notes returns one structured review without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "**VERDICT: APPROVE**\n\n## Findings\nNone.\nConfirmation prose after None is ignored.\n\n## Notes\n- `src/a.ts:12` consider a clearer name\n",
  ]);
  const result = await context.runtime.run("chat-approve", reviewRequest(context));
  assert.equal(result.output.includes("VERDICT: APPROVE"), true);
  assert.equal(result.review.action, "approved");
  assert.equal(result.review.verdict, "APPROVE");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.scope, "ok");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, []);
  assert.deepEqual(result.review.followups, []);
  assert.deepEqual(result.review.notes, ["`src/a.ts:12` consider a clearer name"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);
});

test("APPROVE with Follow-ups returns structured followups without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "**VERDICT: APPROVE**\n\n## Findings\nNone.\n\n## Follow-ups\n- [high] `src/a.ts:12` pre-existing crash (blame abc1234) — mechanism/expected/actual/criterion/evidence\n- `src/b.ts:4` adjacent variant beyond the declared threat model\n\n## Notes\n- `src/c.ts:5` naming polish\n",
  ]);
  const result = await context.runtime.run("chat-approve-followups", reviewRequest(context));
  assert.equal(result.review.action, "approved");
  assert.equal(result.review.verdict, "APPROVE");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.scope, "ok");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, []);
  assert.deepEqual(result.review.followups, [
    "[high] `src/a.ts:12` pre-existing crash (blame abc1234) — mechanism/expected/actual/criterion/evidence",
    "`src/b.ts:4` adjacent variant beyond the declared threat model",
  ]);
  assert.deepEqual(result.review.notes, ["`src/c.ts:5` naming polish"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);
});

test("REQUEST CHANGES returns request_changes Findings without spawning developer rework", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "**VERDICT: REQUEST_CHANGES**\n\n**Findings:**\n- `src/a.ts:1` fix the bug\n\n**Notes:** None.\n",
  ]);
  const result = await context.runtime.run("chat-request-changes", reviewRequest(context));
  assert.equal(result.review.action, "request_changes");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.scope, "ok");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, ["`src/a.ts:1` fix the bug"]);
  assert.deepEqual(result.review.notes, []);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
  assert.equal(context.prompts().length, 1);
  assert.equal(existsSync(join(context.project, "delegated-feature.txt")), false);
  assert.equal(result.baseSha, context.initialSha);
});

test("REQUEST CHANGES with no Findings is an invalid verdict without an operator question", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Findings\nNone.\n\n## Notes\n- `src/a.ts:3` naming suggestion\n",
  ]);
  const result = await context.runtime.run("chat-notes-only", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.escalationReason, "invalid_verdict");
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, []);
  assert.deepEqual(result.review.notes, ["`src/a.ts:3` naming suggestion"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("APPROVE with Findings is an invalid verdict without an operator question", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: APPROVE\n\n## Findings\n- `src/a.ts:1` fix the bug\n\n## Notes\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-approve-with-findings", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "APPROVE");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.escalationReason, "invalid_verdict");
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, ["`src/a.ts:1` fix the bug"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("Follow-ups alongside Findings do not escalate and do not hide request_changes", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Findings\n- `src/a.ts:1` fix the bug\n\n## Follow-ups\n- [medium] `docs/other.md:3` pre-existing unrelated rewrite (blame abc1234)\n\n## Notes\n- `src/style.ts:4` naming polish\n",
  ]);
  const result = await context.runtime.run("chat-notes-with-findings", reviewRequest(context));
  assert.equal(result.review.action, "request_changes");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, ["`src/a.ts:1` fix the bug"]);
  assert.deepEqual(result.review.followups, ["[medium] `docs/other.md:3` pre-existing unrelated rewrite (blame abc1234)"]);
  assert.deepEqual(result.review.notes, ["`src/style.ts:4` naming polish"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("SCOPE: SPLIT is carried in the structured review without escalation", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: APPROVE\nSCOPE: SPLIT mixes two unrelated features\n\n## Findings\nNone.\n\n## Notes\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-scope-split", reviewRequest(context));
  assert.equal(result.review.action, "approved");
  assert.equal(result.review.scope, "split");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, []);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("explicit QUESTION escalates with the reviewer question and no developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\nQUESTION: Should the migration keep legacy rows or delete them?\n\n## Findings\n- `src/a.ts:1` unclear requirement\n\n## Notes\nNone.\n",
  ]);
  const result = await context.runtime.run("chat-question", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.escalationReason, "question");
  assert.equal(result.review.question, "Should the migration keep legacy rows or delete them?");
  assert.deepEqual(result.review.findings, ["`src/a.ts:1` unclear requirement"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("missing and invalid verdicts escalate without an operator question", { timeout: 30_000 }, async (t) => {
  const missing = setup(t);
  missing.setOutputs(["## Findings\n- `src/a.ts:1` issue\n\nVERDICT: APPROVE\n"]);
  const missingResult = await missing.runtime.run("chat-missing", reviewRequest(missing));
  assert.equal(missingResult.review.action, "escalate");
  assert.equal(missingResult.review.verdict, null);
  assert.equal(missingResult.review.parseStatus, "missing");
  assert.equal(missingResult.review.escalationReason, "missing_verdict");
  assert.equal(missingResult.review.question, null);
  assert.deepEqual(missing.roles(), ["reviewer.md"]);

  const invalid = setup(t);
  invalid.setOutputs(["VERDICT: LGTM\n\n## Findings\nNone.\n"]);
  const invalidResult = await invalid.runtime.run("chat-invalid", reviewRequest(invalid));
  assert.equal(invalidResult.review.action, "escalate");
  assert.equal(invalidResult.review.verdict, null);
  assert.equal(invalidResult.review.parseStatus, "invalid");
  assert.equal(invalidResult.review.escalationReason, "invalid_verdict");
  assert.equal(invalidResult.review.question, null);
  assert.deepEqual(invalid.roles(), ["reviewer.md"]);

  const comment = setup(t);
  comment.setOutputs(["VERDICT: COMMENT\n\n## Findings\n- `src/a.ts:1` maybe\n\n## Notes\nNone.\n"]);
  const commentResult = await comment.runtime.run("chat-comment", reviewRequest(comment));
  assert.equal(commentResult.review.action, "escalate");
  assert.equal(commentResult.review.verdict, null);
  assert.equal(commentResult.review.escalationReason, "invalid_verdict");
  assert.equal(commentResult.review.question, null);
  assert.deepEqual(comment.roles(), ["reviewer.md"]);
});

test("trailing top-level QUESTION after a non-empty section escalates with the question", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Findings\n- `a.ts:1` broken\n\n## Notes\n- `b.ts:2` note\nQUESTION: Which API shape?",
  ]);
  const result = await context.runtime.run("chat-trailing-question", reviewRequest(context));
  assert.equal(result.review.action, "escalate");
  assert.equal(result.review.verdict, "REQUEST CHANGES");
  assert.equal(result.review.parseStatus, "valid");
  assert.equal(result.review.escalationReason, "question");
  assert.equal(result.review.question, "Which API shape?");
  assert.equal(result.review.scope, "ok");
  assert.deepEqual(result.review.findings, ["`a.ts:1` broken"]);
  assert.deepEqual(result.review.notes, ["`b.ts:2` note"]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("metadata-like bullets inside Findings and Notes stay content without escalating", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  context.setOutputs([
    "VERDICT: REQUEST CHANGES\n\n## Findings\n- `SCOPE: SPLIT` is misdocumented at `src/a.ts:1`\n- `VERDICT: APPROVE` contradicts the diff at `src/b.ts:2`\n\n## Notes\n- `QUESTION: should this be uppercase?` style only\n- `SCOPE: SPLIT` note wording\n",
  ]);
  const result = await context.runtime.run("chat-metadata-bullets", reviewRequest(context));
  assert.equal(result.review.action, "request_changes");
  assert.equal(result.review.scope, "ok");
  assert.equal(result.review.escalationReason, null);
  assert.equal(result.review.question, null);
  assert.deepEqual(result.review.findings, [
    "`SCOPE: SPLIT` is misdocumented at `src/a.ts:1`",
    "`VERDICT: APPROVE` contradicts the diff at `src/b.ts:2`",
  ]);
  assert.deepEqual(result.review.notes, [
    "`QUESTION: should this be uppercase?` style only",
    "`SCOPE: SPLIT` note wording",
  ]);
  assert.deepEqual(context.roles(), ["reviewer.md"]);
});

test("cancelling a chat during reviewer execution releases the directory without developer calls", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const pidFile = join(context.root, "reviewer.pid");
  setEnv(t, "FAKE_ROLE_HANG", "1");
  setEnv(t, "FAKE_DELEGATE_PID_FILE", pidFile);
  context.setOutputs(["VERDICT: APPROVE\nSCOPE: OK\n## Findings\nNone.\n"]);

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
