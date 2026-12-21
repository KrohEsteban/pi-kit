import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DoctorService } from "../../../dist/application/doctor-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";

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
  assert.ok(paths.home !== "");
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
    assert.match(check.detail, new RegExp(`error=${errorCode ?? "-"}`));
    assert.match(check.detail, /steps=refresh-links:pending,compose-up:pending,restart-engine:pending,verify:pending/);
    assert.ok(check.detail.length <= 400);
  }
});
