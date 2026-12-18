import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-dream-cli-"));
  const home = join(directory, "home");
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, home, bin };
}

function runCli(home, bin, args, extraEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: { ...process.env, PI_KIT_HOME: home, PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
    encoding: "utf8",
  });
}

function writeHistory(home, entries) {
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(
    join(home, "memory", "history.jsonl"),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

const ENTRY = (role, text) => ({
  timestamp: "2026-12-14T12:00:00.000Z",
  chat_id: "chat-1",
  role,
  text,
});

test("CLI dream processes pending history and staging once with unified artifacts", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);

  const empty = runCli(home, bin, ["dream"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { ran: false, processed: 0, cursor: 0 });

  writeHistory(home, [ENTRY("user", "first"), ENTRY("assistant", "second")]);
  const historyBefore = readFileSync(join(home, "memory", "history.jsonl"), "utf8");
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");

  const run = runCli(home, bin, ["dream"]);
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ran, true);
  assert.equal(parsed.processed, 2);
  assert.equal(parsed.cursor, 2);
  assert.equal(parsed.output, "fake dream ok");
  assert.equal(readFileSync(join(home, "memory", ".dream_cursor"), "utf8"), "2\n");
  assert.equal(readFileSync(join(home, "memory", "history.jsonl"), "utf8"), historyBefore);

  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  assert.equal(statSync(runDirectory).mode & 0o777, 0o700);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), false);
  const prompt = readFileSync(join(runDirectory, "prompt.md"), "utf8");
  assert.match(prompt, /Consolidate 2 pending memory history entries/);
  assert.match(prompt, /memory\/staging\/pending\.md/);
  assert.doesNotMatch(prompt, /approved plan:/i);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "fake dream ok\n");
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "fake dream ok\n");
  assert.equal(statSync(join(runDirectory, "output.md")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runDirectory, "report.md")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runDirectory, "prompt.md")).mode & 0o777, 0o600);
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(statSync(join(runDirectory, "meta.json")).mode & 0o777, 0o600);
  assert.equal(meta.status, "completed");
  assert.equal(meta.processed, 2);
  assert.equal(meta.proposals, 1);
  assert.equal(meta.cursorBefore, 0);
  assert.equal(meta.cursorAfter, 2);
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.error, null);
  assert.equal(meta.sliceRemoved, true);
  assert.equal(meta.report, `agent-runs/${runs[0]}/report.md`);
  assert.equal(existsSync(join(home, "memory", "staging", "pending.md")), false);
  const archives = readdirSync(join(home, "memory", "archive"));
  assert.equal(archives.length, 1);
  assert.equal(
    readFileSync(join(home, "memory", "archive", archives[0], "pending.md"), "utf8"),
    "pending idea\n",
  );

  const again = runCli(home, bin, ["dream"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ran: false, processed: 0, cursor: 2 });
  assert.equal(readdirSync(join(home, "agent-runs")).length, 1, "no-op run writes no artifacts");
});

test("CLI dream keeps the cursor, slice, staging and partial artifacts when the child fails", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t);
  writeHistory(home, [ENTRY("user", "only")]);
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");
  const result = runCli(home, bin, ["dream"], {
    FAKE_ROLE_OUTPUT: "partial dream output",
    FAKE_ROLE_EXIT_CODE: "1",
    FAKE_ROLE_STDERR: "fake dream error",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fake dream error/);
  assert.equal(existsSync(join(home, "memory", ".dream_cursor")), false);
  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  assert.ok(existsSync(join(runDirectory, "prompt.md")));
  const slice = readFileSync(join(runDirectory, "slice.jsonl"), "utf8").trim().split("\n");
  assert.equal(slice.length, 1);
  assert.equal(readFileSync(join(runDirectory, "output.md"), "utf8"), "partial dream output\n");
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "partial dream output\n");
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, 1);
  assert.equal(meta.error, "fake dream error");
  assert.equal(meta.sliceRemoved, false);
  assert.equal(meta.cursorAfter, null);
  assert.equal(readFileSync(join(home, "memory", "staging", "pending.md"), "utf8"), "pending idea\n");
  assert.equal(existsSync(join(home, "memory", "archive")), false);
});
