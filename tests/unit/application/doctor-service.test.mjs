import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DoctorService } from "../../../dist/application/doctor-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class FakeRunner {
  calls = [];
  failures = new Map();

  async run(command, args, timeoutMs) {
    this.calls.push({ command, args, timeoutMs });
    const failure = this.failures.get(command);
    if (failure !== undefined) throw failure;
    return { code: 0, stdout: `${command} version 1`, stderr: "" };
  }
}

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-doctor-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const runner = new FakeRunner();
  const doctor = new DoctorService(process.cwd(), paths, runner, options);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, runner, doctor };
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
  assert.ok(paths.home !== "");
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
  assert.equal(runner.calls.length, 7, "cache hit does not rerun commands");

  nowMs += 5_000;
  const forced = await doctor.report({ force: true });
  assert.equal(forced.cached, false);
  assert.equal(forced.checkedAt, "2026-12-14T12:00:05.000Z");
  assert.equal(runner.calls.length, 14);

  nowMs += 10_000;
  const expired = await doctor.report();
  assert.equal(expired.cached, false);
  assert.equal(runner.calls.length, 21);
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
