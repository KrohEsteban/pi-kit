import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DreamService } from "../../dist/application/dream-service.js";
import { MemoryService } from "../../dist/application/memory-service.js";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { SystemProcessLiveness } from "../../dist/infrastructure/process-liveness.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

const NOW = () => new Date("2026-12-14T12:00:00.000Z");

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-service-int-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000, now: NOW });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, memory };
}

function service(paths, memory, store, runner) {
  return new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
  });
}

function readLock(paths) {
  if (!existsSync(paths.databaseFile)) return null;
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
    return row === undefined ? null : { ...row };
  } finally {
    database.close();
  }
}

function seedLock(paths, record) {
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    database.prepare("DELETE FROM dream_locks WHERE id = 1").run();
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.runId,
      record.ownerHost,
      record.ownerPid,
      record.ownerStarttime,
      record.ownerBootId,
      null,
      null,
      null,
      record.acquiredAt,
      record.expiresAt,
    );
  } finally {
    database.close();
  }
}

class DeferredRunner {
  calls = [];

  run(request) {
    this.calls.push(request);
    return new Promise((resolvePromise) => {
      this.resolve = resolvePromise;
    });
  }
}

test("two DreamService instances serialize through the shared lease and release after completion", async (t) => {
  const { paths, store, memory } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  const firstRunner = new DeferredRunner();
  const secondRunner = { calls: [], async run() { this.calls.push(true); throw new Error("must not run"); } };
  const first = service(paths, memory, store, firstRunner);
  const second = service(paths, memory, store, secondRunner);
  t.after(() => {
    first.close();
    second.close();
  });

  const running = first.run();
  assert.equal(firstRunner.calls.length, 1);
  const request = firstRunner.calls[0];
  const held = readLock(paths);
  assert.equal(held.run_id, request.runId);
  assert.equal(held.owner_host, hostname());
  assert.equal(held.owner_pid, process.pid);

  await assert.rejects(
    () => second.run(),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(secondRunner.calls.length, 0);

  await request.postRun({ output: "ok", meta: request.meta, request });
  request.meta.status = "completed";
  request.meta.finishedAt = NOW().toISOString();
  firstRunner.resolve({
    status: "completed",
    output: "ok",
    stderr: "",
    exitCode: 0,
    error: null,
    failureReason: null,
    startedAt: NOW().toISOString(),
    finishedAt: NOW().toISOString(),
    supervision: [],
  });
  const result = await running;
  assert.deepEqual(result, { ran: true, processed: 1, cursor: 1, output: "ok" });
  assert.equal(readLock(paths), null, "lease is released after completion");
});

test("recoverLock refuses a proven-live owner and clears a stale owner", (t) => {
  const { paths, store, memory } = fixture(t);
  const liveness = new SystemProcessLiveness();
  const dream = service(paths, memory, store, { calls: [], async run() { throw new Error("must not run"); } });
  t.after(() => dream.close());

  const now = NOW().getTime();
  seedLock(paths, {
    runId: "live-run",
    ownerHost: hostname(),
    ownerPid: process.pid,
    ownerStarttime: liveness.selfStarttime(),
    ownerBootId: liveness.currentBootId(),
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  });
  assert.throws(
    () => dream.recoverLock(),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(readLock(paths).run_id, "live-run");

  seedLock(paths, {
    runId: "stale-run",
    ownerHost: hostname(),
    ownerPid: 999_999,
    ownerStarttime: "gone-start",
    ownerBootId: liveness.currentBootId(),
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  });
  const recovered = dream.recoverLock();
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.owner.runId, "stale-run");
  assert.equal(readLock(paths), null);
});
