import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildDriftSteerMessage,
  formatPiChildProgress,
  isValidGitRevision,
  mergeChangedPaths,
  resolveSupervisionConfig,
  resolveSupervisionTickMs,
  supervisionInputFromDelegationConfig,
} from "../../../dist/application/pi-child.js";
import { DreamService } from "../../../dist/application/dream-service.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { PiDelegationRuntime } from "../../../dist/infrastructure/pi-delegation-runtime.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

test("resolves supervision defaults, disabled values, and bounded thresholds", () => {
  assert.deepEqual(resolveSupervisionConfig(), {
    stallTimeoutMs: 300_000,
    stallAbortMultiplier: 2,
    stallAbortMs: 600_000,
    maxChangedFiles: 30,
    driftGraceMs: 120_000,
    driftHardMaxChangedFiles: 60,
  });
  assert.deepEqual(resolveSupervisionConfig({
    stallTimeoutMs: 0,
    stallAbortMultiplier: 1,
    maxChangedFiles: 0,
    driftGraceMs: 0,
    driftHardMaxChangedFiles: 0,
  }), {
    stallTimeoutMs: 0,
    stallAbortMultiplier: 1,
    stallAbortMs: 0,
    maxChangedFiles: 0,
    driftGraceMs: 0,
    driftHardMaxChangedFiles: 0,
  });
  assert.equal(resolveSupervisionConfig({ stallTimeoutMs: 100, stallAbortMultiplier: 1.5 }).stallAbortMs, 150);
  assert.equal(resolveSupervisionConfig({ stallAbortMultiplier: 1 }).stallAbortMs, 300_000);
  assert.equal(resolveSupervisionConfig({ maxChangedFiles: 0, driftHardMaxChangedFiles: 10 }).maxChangedFiles, 0);
  assert.equal(resolveSupervisionConfig({ maxChangedFiles: 10, driftHardMaxChangedFiles: 0 }).driftHardMaxChangedFiles, 0);
});

test("rejects invalid supervision configuration with typed codes", () => {
  const cases = [
    [{ stallTimeoutMs: -1 }, "invalid_delegation_stall_timeout"],
    [{ stallTimeoutMs: Number.NaN }, "invalid_delegation_stall_timeout"],
    [{ stallTimeoutMs: Number.POSITIVE_INFINITY }, "invalid_delegation_stall_timeout"],
    [{ stallTimeoutMs: 0.25 }, "invalid_delegation_stall_timeout"],
    [{ stallAbortMultiplier: 0.5 }, "invalid_delegation_stall_abort_multiplier"],
    [{ stallAbortMultiplier: Number.POSITIVE_INFINITY }, "invalid_delegation_stall_abort_multiplier"],
    [{ stallAbortMultiplier: 1e308 }, "invalid_delegation_stall_abort_multiplier"],
    [{ maxChangedFiles: -1 }, "invalid_delegation_max_changed_files"],
    [{ maxChangedFiles: 1.5 }, "invalid_delegation_max_changed_files"],
    [{ driftGraceMs: -1 }, "invalid_delegation_drift_grace"],
    [{ driftGraceMs: Number.POSITIVE_INFINITY }, "invalid_delegation_drift_grace"],
    [{ driftGraceMs: 0.25 }, "invalid_delegation_drift_grace"],
    [{ driftHardMaxChangedFiles: -1 }, "invalid_delegation_drift_hard_max_changed_files"],
    [{ driftHardMaxChangedFiles: 1.5 }, "invalid_delegation_drift_hard_max_changed_files"],
    [{ maxChangedFiles: 30, driftHardMaxChangedFiles: 30 }, "invalid_delegation_drift_limits"],
    [{ maxChangedFiles: 30, driftHardMaxChangedFiles: 20 }, "invalid_delegation_drift_limits"],
  ];
  for (const [input, code] of cases) {
    assert.throws(() => resolveSupervisionConfig(input), (error) => error.code === code);
  }
});

test("resolves a bounded supervision tick that scales down for short thresholds", () => {
  const defaults = resolveSupervisionConfig();
  assert.equal(resolveSupervisionTickMs(defaults), 1_000);
  assert.equal(resolveSupervisionTickMs(resolveSupervisionConfig({ stallTimeoutMs: 400, driftGraceMs: 120_000 })), 100);
  assert.equal(resolveSupervisionTickMs(resolveSupervisionConfig({ stallTimeoutMs: 10, driftGraceMs: 10 })), 50);
  assert.equal(resolveSupervisionTickMs(defaults, 25), 25);
  assert.equal(resolveSupervisionTickMs(defaults, 0.5), 1);
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    assert.throws(
      () => resolveSupervisionTickMs(defaults, invalid),
      (error) => error.code === "invalid_supervision_tick",
    );
  }
});

test("builds a bounded drift steer message without revert wording", () => {
  const message = buildDriftSteerMessage({ changedFiles: 31, maxChangedFiles: 30 });
  assert.ok(message.length <= 400);
  assert.match(message, /31 files changed/);
  assert.match(message, /limit 30/);
  assert.match(message, /Stop expanding scope/);
  assert.match(message, /wrap up/i);
  assert.match(message, /report/i);
  assert.doesNotMatch(message, /revert|restore|reset|discard|undo/i);
});

test("merges changed paths and validates git revisions", () => {
  assert.deepEqual(
    mergeChangedPaths(["src/a.ts", "src/b.ts"], ["src/b.ts", "untracked.txt", ""], ["a", "a ", " a", "  "]),
    ["src/a.ts", "src/b.ts", "untracked.txt", "a", "a ", " a", "  "],
  );
  assert.equal(isValidGitRevision("8af3adb"), true);
  assert.equal(isValidGitRevision("A".repeat(40)), true);
  assert.equal(isValidGitRevision("abc"), false);
  assert.equal(isValidGitRevision("abc123g"), false);
  assert.equal(isValidGitRevision(null), false);
  assert.equal(isValidGitRevision("--all"), false);
});

test("formats supervision progress milestones with elapsed time and bounded detail", () => {
  const longDetail = "d".repeat(500);
  for (const [kind, expected] of [
    ["stall_warning", /developer \(build\) stall warning/],
    ["stall_abort", /developer \(build\) stalled and aborted/],
    ["drift_warning", /developer \(build\) drift warning/],
    ["drift_steer", /developer \(build\) steer sent/],
    ["drift_steer_failed", /developer \(build\) steer failed/],
    ["drift_abort", /developer \(build\) aborted for drift/],
  ]) {
    const message = formatPiChildProgress({
      label: "developer (build)",
      kind,
      elapsedMs: 61_000,
      supervisionDetail: longDetail,
    });
    assert.match(message, expected);
    assert.match(message, /elapsed 1m 1s/);
    assert.ok(message.length <= 600);
    assert.ok(message.includes("…"));
  }
  assert.match(
    formatPiChildProgress({
      label: "developer (build)",
      kind: "stall_warning",
      elapsedMs: 0,
      supervisionDetail: "no activity",
    }),
    /no activity/,
  );
});

test("supervision input mirrors delegation runtime configuration", () => {
  assert.deepEqual(supervisionInputFromDelegationConfig({
    progressIntervalMs: 180_000,
    stallTimeoutMs: 1_000,
    stallAbortMultiplier: 2,
    maxChangedFiles: 30,
    driftGraceMs: 500,
    driftHardMaxChangedFiles: 60,
  }), {
    stallTimeoutMs: 1_000,
    stallAbortMultiplier: 2,
    maxChangedFiles: 30,
    driftGraceMs: 500,
    driftHardMaxChangedFiles: 60,
  });
});

test("delegation runtime and Dream validate supervision eagerly before side effects", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-supervision-validation-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const calls = [];
  const processRunner = {
    async run(...args) {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const childRunner = {
    async run() {
      throw new Error("runner must not be invoked");
    },
  };
  for (const [input, code] of [
    [{ stallTimeoutMs: -1 }, "invalid_delegation_stall_timeout"],
    [{ stallAbortMultiplier: 0.5 }, "invalid_delegation_stall_abort_multiplier"],
    [{ maxChangedFiles: 1.5 }, "invalid_delegation_max_changed_files"],
    [{ driftGraceMs: -1 }, "invalid_delegation_drift_grace"],
    [{ driftHardMaxChangedFiles: -1 }, "invalid_delegation_drift_hard_max_changed_files"],
    [{ maxChangedFiles: 60, driftHardMaxChangedFiles: 30 }, "invalid_delegation_drift_limits"],
  ]) {
    assert.throws(
      () => new PiDelegationRuntime(process.cwd(), paths, processRunner, {
        childRunner,
        supervision: input,
      }),
      (error) => error.code === code,
    );
    const store = new MemoryStore();
    const memory = new MemoryService(store, paths, 8000);
    assert.throws(
      () => new DreamService(memory, store, paths, childRunner, process.cwd(), {
        supervision: input,
      }),
      (error) => error.code === code,
    );
  }
  assert.deepEqual(calls, []);
  assert.equal(existsSync(paths.agentRunsDirectory), true);
  assert.deepEqual(readdirSync(paths.agentRunsDirectory), []);
});
