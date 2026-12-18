import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

function setup(t, script) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-dream-cli-"));
  const home = join(directory, "home");
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  writeFileSync(fakePi, script);
  chmodSync(fakePi, 0o755);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, home, bin };
}

function runCli(home, bin, args) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: { ...process.env, PI_KIT_HOME: home, PATH: `${bin}:${process.env.PATH}` },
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

test("CLI dream processes pending history once and no-ops afterwards", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t, "#!/bin/sh\nprintf 'fake dream ok\\n'\nexit 0\n");

  const empty = runCli(home, bin, ["dream"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { ran: false, processed: 0, cursor: 0 });

  writeHistory(home, [ENTRY("user", "first"), ENTRY("assistant", "second")]);
  const run = runCli(home, bin, ["dream"]);
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ran, true);
  assert.equal(parsed.processed, 2);
  assert.equal(parsed.cursor, 2);
  assert.equal(parsed.output, "fake dream ok");
  assert.equal(readFileSync(join(home, "memory", ".dream_cursor"), "utf8"), "2\n");
  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), false);
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "fake dream ok\n");
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "completed");
  assert.equal(meta.processed, 2);
  assert.equal(meta.cursorBefore, 0);
  assert.equal(meta.cursorAfter, 2);
  assert.equal(meta.sliceRemoved, true);
  assert.equal(existsSync(join(home, "memory", "staging", "dream-slice.jsonl")), false);
  assert.equal(existsSync(join(home, "memory", "staging", "dream-report.md")), false);

  const again = runCli(home, bin, ["dream"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ran: false, processed: 0, cursor: 2 });
  assert.equal(readdirSync(join(home, "agent-runs")).length, 1, "no-op run writes no artifacts");
});

test("CLI dream keeps the cursor and run artifacts when the fake pi process fails", { timeout: 30_000 }, (t) => {
  const { home, bin } = setup(t, "#!/bin/sh\necho 'partial dream output'\necho 'fake dream error' >&2\nexit 1\n");
  writeHistory(home, [ENTRY("user", "only")]);
  mkdirSync(join(home, "memory", "staging"), { recursive: true });
  writeFileSync(join(home, "memory", "staging", "pending.md"), "pending idea\n");
  const result = runCli(home, bin, ["dream"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fake dream error/);
  assert.equal(existsSync(join(home, "memory", ".dream_cursor")), false);
  const runs = readdirSync(join(home, "agent-runs"));
  assert.equal(runs.length, 1);
  const runDirectory = join(home, "agent-runs", runs[0]);
  const slice = readFileSync(join(runDirectory, "slice.jsonl"), "utf8").trim().split("\n");
  assert.equal(slice.length, 1);
  assert.equal(readFileSync(join(runDirectory, "report.md"), "utf8"), "partial dream output\n");
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, 1);
  assert.match(meta.error, /fake dream error/);
  assert.equal(meta.sliceRemoved, false);
  assert.equal(existsSync(join(home, "memory", "staging", "dream-slice.jsonl")), false);
  assert.equal(existsSync(join(home, "memory", "staging", "dream-report.md")), false);
  assert.equal(readFileSync(join(home, "memory", "staging", "pending.md"), "utf8"), "pending idea\n");
  assert.equal(existsSync(join(home, "memory", "archive")), false);
});
