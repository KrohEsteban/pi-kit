import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PACKAGE_LOCK_DETAIL_CHARS,
  inspectPackageLock,
} from "../../../dist/infrastructure/package-lock.js";

function queueRunner(...results) {
  const queue = [...results];
  const runner = {
    calls: [],
    async run(command, args, timeoutMs) {
      this.calls.push({ command, args, timeoutMs });
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      }
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return runner;
}

function ok(stdout) {
  return { code: 0, stdout, stderr: "" };
}

test("inspectPackageLock treats a clean package lock as ok using read-only git commands", async () => {
  const runner = queueRunner(
    ok("/repo\n"),
    ok("\n"),
    ok(""),
  );
  const result = await inspectPackageLock(runner, "/repo", 4_321);
  assert.equal(result.ok, true);
  assert.equal(result.state, "clean");
  assert.equal(result.detail, "package-lock.json has no tracked changes");
  assert.deepEqual(runner.calls, [
    { command: "git", args: ["-C", "/repo", "rev-parse", "--show-toplevel"], timeoutMs: 4_321 },
    { command: "git", args: ["-C", "/repo", "rev-parse", "--show-prefix"], timeoutMs: 4_321 },
    {
      command: "git",
      args: ["-C", "/repo", "status", "--porcelain=v1", "-z", "--untracked-files=no"],
      timeoutMs: 4_321,
    },
  ]);
});

test("inspectPackageLock reports only a modified lock with the exact path-limited restore command", async () => {
  const runner = queueRunner(
    ok("/repo\n"),
    ok("\n"),
    ok(" M package-lock.json\0"),
  );
  const result = await inspectPackageLock(runner, "/repo", 5_000);
  assert.equal(result.ok, false);
  assert.equal(result.state, "lock_only");
  assert.equal(result.root, "/repo");
  assert.equal(result.lockPath, "package-lock.json");
  assert.equal(
    result.restoreCommand,
    "git -C '/repo' restore --source=HEAD --staged --worktree -- 'package-lock.json'",
  );
  assert.ok(result.detail.includes(result.restoreCommand));
  assert.match(result.detail, /Pi npm peer\/optional pruning/);
});

test("inspectPackageLock quotes staged paths and roots containing spaces and apostrophes", async () => {
  const packageRoot = "/repo/packages/my app";
  const runner = queueRunner(
    ok("/tmp/pi kit's repo\n"),
    ok("packages/my app/\n"),
    ok("M  packages/my app/package-lock.json\0"),
  );
  const result = await inspectPackageLock(runner, packageRoot, 5_000);
  assert.equal(result.ok, false);
  assert.equal(result.root, "/tmp/pi kit's repo");
  assert.equal(result.lockPath, "packages/my app/package-lock.json");
  assert.equal(
    result.restoreCommand,
    "git -C '/tmp/pi kit'\\''s repo' restore --source=HEAD --staged --worktree -- 'packages/my app/package-lock.json'",
  );
  assert.ok(result.detail.includes(result.restoreCommand));
});

test("inspectPackageLock distinguishes mixed changes and warns to preserve intentional manifest edits", async () => {
  const runner = queueRunner(
    ok("/repo\n"),
    ok("\n"),
    ok(" M package-lock.json\0 M package.json\0 M src/index.ts\0"),
  );
  const result = await inspectPackageLock(runner, "/repo", 5_000);
  assert.equal(result.ok, false);
  assert.equal(result.state, "mixed");
  assert.match(result.detail, /package-lock\.json modified alongside 2 other tracked changes/);
  assert.match(result.detail, /package\.json/);
  assert.match(result.detail, /review and preserve intentional package\.json\/dependency changes/);
  assert.match(result.detail, /do not run a blanket checkout or reset/);
  assert.match(result.detail, /Only if the lock diff is solely Pi peer pruning/);
  assert.ok(result.detail.includes(result.restoreCommand));
  assert.equal(
    result.restoreCommand,
    "git -C '/repo' restore --source=HEAD --staged --worktree -- 'package-lock.json'",
  );
});

test("inspectPackageLock uses the package root prefix to locate the nested lockfile", async () => {
  const runner = queueRunner(
    ok("/repo\n"),
    ok("packages/sub/\n"),
    ok(" M packages/sub/package-lock.json\0"),
  );
  const result = await inspectPackageLock(runner, "/repo/packages/sub", 5_000);
  assert.equal(result.ok, false);
  assert.equal(result.lockPath, "packages/sub/package-lock.json");
  assert.equal(
    result.restoreCommand,
    "git -C '/repo' restore --source=HEAD --staged --worktree -- 'packages/sub/package-lock.json'",
  );

  const cleanRunner = queueRunner(
    ok("/repo\n"),
    ok("packages/sub/\n"),
    ok(" M package-lock.json\0"),
  );
  const cleanNested = await inspectPackageLock(cleanRunner, "/repo/packages/sub", 5_000);
  assert.equal(cleanNested.ok, true, "a different package-lock outside the package root is ignored");
  assert.equal(cleanNested.detail, "package-lock.json has no tracked changes");
});

test("inspectPackageLock parses rename and copy entries without counting original paths", async () => {
  const runner = queueRunner(
    ok("/repo\n"),
    ok("packages/sub/\n"),
    ok(
      "R  packages/sub/renamed.ts\0packages/sub/old.ts\0"
      + "C  packages/sub/copied.ts\0packages/sub/source.ts\0"
      + " M packages/sub/package-lock.json\0",
    ),
  );
  const result = await inspectPackageLock(runner, "/repo/packages/sub", 5_000);
  assert.equal(result.ok, false);
  assert.match(
    result.detail,
    /modified alongside 2 other tracked changes \(packages\/sub\/renamed\.ts, packages\/sub\/copied\.ts\)/,
  );
});

test("inspectPackageLock skips checkouts outside git", async () => {
  const runner = queueRunner({
    code: 128,
    stdout: "",
    stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
  });
  const result = await inspectPackageLock(runner, "/tmp/not-a-repo", 5_000);
  assert.deepEqual(result, { ok: true, state: "skipped", detail: "skipped: not a git checkout" });
  assert.equal(runner.calls.length, 1);
});

test("inspectPackageLock bounds command failures and runner errors", async () => {
  const statusRunner = queueRunner(
    ok("/repo\n"),
    ok("\n"),
    { code: 128, stdout: "", stderr: `fatal: ${"x".repeat(2_000)}` },
  );
  const statusResult = await inspectPackageLock(statusRunner, "/repo", 5_000);
  assert.equal(statusResult.ok, false);
  assert.equal(statusResult.state, "error");
  assert.match(statusResult.detail, /^package-lock check failed: fatal:/);
  assert.ok(statusResult.detail.length <= MAX_PACKAGE_LOCK_DETAIL_CHARS);

  const errorRunner = queueRunner(new Error(`Command timed out: ${"y".repeat(2_000)}`));
  const errorResult = await inspectPackageLock(errorRunner, "/repo", 5_000);
  assert.equal(errorResult.ok, false);
  assert.equal(errorResult.state, "error");
  assert.match(errorResult.detail, /^package-lock check failed: Command timed out:/);
  assert.ok(errorResult.detail.length <= MAX_PACKAGE_LOCK_DETAIL_CHARS);
});
