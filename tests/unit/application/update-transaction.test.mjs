import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import { UpdateTransaction } from "../../../dist/application/update-transaction.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";

const BASE_MS = Date.parse("2026-12-14T12:00:00.000Z");
const OPERATION_ID = "11111111-1111-4111-8111-111111111111";

function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-update-transaction-"));
  const store = new UpdateRepository(join(directory, "state.sqlite"));
  let nowMs = BASE_MS;
  const events = [];
  const logs = [];
  let sleepCalls = 0;
  let webHealthCalls = 0;
  let webServiceProbeCalls = 0;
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
      return overrides.unitActive ?? true;
    },
    restartEngine: async () => {
      events.push("restart-engine");
      if (overrides.restartError !== undefined) throw overrides.restartError;
    },
  };
  const probe = {
    engineHealthy: async () => {
      events.push("engine-health");
      if (overrides.engineHealthyError !== undefined) throw overrides.engineHealthyError;
      return overrides.engineHealthy ?? true;
    },
    webServiceRunning: async () => {
      webServiceProbeCalls += 1;
      events.push("web-running");
      return overrides.webServiceRunning ?? true;
    },
    webHealthy: async () => {
      webHealthCalls += 1;
      events.push("web-health");
      return overrides.webHealthy ?? true;
    },
  };
  const transaction = new UpdateTransaction({
    store,
    host,
    probe,
    selfIdentity: () => ({ pid: 55, starttime: "77", bootId: "boot-a" }),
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
  });
  if (overrides.seed !== false) {
    store.insertScheduled({
      operationId: OPERATION_ID,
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

test("verify skips the web health probe when the web service is not running", async (t) => {
  const context = setup(t, { webServiceRunning: false, webHealthy: false });
  const result = await context.transaction.run(OPERATION_ID);
  assert.equal(result.exitCode, 0);
  assert.equal(context.webHealthCalls, 0);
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
