import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Operations } from "../../../dist/application/operations.js";
import { AppError } from "../../../dist/domain/errors.js";
import { writeEngineRecord } from "../../../dist/infrastructure/process-liveness.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { createEngineRunning } from "../../../dist/presentation/operations-factory.js";

function fixture(origin) {
  const scheduleCalls = [];
  const hostUpdate = {
    async schedule(input) {
      scheduleCalls.push(input);
      return { operationId: "11111111-1111-4111-8111-111111111111", scheduled: true, tunnel: input.tunnel };
    },
  };
  const operations = new Operations(
    { start: async () => ({ started: true }) },
    { restartEngine: async () => ({ restarted: true }) },
    {},
    {},
    { close: () => {} },
    {},
    {},
    hostUpdate,
    () => origin,
  );
  return { operations, scheduleCalls };
}

test("engineRunning fails closed on an engine record without a processStatus probe", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-engine-running-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state"), HOME: root });
  writeEngineRecord(paths, {
    version: 1,
    pid: 12345,
    bootId: "boot-a",
    starttime: "engine-start",
    startedAt: "2026-12-14T12:00:00.000Z",
  });
  const baseLiveness = {
    currentBootId: () => "boot-a",
    selfStarttime: () => "self-start",
    isAlive: () => false,
    readParentPid: () => null,
    readStarttime: () => null,
  };
  let systemdChecked = false;
  const unverifiable = createEngineRunning(paths, baseLiveness, {
    engineActive: async () => {
      systemdChecked = true;
      return false;
    },
  });
  assert.equal(await unverifiable(), true, "missing processStatus must refuse mutating prune");
  assert.equal(systemdChecked, false);

  const throwingProbe = createEngineRunning(
    paths,
    {
      ...baseLiveness,
      processStatus: () => {
        throw new Error("stat unreadable");
      },
    },
    { engineActive: async () => false },
  );
  assert.equal(await throwingProbe(), true, "failed processStatus probe must refuse mutating prune");

  const provenDead = createEngineRunning(
    paths,
    { ...baseLiveness, processStatus: () => "dead" },
    { engineActive: async () => false },
  );
  assert.equal(await provenDead(), false);
});

test("update from an in-tree caller schedules a kind=update host transaction with tunnel flag", async () => {
  const { operations, scheduleCalls } = fixture({
    kind: "in-tree",
    chatId: "chat-1",
    sessionId: "chat-1",
  });
  const result = await operations.update(true);
  assert.deepEqual(result, {
    operationId: "11111111-1111-4111-8111-111111111111",
    scheduled: true,
    tunnel: true,
  });
  assert.deepEqual(scheduleCalls, [{
    kind: "update",
    tunnel: true,
    chatId: "chat-1",
    sessionId: "chat-1",
  }]);
  operations.close();
});

test("update from an external terminal refuses with typed guidance and no host mutation", async () => {
  const { operations, scheduleCalls } = fixture({ kind: "terminal" });
  await assert.rejects(
    operations.update(false),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "update_requires_host_pi_cli");
      assert.equal(error.httpStatus, 400);
      assert.match(error.message, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
      assert.match(error.message, /pi-kit restart \[--tunnel\]/);
      assert.doesNotMatch(error.message, /pi-kit restart --tunnel/);
      return true;
    },
  );
  assert.deepEqual(scheduleCalls, []);
  operations.close();
});

test("restart from an in-tree caller still schedules the restart kind unchanged", async () => {
  const { operations, scheduleCalls } = fixture({
    kind: "in-tree",
    chatId: "chat-2",
    sessionId: "chat-2",
  });
  await operations.restart(false);
  assert.deepEqual(scheduleCalls, [{
    kind: "restart",
    tunnel: false,
    chatId: "chat-2",
    sessionId: "chat-2",
  }]);
  operations.close();
});
