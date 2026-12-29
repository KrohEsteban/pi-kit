import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import { UpdateTransaction } from "../../../dist/application/update-transaction.js";
import { PackageUpdateRunner } from "../../../dist/infrastructure/package-update-runner.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";

const BASE_MS = Date.parse("2026-12-14T12:00:00.000Z");
const OPERATION_ID = "11111111-1111-4111-8111-111111111111";

function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-update-transaction-"));
  const databasePath = join(directory, "state.sqlite");
  const store = new UpdateRepository(databasePath);
  let nowMs = BASE_MS;
  const events = [];
  const logs = [];
  let sleepCalls = 0;
  let webHealthCalls = 0;
  let webServiceProbeCalls = 0;
  let revisionReads = 0;
  let engineStopped = false;
  const host = {
    refreshLinks: () => {
      events.push("refresh-links");
      if (overrides.refreshError !== undefined) throw overrides.refreshError;
    },
    composeUp: async (tunnel, signal) => {
      events.push(`compose-up:${tunnel}`);
      if (overrides.composeUp !== undefined) return await overrides.composeUp(tunnel, signal);
      if (overrides.composeError !== undefined) throw overrides.composeError;
    },
    engineUnitActive: async () => {
      events.push("engine-unit-active");
      if (overrides.engineUnitActiveError !== undefined) throw overrides.engineUnitActiveError;
      if (engineStopped) return overrides.unitActiveAfterStop ?? false;
      return overrides.unitActive ?? true;
    },
    restartEngine: async () => {
      events.push("restart-engine");
      if (overrides.restartError !== undefined) throw overrides.restartError;
    },
    stopEngine: async () => {
      events.push("stop-engine");
      if (overrides.stopError !== undefined) throw overrides.stopError;
      engineStopped = true;
      return { stopped: overrides.stopStopped ?? true };
    },
    startEngine: async () => {
      events.push("start-engine");
      if (overrides.startError !== undefined) throw overrides.startError;
      engineStopped = false;
    },
    readRevision: async () => {
      events.push("read-revision");
      if (overrides.readRevisionError !== undefined) throw overrides.readRevisionError;
      const revisions = overrides.revisions ?? ["rev-old", "rev-new"];
      const value = revisions[Math.min(revisionReads, revisions.length - 1)];
      revisionReads += 1;
      return value;
    },
    runPackageUpdate: async (signal) => {
      events.push("package-update");
      if (overrides.packageUpdate !== undefined) return await overrides.packageUpdate(signal);
      if (overrides.packageUpdateError !== undefined) throw overrides.packageUpdateError;
    },
    reconcileLockfile: async () => {
      events.push("reconcile-lockfile");
      if (overrides.reconcileError !== undefined) throw overrides.reconcileError;
      return overrides.reconcileSummary ?? "package-lock.json clean";
    },
    validateNewEntrypoint: () => {
      events.push("validate-entrypoint");
      if (overrides.entrypointError !== undefined) throw overrides.entrypointError;
    },
    activateCli: async () => {
      events.push("activate-cli");
      if (overrides.activateError !== undefined) throw overrides.activateError;
      if (overrides.activateReturns === true) return;
      throw new AppError("update_activate_failed", "simulated execve replacement", 500);
    },
    describeActivatedCli: () => {
      events.push("describe-cli");
      if (overrides.describeError !== undefined) throw overrides.describeError;
      return overrides.describe
        ?? "pi-kit-update-activate-v1 version=0.1.0 root=/pkg revision=rev-new";
    },
  };
  const probe = {
    engineHealthy: async () => {
      events.push("engine-health");
      if (overrides.engineHealthyError !== undefined) throw overrides.engineHealthyError;
      if (typeof overrides.engineHealthy === "function") return await overrides.engineHealthy();
      return overrides.engineHealthy ?? true;
    },
    webServiceRunning: async () => {
      webServiceProbeCalls += 1;
      events.push("web-running");
      if (overrides.webServiceRunningError !== undefined) throw overrides.webServiceRunningError;
      if (typeof overrides.webServiceRunning === "function") return await overrides.webServiceRunning();
      return overrides.webServiceRunning ?? true;
    },
    webHealthy: async () => {
      webHealthCalls += 1;
      events.push("web-health");
      if (overrides.webHealthyError !== undefined) throw overrides.webHealthyError;
      if (typeof overrides.webHealthy === "function") return await overrides.webHealthy();
      return overrides.webHealthy ?? true;
    },
  };
  const transaction = new UpdateTransaction({
    store,
    host,
    probe,
    selfIdentity: () => overrides.identity ?? { pid: 55, starttime: "77", bootId: "boot-a" },
    now: () => new Date(nowMs),
    sleep: async (ms, signal) => {
      sleepCalls += 1;
      if (signal?.aborted === true) throw new Error("aborted");
      nowMs += ms;
    },
    log: (record) => logs.push(record),
    verifyTimeoutMs: 100,
    verifyIntervalMs: 10,
    webProbeIntervalMs: overrides.webProbeIntervalMs,
    engineStopTimeoutMs: overrides.engineStopTimeoutMs ?? 100,
    engineStopPollIntervalMs: overrides.engineStopPollIntervalMs ?? 10,
  });
  if (overrides.seed !== false) {
    store.insertScheduled({
      operationId: OPERATION_ID,
      kind: overrides.kind ?? "restart",
      tunnel: overrides.tunnel ?? false,
      packageRoot: "/pkg",
      chatId: null,
      sessionId: null,
      createdAt: new Date(nowMs).toISOString(),
    });
  }
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    databasePath,
    store,
    transaction,
    events,
    logs,
    get nowMs() { return nowMs; },
    get sleepCalls() { return sleepCalls; },
    get webHealthCalls() { return webHealthCalls; },
    get webServiceProbeCalls() { return webServiceProbeCalls; },
  };
}

function prepareUpdateActivation(context, overrides = {}) {
  const startedAt = new Date(BASE_MS).toISOString();
  const identity = overrides.identity ?? { pid: 55, starttime: "77", bootId: "boot-a" };
  assert.equal(context.store.markRunning(OPERATION_ID, identity, startedAt), true);
  for (const step of ["stop-engine", "package-update", "reconcile-lockfile"]) {
    context.store.startStep(OPERATION_ID, step, startedAt);
    context.store.finishStep(OPERATION_ID, step, {
      status: "succeeded",
      finishedAt: startedAt,
      exitCode: 0,
      summary: `${step} ok`,
    });
  }
  context.store.setCurrentStep(OPERATION_ID, "reload-cli");
  context.store.startStep(OPERATION_ID, "reload-cli", startedAt);
  context.store.setRevisions(OPERATION_ID, {
    previousRevision: "rev-old",
    currentRevision: "rev-new",
  });
}

test("update transaction executes steps in order and persists bounded succeeded state", async (t) => {
  const context = setup(t, { tunnel: true });
  const result = await context.transaction.run(OPERATION_ID);
  assert.deepEqual(result, { exitCode: 0, operationId: OPERATION_ID, status: "succeeded" });
  assert.deepEqual(
    context.events.filter((event) => ["refresh-links", "compose-up:true", "restart-engine"].includes(event)),
    ["refresh-links", "compose-up:true", "restart-engine"],
  );
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "succeeded");
  assert.equal(operation.startedAt, new Date(BASE_MS).toISOString());
  assert.equal(operation.finishedAt, new Date(BASE_MS).toISOString());
  assert.equal(operation.activeKey, null);
  assert.equal(operation.currentStep, null);
  assert.equal(operation.errorCode, null);
  assert.equal(operation.noticeDelivery, null);
  assert.equal(operation.runnerPid, 55);
  assert.equal(operation.runnerStarttime, "77");
  assert.equal(operation.runnerBootId, "boot-a");
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.name), ["refresh-links", "compose-up", "restart-engine", "verify"]);
  assert.ok(steps.every((step) => step.status === "succeeded"));
  assert.ok(steps.every((step) => step.startedAt !== null && step.finishedAt !== null));
  assert.ok(steps.every((step) => step.exitCode === 0));
  assert.match(steps[0].summary, /^Refreshed runtime config, launcher, and shared instructions \(\d+\.\d+s\)$/);
  assert.ok(steps.every((step) => step.summary.length > 0 && step.summary.length <= 500));
});

test("compose failure skips restart and verify and fails the operation with compose_start_failed", async (t) => {
  const context = setup(t, {
    composeError: new AppError("compose_start_failed", "docker compose up failed", 500),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "failed");
  assert.ok(!context.events.includes("restart-engine"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "compose_start_failed");
  assert.equal(operation.activeKey, null);
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "failed", "skipped", "skipped"],
  );
  assert.equal(context.store.listSteps(OPERATION_ID)[1].summary, "docker compose up failed");
  assert.ok(context.logs.some((record) => record.event === "update_failed" && record.step === "compose-up"));
});

test("restart failure or an inactive unit fails the operation instead of claiming success", async (t) => {
  const restartFailure = setup(t, {
    restartError: new AppError("systemd_restart_failed", "simulated restart failure", 500),
  });
  const failed = await restartFailure.transaction.run(OPERATION_ID);
  assert.equal(failed.exitCode, 1);
  assert.ok(!restartFailure.events.includes("engine-health"));
  assert.equal(restartFailure.store.findById(OPERATION_ID).status, "failed");
  assert.equal(restartFailure.store.findById(OPERATION_ID).errorCode, "systemd_restart_failed");
  assert.deepEqual(
    restartFailure.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "failed", "skipped"],
  );

  const inactive = setup(t, { unitActive: false });
  const refused = await inactive.transaction.run(OPERATION_ID);
  assert.equal(refused.exitCode, 1);
  assert.ok(!inactive.events.includes("restart-engine"));
  const inactiveOperation = inactive.store.findById(OPERATION_ID);
  assert.equal(inactiveOperation.status, "failed");
  assert.equal(inactiveOperation.errorCode, "systemd_restart_failed");
  assert.match(inactiveOperation.errorMessage, /not active/);
  assert.match(inactiveOperation.errorMessage, /pi-kit service install|external terminal/);
  assert.deepEqual(
    inactive.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "failed", "skipped"],
  );
});

test("verify times out with update_verify_failed and skips nothing after the failed verify step", async (t) => {
  const context = setup(t, { engineHealthy: false });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(context.sleepCalls, 10);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.match(operation.errorMessage, /timed out after 100ms/);
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "failed"],
  );
});

test("verify fails update_verify_failed when the web service is running but web health is unhealthy", async (t) => {
  const context = setup(t, { webServiceRunning: true, webHealthy: false });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "failed");
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.match(operation.errorMessage, /timed out after 100ms/);
  assert.match(operation.errorMessage, /web service=running/);
  assert.match(operation.errorMessage, /web health=failed/);
  assert.ok(context.webHealthCalls > 0);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "succeeded", "succeeded", "failed"]);
  assert.equal(steps[3].exitCode, 1);
  assert.ok(context.logs.some((record) => record.event === "update_failed" && record.step === "verify"));
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify fails update_verify_failed when the web service is not running even if web health would pass", async (t) => {
  const context = setup(t, { webServiceRunning: false, webHealthy: true });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.equal(context.webHealthCalls, 0, "web health is skipped while Compose does not list web");
  assert.match(operation.errorMessage, /web service=not running or not listed/);
  assert.match(operation.errorMessage, /web health=not checked/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "succeeded", "succeeded", "failed"]);
  assert.equal(steps[3].exitCode, 1);
});

test("verify captures Compose web-service probe errors with bounded redacted diagnostics", async (t) => {
  const long = "x".repeat(2_000);
  const context = setup(t, {
    webServiceRunningError: new Error(
      `docker compose ps failed: TOKEN=super-secret https://user:pass@example.test/x ${long}`,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.ok(operation.errorMessage.length <= 500);
  assert.match(operation.errorMessage, /web service=probe error: docker compose ps failed/);
  assert.match(operation.errorMessage, /web health=not checked/);
  assert.ok(!operation.errorMessage.includes("super-secret"));
  assert.ok(!operation.errorMessage.includes("user:pass"));
  assert.match(operation.errorMessage, /redacted/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "succeeded", "succeeded", "failed"]);
  assert.equal(steps[3].exitCode, 1);
  assert.ok(steps.every((step) => step.summary.length <= 500));
  assert.ok(context.logs.every((record) => !JSON.stringify(record).includes("super-secret")));
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify captures engine unit probe errors without treating the engine as checked", async (t) => {
  const context = setup(t, {
    kind: "update",
    engineUnitActiveError: new Error(
      `systemctl is-active failed TOKEN=unit-secret https://user:pass@host/u ${"u".repeat(2_000)}`,
    ),
  });
  prepareUpdateActivation(context);
  const result = await context.transaction.activate(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(!context.events.includes("engine-health"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.ok(operation.errorMessage.length <= 500);
  assert.match(operation.errorMessage, /engine unit=probe error: systemctl is-active failed/);
  assert.match(operation.errorMessage, /engine health=not checked/);
  assert.ok(!operation.errorMessage.includes("unit-secret"));
  assert.ok(!operation.errorMessage.includes("user:pass"));
  assert.match(operation.errorMessage, /redacted/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), [
    "succeeded",
    "succeeded",
    "succeeded",
    "succeeded",
    "succeeded",
    "succeeded",
    "succeeded",
    "failed",
  ]);
  assert.equal(steps[7].exitCode, 1);
  assert.ok(context.logs.every((record) => !JSON.stringify(record).includes("unit-secret")));
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify reports inactive engine unit and not-checked engine health diagnostics", async (t) => {
  const context = setup(t, { kind: "update", unitActive: false });
  prepareUpdateActivation(context);
  const result = await context.transaction.activate(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "failed");
  assert.ok(!context.events.includes("engine-health"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.match(operation.errorMessage, /timed out after 100ms/);
  assert.match(operation.errorMessage, /engine unit=inactive/);
  assert.match(operation.errorMessage, /engine health=not checked/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(
    steps.map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed"],
  );
  assert.equal(steps[7].exitCode, 1);
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify captures engine health probe errors with bounded redacted diagnostics", async (t) => {
  const context = setup(t, {
    engineHealthyError: new Error(
      `engine healthz failed TOKEN=health-secret https://user:pass@host/h ${"h".repeat(2_000)}`,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.ok(operation.errorMessage.length <= 500);
  assert.match(operation.errorMessage, /engine unit=active/);
  assert.match(operation.errorMessage, /engine health=probe error: engine healthz failed/);
  assert.ok(!operation.errorMessage.includes("health-secret"));
  assert.ok(!operation.errorMessage.includes("user:pass"));
  assert.match(operation.errorMessage, /redacted/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "succeeded", "succeeded", "failed"]);
  assert.equal(steps[3].exitCode, 1);
  assert.ok(context.logs.every((record) => !JSON.stringify(record).includes("health-secret")));
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify captures web health errors with bounded redacted diagnostics", async (t) => {
  const context = setup(t, {
    webServiceRunning: true,
    webHealthyError: new Error(
      `web health failed TOKEN=web-secret https://user:pass@host/y ${"y".repeat(2_000)}`,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_verify_failed");
  assert.equal(operation.activeKey, null);
  assert.ok(operation.errorMessage.length <= 500);
  assert.match(operation.errorMessage, /web health=probe error: web health failed/);
  assert.ok(!operation.errorMessage.includes("web-secret"));
  assert.ok(!operation.errorMessage.includes("user:pass"));
  assert.match(operation.errorMessage, /redacted/);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "succeeded", "succeeded", "failed"]);
  assert.equal(steps[3].exitCode, 1);
  assert.ok(context.logs.every((record) => !JSON.stringify(record).includes("web-secret")));
  assert.ok(!context.logs.some((record) => record.event === "update_succeeded"));
});

test("verify re-probes Compose web status and recovers after a transient probe error", async (t) => {
  let probes = 0;
  const context = setup(t, {
    webProbeIntervalMs: 30,
    webServiceRunning: () => {
      probes += 1;
      if (probes === 1) throw new Error("docker compose ps failed: transient");
      return true;
    },
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.deepEqual(result, { exitCode: 0, operationId: OPERATION_ID, status: "succeeded" });
  assert.ok(context.webServiceProbeCalls >= 2);
  assert.ok(context.webHealthCalls >= 1);
  assert.equal(context.store.findById(OPERATION_ID).status, "succeeded");
});

test("verify probes Compose web status once per coarse interval instead of every poll", async (t) => {
  const once = setup(t, { engineHealthy: false });
  const timedOut = await once.transaction.run(OPERATION_ID);
  assert.equal(timedOut.exitCode, 1);
  assert.equal(once.sleepCalls, 10);
  assert.equal(once.webServiceProbeCalls, 1, "default coarse interval probes once within 100ms");

  const periodic = setup(t, { engineHealthy: false, webProbeIntervalMs: 30 });
  const stillTimedOut = await periodic.transaction.run(OPERATION_ID);
  assert.equal(stillTimedOut.exitCode, 1);
  assert.equal(periodic.webServiceProbeCalls, 4, "re-probes at 0ms, 30ms, 60ms, and 90ms");
});

test("aborting during a step cancels it, skips pending steps, and exits 143 without a success state", async (t) => {
  let composeStarted;
  const started = new Promise((resolvePromise) => { composeStarted = resolvePromise; });
  const context = setup(t, {
    composeUp: (_tunnel, signal) => {
      composeStarted();
      return new Promise((_resolvePromise, rejectPromise) => {
        signal.addEventListener("abort", () => rejectPromise(new Error("Command aborted")), { once: true });
      });
    },
  });
  const controller = new AbortController();
  const pending = context.transaction.run(OPERATION_ID, controller.signal);
  await started;
  controller.abort();
  const result = await pending;
  assert.equal(result.exitCode, 143);
  assert.equal(result.status, "cancelled");
  assert.ok(!context.events.includes("restart-engine"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "cancelled", "skipped", "skipped"]);
  assert.equal(steps[1].summary, "Cancelled by SIGTERM/SIGINT");
  assert.ok(context.logs.some((record) => record.event === "update_cancelled"));
});

test("pre-aborted scheduled operations cancel without touching the host", async (t) => {
  const context = setup(t);
  const controller = new AbortController();
  controller.abort();
  const result = await context.transaction.run(OPERATION_ID, controller.signal);
  assert.equal(result.exitCode, 143);
  assert.deepEqual(context.events, []);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  assert.ok(context.store.listSteps(OPERATION_ID).every((step) => step.status === "skipped"));
});

test("terminal operations are idempotent, running or missing operations are rejected without host calls", async (t) => {
  const terminal = setup(t);
  terminal.store.markRunning(OPERATION_ID, { pid: 1, starttime: "1", bootId: "boot" }, new Date(BASE_MS).toISOString());
  terminal.store.finishOperation(OPERATION_ID, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt: new Date(BASE_MS + 1_000).toISOString(),
  });
  const repeated = await terminal.transaction.run(OPERATION_ID);
  assert.deepEqual(repeated, { exitCode: 0, operationId: OPERATION_ID, status: "succeeded" });
  assert.deepEqual(terminal.events, []);
  assert.equal(terminal.store.findById(OPERATION_ID).finishedAt, new Date(BASE_MS + 1_000).toISOString());

  const running = setup(t);
  running.store.markRunning(OPERATION_ID, { pid: 1, starttime: "1", bootId: "boot" }, new Date(BASE_MS).toISOString());
  await assert.rejects(
    running.transaction.run(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_running",
  );
  assert.deepEqual(running.events, []);

  const missing = setup(t, { seed: false });
  await assert.rejects(
    missing.transaction.run(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_not_found",
  );
  assert.deepEqual(missing.events, []);
});

test("step summaries and errors are redacted and bounded to 500 characters", async (t) => {
  const context = setup(t, {
    composeError: new Error(
      `https://user:pass@example.test/project TOKEN=super-secret PASSWORD=hunter2 ${"x".repeat(2_000)}`,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.ok(operation.errorMessage.length <= 500);
  assert.ok(!operation.errorMessage.includes("user:pass"));
  assert.ok(!operation.errorMessage.includes("super-secret"));
  assert.ok(!operation.errorMessage.includes("hunter2"));
  assert.match(operation.errorMessage, /redacted/);
  for (const step of context.store.listSteps(OPERATION_ID)) {
    assert.ok(step.summary.length <= 500);
    assert.ok(!step.summary.includes("super-secret"));
  }
  assert.ok(context.logs.every((record) => !JSON.stringify(record).includes("super-secret")));
});


test("update preparation runs stop-engine, package-update, lockfile reconciliation, and reload-cli in order", async (t) => {
  const context = setup(t, { kind: "update" });
  const result = await context.transaction.run(OPERATION_ID);
  assert.deepEqual(result, { exitCode: 1, operationId: OPERATION_ID, status: "failed" });
  const relevant = context.events.filter((event) => [
    "stop-engine",
    "read-revision",
    "package-update",
    "reconcile-lockfile",
    "validate-entrypoint",
    "activate-cli",
  ].includes(event));
  assert.deepEqual(relevant, [
    "stop-engine",
    "read-revision",
    "package-update",
    "read-revision",
    "reconcile-lockfile",
    "validate-entrypoint",
    "activate-cli",
  ]);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.kind, "update");
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_activate_failed");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, "rev-new");
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped"],
  );
  assert.ok(context.store.listSteps(OPERATION_ID).slice(0, 3).every((step) => step.exitCode === 0));
});

test("update preparation waits for the engine to become inactive and fails stop-engine if it stays active", async (t) => {
  const context = setup(t, {
    kind: "update",
    unitActiveAfterStop: true,
    engineStopTimeoutMs: 30,
    engineStopPollIntervalMs: 10,
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(context.sleepCalls >= 2);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.errorCode, "systemd_stop_failed");
  assert.ok(!context.events.includes("package-update"));
  assert.ok(!context.events.includes("read-revision"));
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
});

test("package update failure stops before checkout mutation follow-up and preserves previous revision without rollback", async (t) => {
  const context = setup(t, {
    kind: "update",
    packageUpdateError: new AppError("package_update_failed", "pi update failed TOKEN=secret", 500),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(!context.events.includes("reconcile-lockfile"));
  assert.ok(!context.events.includes("activate-cli"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "package_update_failed");
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, null);
  assert.equal(operation.activeKey, null);
  assert.ok(!operation.errorMessage.includes("secret"));
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
});

test("dirty checkout preflight fails package-update with a typed code before reconcile and activation", async (t) => {
  const context = setup(t, {
    kind: "update",
    packageUpdateError: new AppError(
      "package_update_checkout_dirty",
      "managed package checkout has local changes (1 entry: src/app.ts); refusing to run pi update",
      500,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(context.events.includes("package-update"));
  assert.ok(!context.events.includes("reconcile-lockfile"));
  assert.ok(!context.events.includes("validate-entrypoint"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "package_update_checkout_dirty");
  assert.match(operation.errorMessage, /local changes/);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, null);
  assert.equal(operation.activeKey, null);
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
});

test("package update preflight git errors fail closed with package_update_preflight_failed", async (t) => {
  const context = setup(t, {
    kind: "update",
    packageUpdateError: new AppError(
      "package_update_preflight_failed",
      "package checkout preflight failed: spawn git ENOENT",
      500,
    ),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(!context.events.includes("reconcile-lockfile"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "package_update_preflight_failed");
  assert.match(operation.errorMessage, /preflight failed/);
  assert.equal(operation.currentRevision, null);
  assert.equal(operation.activeKey, null);
});

test("update package-update step preflight covers clean, dirty, non-git, and git-error checkouts", async (t) => {
  const scenarios = [
    {
      name: "clean",
      queue: [
        { code: 0, stdout: "/repo\n", stderr: "" },
        { code: 0, stdout: "", stderr: "" },
        { code: 0, stdout: "updated", stderr: "" },
      ],
      expectedCalls: 3,
      expectedStatus: "succeeded",
      expectedCode: null,
    },
    {
      name: "dirty",
      queue: [
        { code: 0, stdout: "/repo\n", stderr: "" },
        { code: 0, stdout: " M src/app.ts\n", stderr: "" },
      ],
      expectedCalls: 2,
      expectedStatus: "failed",
      expectedCode: "package_update_checkout_dirty",
    },
    {
      name: "non-git",
      queue: [
        { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" },
        { code: 0, stdout: "updated", stderr: "" },
      ],
      expectedCalls: 2,
      expectedStatus: "succeeded",
      expectedCode: null,
    },
    {
      name: "git-error",
      queue: [new Error("spawn git ENOENT")],
      expectedCalls: 1,
      expectedStatus: "failed",
      expectedCode: "package_update_preflight_failed",
    },
  ];
  for (const scenario of scenarios) {
    const calls = [];
    const runner = {
      async run(command, args, timeoutMs, options) {
        calls.push({ command, args, timeoutMs, options });
        const next = scenario.queue.shift();
        if (next === undefined) throw new Error(`unexpected command ${command}`);
        if (next instanceof Error) throw next;
        return next;
      },
    };
    let packageUpdate;
    const context = setup(t, {
      kind: "update",
      packageUpdate: (signal) => packageUpdate.runPackageUpdate(signal),
    });
    const paths = resolveRuntimePaths({
      PI_KIT_HOME: join(context.directory, "state"),
      HOME: join(context.directory, "home"),
      PI_CODING_AGENT_DIR: join(context.directory, "agent"),
    });
    packageUpdate = new PackageUpdateRunner("/repo", paths, runner, {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    });
    await context.transaction.run(OPERATION_ID);
    const operation = context.store.findById(OPERATION_ID);
    const packageStep = context.store.listSteps(OPERATION_ID)
      .find((step) => step.name === "package-update");
    assert.equal(packageStep.status, scenario.expectedStatus, scenario.name);
    assert.equal(calls.length, scenario.expectedCalls, scenario.name);
    if (scenario.expectedCode !== null) {
      assert.equal(operation.errorCode, scenario.expectedCode, scenario.name);
      assert.equal(operation.currentRevision, null, scenario.name);
      assert.equal(operation.activeKey, null, scenario.name);
      assert.ok(!context.events.includes("reconcile-lockfile"), scenario.name);
    } else {
      assert.equal(calls[0].command, "git", scenario.name);
      assert.deepEqual(calls[0].args, ["-C", "/repo", "rev-parse", "--show-toplevel"], scenario.name);
      if (scenario.name === "clean") {
        assert.equal(calls[1].command, "git", scenario.name);
        assert.deepEqual(
          calls[1].args,
          ["-C", "/repo", "status", "--porcelain", "--untracked-files=normal"],
          scenario.name,
        );
        assert.equal(calls[2].command, "pi", scenario.name);
      } else {
        assert.equal(calls[1].command, "pi", scenario.name);
      }
      assert.equal(operation.currentRevision, "rev-new", scenario.name);
    }
  }
});

test("lockfile mixed changes fail package_lock_dirty and skip reload/activation", async (t) => {
  const context = setup(t, {
    kind: "update",
    reconcileError: new AppError("package_lock_dirty", "package-lock.json modified alongside package.json", 500),
  });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.ok(!context.events.includes("validate-entrypoint"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.errorCode, "package_lock_dirty");
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, "rev-new");
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
});

test("cancellation during package update cancels the active step and exits 143", async (t) => {
  let started;
  const pending = new Promise((resolvePromise) => { started = resolvePromise; });
  const context = setup(t, {
    kind: "update",
    packageUpdate: () => {
      started();
      return new Promise((_resolvePromise, rejectPromise) => {
        context.controller.signal.addEventListener(
          "abort",
          () => rejectPromise(new Error("Command aborted")),
          { once: true },
        );
      });
    },
  });
  context.controller = new AbortController();
  const running = context.transaction.run(OPERATION_ID, context.controller.signal);
  await pending;
  context.controller.abort();
  const result = await running;
  assert.equal(result.exitCode, 143);
  assert.equal(result.status, "cancelled");
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, null);
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "cancelled", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
});

test("activation completes reload-cli with the new-code marker and runs remaining update steps in order", async (t) => {
  const context = setup(t, { kind: "update", tunnel: true });
  prepareUpdateActivation(context);
  const result = await context.transaction.activate(OPERATION_ID);
  assert.deepEqual(result, { exitCode: 0, operationId: OPERATION_ID, status: "succeeded" });
  const relevant = context.events.filter((event) => [
    "describe-cli",
    "refresh-links",
    "compose-up:true",
    "start-engine",
  ].includes(event));
  assert.deepEqual(relevant, ["describe-cli", "refresh-links", "compose-up:true", "start-engine"]);
  assert.ok(!context.events.includes("stop-engine"));
  assert.ok(!context.events.includes("package-update"));
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "succeeded");
  assert.equal(operation.kind, "update");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.errorCode, null);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, "rev-new");
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(steps.map((step) => step.name), [
    "stop-engine",
    "package-update",
    "reconcile-lockfile",
    "reload-cli",
    "refresh-links",
    "compose-up",
    "start-engine",
    "verify",
  ]);
  assert.ok(steps.every((step) => step.status === "succeeded"));
  const reload = steps.find((step) => step.name === "reload-cli");
  assert.match(reload.summary, /pi-kit-update-activate-v1/);
  assert.match(reload.summary, /version=0\.1\.0/);
  assert.match(reload.summary, /root=\/pkg/);
  assert.match(reload.summary, /revision=rev-new/);

  const beforeRepeat = context.events.length;
  const repeated = await context.transaction.activate(OPERATION_ID);
  assert.deepEqual(repeated, { exitCode: 0, operationId: OPERATION_ID, status: "succeeded" });
  assert.equal(context.events.length, beforeRepeat, "terminal activation is idempotent");
});

test("activation rejects wrong kind, owner, status, or step state without mutating durable state", async (t) => {
  const restartKind = setup(t, { kind: "restart" });
  const startedAt = new Date(BASE_MS).toISOString();
  assert.equal(
    restartKind.store.markRunning(OPERATION_ID, { pid: 55, starttime: "77", bootId: "boot-a" }, startedAt),
    true,
  );
  const restartOperation = restartKind.store.findById(OPERATION_ID);
  await assert.rejects(
    restartKind.transaction.activate(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_kind_mismatch",
  );
  assert.deepEqual(restartKind.events, []);
  assert.equal(restartKind.store.findById(OPERATION_ID).status, restartOperation.status);

  const wrongOwner = setup(t, { kind: "update" });
  prepareUpdateActivation(wrongOwner, { identity: { pid: 99, starttime: "77", bootId: "boot-a" } });
  await assert.rejects(
    wrongOwner.transaction.activate(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_owner_mismatch",
  );
  assert.deepEqual(wrongOwner.events, []);
  assert.equal(wrongOwner.store.findById(OPERATION_ID).status, "running");
  assert.equal(wrongOwner.store.listSteps(OPERATION_ID).find((step) => step.name === "reload-cli").status, "running");

  const scheduled = setup(t, { kind: "update" });
  await assert.rejects(
    scheduled.transaction.activate(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_state_invalid",
  );
  assert.deepEqual(scheduled.events, []);
  assert.equal(scheduled.store.findById(OPERATION_ID).status, "scheduled");

  const missingReload = setup(t, { kind: "update" });
  missingReload.store.markRunning(OPERATION_ID, { pid: 55, starttime: "77", bootId: "boot-a" }, startedAt);
  for (const step of ["stop-engine", "package-update", "reconcile-lockfile"]) {
    missingReload.store.startStep(OPERATION_ID, step, startedAt);
    missingReload.store.finishStep(OPERATION_ID, step, {
      status: "succeeded",
      finishedAt: startedAt,
      exitCode: 0,
      summary: "ok",
    });
  }
  await assert.rejects(
    missingReload.transaction.activate(OPERATION_ID),
    (error) => error instanceof AppError && error.code === "update_operation_state_invalid",
  );
  assert.deepEqual(missingReload.events, []);

  const terminal = setup(t, { kind: "update" });
  terminal.store.markRunning(OPERATION_ID, { pid: 55, starttime: "77", bootId: "boot-a" }, startedAt);
  terminal.store.finishOperation(OPERATION_ID, {
    status: "cancelled",
    errorCode: "update_cancelled",
    errorMessage: "cancelled",
    finishedAt: startedAt,
  });
  assert.deepEqual(await terminal.transaction.activate(OPERATION_ID), {
    exitCode: 0,
    operationId: OPERATION_ID,
    status: "cancelled",
  });
  assert.deepEqual(terminal.events, []);
});

test("activation fails unknown persisted steps with update_step_unknown and never fakes success", async (t) => {
  const context = setup(t, { kind: "update" });
  prepareUpdateActivation(context);
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(context.databasePath);
  raw.prepare(
    "INSERT INTO update_steps (operation_id, name, position, status, started_at, finished_at, exit_code, summary) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, '')",
  ).run(OPERATION_ID, "mystery-step", 4);
  raw.close();
  const result = await context.transaction.activate(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "failed");
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "update_step_unknown");
  assert.equal(operation.activeKey, null);
  const steps = context.store.listSteps(OPERATION_ID);
  const unknown = steps.find((step) => step.name === "mystery-step");
  assert.equal(unknown.status, "failed");
  assert.ok(!context.events.includes("refresh-links"));
  for (const name of ["refresh-links", "compose-up", "start-engine", "verify"]) {
    assert.equal(steps.find((step) => step.name === name).status, "skipped");
  }
});

test("activation failure skips pending steps and keeps revisions for manual recovery without auto rollback", async (t) => {
  const context = setup(t, {
    kind: "update",
    composeError: new AppError("compose_start_failed", "docker compose up failed", 500),
  });
  prepareUpdateActivation(context);
  const result = await context.transaction.activate(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "compose_start_failed");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, "rev-new");
  assert.ok(!context.events.includes("start-engine"));
  assert.ok(!context.events.includes("package-update"));
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped", "skipped"],
  );
});

test("failed start-engine records systemd_start_failed, releases the lock, skips verify, and allows a new operation", async (t) => {
  const context = setup(t, {
    kind: "update",
    startError: new AppError(
      "systemd_start_failed",
      "systemctl --user start pi-kit-engine.service failed: Failed to connect to user bus (XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS missing)",
      500,
    ),
  });
  prepareUpdateActivation(context);
  const result = await context.transaction.activate(OPERATION_ID);
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "failed");
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "systemd_start_failed");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, "rev-old");
  assert.equal(operation.currentRevision, "rev-new");
  assert.match(operation.errorMessage, /Failed to connect to user bus/);
  assert.ok(context.events.includes("start-engine"));
  assert.ok(!context.events.includes("engine-health"));
  assert.ok(!context.events.includes("web-running"));
  const steps = context.store.listSteps(OPERATION_ID);
  assert.deepEqual(
    steps.map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped"],
  );
  assert.equal(steps[6].exitCode, 1);
  assert.ok(context.logs.some((record) => (
    record.event === "update_failed" && record.step === "start-engine" && record.code === "systemd_start_failed"
  )));

  const nextOperationId = "22222222-2222-4222-8222-222222222222";
  context.store.insertScheduled({
    operationId: nextOperationId,
    kind: "update",
    tunnel: false,
    packageRoot: "/pkg",
    chatId: null,
    sessionId: null,
    createdAt: new Date(context.nowMs + 1_000).toISOString(),
  });
  assert.equal(context.store.findById(nextOperationId).activeKey, "update");
});

test("activation cancellation records update_cancelled, skips pending steps, and exits 143", async (t) => {
  let composeStarted;
  const started = new Promise((resolvePromise) => { composeStarted = resolvePromise; });
  const context = setup(t, {
    kind: "update",
    composeUp: (_tunnel, signal) => {
      composeStarted();
      return new Promise((_resolvePromise, rejectPromise) => {
        signal.addEventListener("abort", () => rejectPromise(new Error("Command aborted")), { once: true });
      });
    },
  });
  prepareUpdateActivation(context);
  const controller = new AbortController();
  const pending = context.transaction.activate(OPERATION_ID, controller.signal);
  await started;
  controller.abort();
  const result = await pending;
  assert.equal(result.exitCode, 143);
  assert.equal(result.status, "cancelled");
  const operation = context.store.findById(OPERATION_ID);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  assert.deepEqual(
    context.store.listSteps(OPERATION_ID).map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "cancelled", "skipped", "skipped"],
  );
});
