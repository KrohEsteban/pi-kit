import assert from "node:assert/strict";
import test from "node:test";
import { PRUNE_USAGE, parsePruneArgs } from "../../../dist/presentation/prune-args.js";

test("parses strict prune flags and duration format", () => {
  assert.deepEqual(parsePruneArgs([]), {
    sessions: false,
    agentRuns: false,
    artifacts: false,
    dryRun: false,
  });
  assert.deepEqual(parsePruneArgs(["--sessions", "--dry-run"]), {
    sessions: true,
    agentRuns: false,
    artifacts: false,
    dryRun: true,
  });
  assert.deepEqual(parsePruneArgs(["--agent-runs", "--older-than", "30d"]), {
    sessions: false,
    agentRuns: true,
    artifacts: false,
    dryRun: false,
    olderThanDays: 30,
  });
  assert.deepEqual(parsePruneArgs(["--artifacts", "--dry-run"]), {
    sessions: false,
    agentRuns: false,
    artifacts: true,
    dryRun: true,
  });
  assert.deepEqual(parsePruneArgs(["--older-than", "1.5d", "--dry-run"]), {
    sessions: false,
    agentRuns: false,
    artifacts: false,
    dryRun: true,
    olderThanDays: 1.5,
  });
  assert.match(PRUNE_USAGE, /pi-kit prune/);
  assert.match(PRUNE_USAGE, /--artifacts/);
});

test("rejects unknown flags, duplicate flags, positionals, and invalid durations", () => {
  for (const args of [
    ["--bogus"],
    ["extra"],
    ["--sessions", "--sessions"],
    ["--older-than"],
    ["--older-than", "--dry-run"],
    ["--older-than", "30"],
    ["--older-than", "0d"],
    ["--older-than", "-1d"],
    ["--older-than", "1w"],
    ["--older-than", "1d", "--older-than", "2d"],
  ]) {
    assert.throws(
      () => parsePruneArgs(args),
      (error) => error.code === "invalid_prune_usage",
      JSON.stringify(args),
    );
  }
});
