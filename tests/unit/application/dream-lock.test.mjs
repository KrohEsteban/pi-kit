import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DreamLockManager, classifyDreamLockWithLiveness } from "../../../dist/application/dream-lock.js";
import {
  DREAM_LOCK_POST_RUN_GRACE_MS,
  classifyDreamLock,
  dreamLockExpiresAt,
  validateDreamLockRecord,
} from "../../../dist/domain/dream-lock.js";
import { DreamLockRepository } from "../../../dist/infrastructure/dream-lock-repository.js";
import { SystemProcessLiveness } from "../../../dist/infrastructure/process-liveness.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const TIMEOUT_MS = 15 * 60_000;

function clock(startMs = NOW_MS) {
  let current = startMs;
  return {
    now: () => new Date(current),
    set(ms) { current = ms; },
    advance(ms) { current += ms; },
  };
}

class FakeLiveness {
  bootId = "boot-a";
  self = "self-start";
  processes = new Map();
  unreadable = new Set();

  currentBootId() {
    return this.bootId;
  }

  selfStarttime() {
    return this.self;
  }

  readStarttime(pid) {
    return this.processes.get(pid)?.starttime ?? null;
  }

  processStatus(pid, starttime, bootId) {
    if (bootId !== null && bootId !== this.bootId) return "dead";
    if (this.unreadable.has(pid)) return "unknown";
    const process = this.processes.get(pid);
    if (process === undefined) return "dead";
    if (starttime !== null && process.starttime !== starttime) return "dead";
    return process.alive ? "alive" : "dead";
  }

  isAlive(pid, starttime, bootId) {
    return this.processStatus(pid, starttime, bootId) === "alive";
  }
}

function tempDatabase(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-dream-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "tasks", "pi-kit.sqlite");
}

function seedLock(path, record) {
  const database = openSqliteDatabase(path);
  try {
    database.prepare("DELETE FROM dream_locks WHERE id = 1").run();
    if (record === null) return;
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
      record.childPid,
      record.childStarttime,
      record.childBootId,
      record.acquiredAt,
      record.expiresAt,
    );
  } finally {
    database.close();
  }
}

function readLock(path) {
  const database = openSqliteDatabase(path);
  try {
    const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
    return row === undefined ? null : { ...row };
  } finally {
    database.close();
  }
}

function baseRecord(overrides = {}) {
  return {
    runId: "owner-run",
    ownerHost: "host-a",
    ownerPid: 100,
    ownerStarttime: "owner-start",
    ownerBootId: "boot-a",
    childPid: null,
    childStarttime: null,
    childBootId: null,
    acquiredAt: "2026-12-14T12:00:00.000Z",
    expiresAt: new Date(NOW_MS + TIMEOUT_MS + DREAM_LOCK_POST_RUN_GRACE_MS).toISOString(),
    ...overrides,
  };
}

function probe(liveness, clockState, overrides = {}) {
  return {
    localHost: "host-a",
    currentBootId: liveness.currentBootId(),
    procAvailable: liveness.currentBootId() !== null && liveness.selfStarttime() !== null,
    nowMs: clockState.now().getTime(),
    isAlive: (pid, starttime, bootId) => {
      const status = liveness.processStatus(pid, starttime, bootId);
      return status === "alive" ? true : status === "dead" ? false : null;
    },
    ...overrides,
  };
}

test("validates lock records and computes expiry with the 60 second post-run grace", () => {
  const record = baseRecord();
  assert.deepEqual(validateDreamLockRecord(record), record);
  assert.equal(
    dreamLockExpiresAt(NOW_MS, TIMEOUT_MS),
    new Date(NOW_MS + TIMEOUT_MS + 60_000).toISOString(),
  );
  assert.throws(() => dreamLockExpiresAt(NOW_MS, 0), /positive/);
  assert.throws(() => dreamLockExpiresAt(NOW_MS, 1_000, -1), /non-negative/);

  for (const invalid of [
    null,
    { ...record, runId: "" },
    { ...record, ownerHost: "" },
    { ...record, ownerPid: 0 },
    { ...record, ownerPid: 1.5 },
    { ...record, ownerStarttime: 3 },
    { ...record, childPid: 0 },
    { ...record, childPid: "12" },
    { ...record, acquiredAt: "" },
    { ...record, expiresAt: 42 },
  ]) {
    assert.equal(validateDreamLockRecord(invalid), null, JSON.stringify(invalid));
  }
});

test("classifies active, stale, and unverifiable leases with fail-closed identity checks", () => {
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(100, { starttime: "owner-start", alive: true });
  liveness.processes.set(200, { starttime: "child-start", alive: true });
  const classify = (record, overrides) => classifyDreamLock(record, probe(liveness, state, overrides));

  assert.deepEqual(classify(baseRecord()).status, "active");
  assert.equal(classify(baseRecord(), { localHost: "host-b" }).status, "unverifiable");
  assert.equal(classify(baseRecord({ ownerBootId: null })).status, "unverifiable");
  assert.equal(classify(baseRecord({ ownerStarttime: null })).status, "unverifiable");
  assert.equal(classify(baseRecord(), { currentBootId: null }).status, "unverifiable");
  assert.equal(classify(baseRecord(), { procAvailable: false }).status, "unverifiable");
  assert.equal(classify(baseRecord({ ownerBootId: "boot-old" })).status, "stale");

  liveness.processes.set(100, { starttime: "owner-start", alive: true });
  assert.equal(
    classify(baseRecord({ expiresAt: "2000-01-01T00:00:00.000Z" })).status,
    "active",
    "a live owner is never stolen by age",
  );

  assert.equal(
    classify(baseRecord({ ownerPid: 100 }), {
      isAlive: () => null,
    }).status,
    "unverifiable",
    "unavailable liveness fails closed",
  );

  liveness.unreadable.add(100);
  assert.equal(classify(baseRecord()).status, "unverifiable", "unreadable owner stat fails closed");
  liveness.unreadable.delete(100);

  liveness.processes.set(100, { starttime: "owner-start", alive: false });
  assert.equal(classify(baseRecord()).status, "stale", "dead owner with no child is stale");
  assert.equal(classify(baseRecord({ ownerPid: 999 })).status, "stale", "missing owner is dead");
  assert.equal(
    classify(baseRecord({ ownerStarttime: "different-start" })).status,
    "stale",
    "owner starttime mismatch or recycled pid is treated as dead",
  );

  const orphan = baseRecord({
    ownerPid: 999,
    childPid: 200,
    childStarttime: "child-start",
    childBootId: "boot-a",
  });
  assert.equal(classify(orphan).status, "active", "live orphan child inside expiry is active");
  state.set(NOW_MS + TIMEOUT_MS + DREAM_LOCK_POST_RUN_GRACE_MS);
  assert.equal(classify(orphan).status, "stale", "live orphan child after expiry is stale");
  state.set(NOW_MS);

  assert.equal(
    classify({ ...orphan, childStarttime: null }).status,
    "unverifiable",
    "missing child start identity fails closed",
  );
  assert.equal(
    classify({ ...orphan, childBootId: null }).status,
    "unverifiable",
    "missing child boot identity fails closed",
  );
  assert.equal(
    classify({ ...orphan, childBootId: "boot-old" }).status,
    "stale",
  );
  liveness.processes.set(200, { starttime: "child-start", alive: false });
  assert.equal(classify(orphan).status, "stale", "dead orphan child is stale");
});

test("shared classifier treats a missing processStatus probe as unverifiable", () => {
  const state = clock();
  const baseLiveness = {
    currentBootId: () => "boot-a",
    selfStarttime: () => "self-start",
    isAlive: () => false,
    readParentPid: () => null,
    readStarttime: () => null,
  };
  const record = baseRecord({ ownerHost: "host-a" });
  const options = { now: state.now, hostname: "host-a" };
  const missingProbe = classifyDreamLockWithLiveness(record, baseLiveness, options);
  assert.equal(missingProbe.status, "unverifiable");
  assert.match(missingProbe.reason, /owner liveness could not be verified/);

  const throwingProbe = classifyDreamLockWithLiveness(
    record,
    {
      ...baseLiveness,
      processStatus: () => {
        throw new Error("stat unreadable");
      },
    },
    options,
  );
  assert.equal(throwingProbe.status, "unverifiable");

  const provenDead = classifyDreamLockWithLiveness(
    record,
    { ...baseLiveness, processStatus: () => "dead" },
    options,
  );
  assert.equal(provenDead.status, "stale");
});

test("acquires one row, records child identity scoped by runId, and releases idempotently", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  liveness.processes.set(222, { starttime: "child-start", alive: true });
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  const manager = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });

  const lease = manager.acquire("run-1");
  assert.equal(lease.runId, "run-1");
  const stored = readLock(path);
  assert.equal(stored.run_id, "run-1");
  assert.equal(stored.owner_host, "host-a");
  assert.equal(stored.owner_pid, process.pid);
  assert.equal(stored.owner_starttime, "self-start");
  assert.equal(stored.owner_boot_id, "boot-a");
  assert.equal(stored.acquired_at, "2026-12-14T12:00:00.000Z");
  assert.equal(
    stored.expires_at,
    new Date(NOW_MS + TIMEOUT_MS + DREAM_LOCK_POST_RUN_GRACE_MS).toISOString(),
  );
  assert.equal(stored.child_pid, null);

  assert.equal(lease.recordChild(222), true);
  const withChild = readLock(path);
  assert.equal(withChild.child_pid, 222);
  assert.equal(withChild.child_starttime, "child-start");
  assert.equal(withChild.child_boot_id, "boot-a");
  assert.equal(repository.recordChild("other-run", { pid: 333, starttime: "x", bootId: "boot-a" }), false);
  assert.equal(readLock(path).child_pid, 222, "child update must be scoped to run_id");

  lease.release();
  lease.release();
  lease.close();
  assert.equal(readLock(path), null, "release removes only its own row and is idempotent");
  assert.equal(lease.recordChild(222), false, "released lease ignores child updates");
  assert.equal(lease.released, true);
});

test("retries transient lease release failures and retries an unreleased lease on manager close", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  let releaseFailures = 0;
  let releaseCalls = 0;
  const store = {
    read: () => repository.read(),
    tryClaim: (record, classifyExisting) => repository.tryClaim(record, classifyExisting),
    recordChild: (runId, child) => repository.recordChild(runId, child),
    release(runId) {
      releaseCalls += 1;
      if (releaseFailures > 0) {
        releaseFailures -= 1;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return repository.release(runId);
    },
    clear: (runId) => repository.clear(runId),
    clearCorrupt: () => repository.clearCorrupt(),
    close: () => repository.close(),
  };
  const manager = new DreamLockManager(store, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
    releaseAttempts: 3,
    releaseRetryDelayMs: 0,
  });

  releaseFailures = 2;
  const transient = manager.acquire("run-transient");
  transient.release();
  assert.equal(transient.released, true);
  assert.equal(releaseCalls, 3, "two transient failures are retried before success");
  assert.equal(readLock(path), null, "transient delete failure does not wedge the lock");
  transient.release();
  assert.equal(releaseCalls, 3, "successful release stays idempotent");

  releaseFailures = 3;
  releaseCalls = 0;
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const unreleased = manager.acquire("run-close-cleanup");
  unreleased.release();
  assert.equal(releaseCalls, 3, "release retries are bounded");
  assert.equal(unreleased.released, false, "an exhausted release remains retryable");
  assert.equal(readLock(path).run_id, "run-close-cleanup");
  assert.ok(logs.some((line) => line.includes("dream_lock_release_failed")));

  releaseCalls = 0;
  manager.close();
  assert.equal(unreleased.released, true, "manager close cleans up its owned unreleased lease");
  assert.equal(readLock(path), null);
  assert.equal(releaseCalls, 1, "close cleanup releases the tracked lease before closing the store");
  manager.close();
  assert.equal(releaseCalls, 1, "manager close stays idempotent");
});

test("refuses active and unverifiable owners and reclaims stale owners or dead children", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  const manager = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });

  // Another live same-host owner is refused without modifying the row.
  liveness.processes.set(100, { starttime: "owner-start", alive: true });
  seedLock(path, baseRecord());
  assert.throws(
    () => manager.acquire("new-run"),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(readLock(path).run_id, "owner-run");

  // Unreadable owner process metadata is unverifiable, never auto-stolen.
  liveness.unreadable.add(100);
  assert.throws(
    () => manager.acquire("new-run"),
    (error) => error.code === "dream_running"
      && error.httpStatus === 409
      && /unverifiable/i.test(error.message)
      && error.message.includes("--recover-lock"),
  );
  assert.equal(readLock(path).run_id, "owner-run");
  liveness.unreadable.delete(100);

  // Different host fails closed, does not steal, and offers the recovery hint.
  seedLock(path, baseRecord({ ownerHost: "host-b", ownerPid: 999 }));
  assert.throws(
    () => manager.acquire("new-run"),
    (error) => error.code === "dream_running"
      && error.httpStatus === 409
      && error.message.includes("--recover-lock"),
  );
  assert.equal(readLock(path).run_id, "owner-run");

  // Missing boot/start identity fails closed, not stolen.
  seedLock(path, baseRecord({ ownerHost: "host-a", ownerPid: 999, ownerBootId: null }));
  assert.throws(
    () => manager.acquire("new-run"),
    (error) => error.code === "dream_running" && error.message.includes("--recover-lock"),
  );
  assert.equal(readLock(path).owner_boot_id, null);

  // Boot mismatch, dead owner, recycled starttime, and zombie owner are stale and reclaimed.
  for (const [label, record] of [
    ["boot mismatch", baseRecord({ ownerPid: 999, ownerBootId: "boot-old" })],
    ["dead owner", baseRecord({ ownerPid: 999 })],
    ["recycled starttime", baseRecord({ ownerPid: 100, ownerStarttime: "old-start" })],
  ]) {
    seedLock(path, record);
    const lease = manager.acquire(`run-${label}`);
    assert.equal(lease.runId, `run-${label}`);
    assert.equal(readLock(path).run_id, `run-${label}`, label);
    lease.release();
  }

  // Live orphan child is protected until expiry, then reclaimed.
  const orphan = baseRecord({
    ownerPid: 999,
    childPid: 200,
    childStarttime: "child-start",
    childBootId: "boot-a",
  });
  liveness.processes.set(200, { starttime: "child-start", alive: true });
  seedLock(path, orphan);
  assert.throws(
    () => manager.acquire("run-orphan"),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(readLock(path).run_id, "owner-run");
  state.set(Date.parse(orphan.expiresAt));
  const reclaimed = manager.acquire("run-expired-orphan");
  assert.equal(reclaimed.runId, "run-expired-orphan");
  reclaimed.release();

  liveness.processes.set(200, { starttime: "child-start", alive: false });
  seedLock(path, orphan);
  const deadChild = manager.acquire("run-dead-child");
  assert.equal(deadChild.runId, "run-dead-child");
  deadChild.release();
});

test("recovery reports no lock, clears stale and unverifiable rows, and refuses active owners", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  liveness.processes.set(100, { starttime: "owner-start", alive: true });
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  const manager = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });

  seedLock(path, null);
  assert.deepEqual(manager.recover(), { recovered: false, owner: null });

  seedLock(path, baseRecord());
  assert.throws(
    () => manager.recover(),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(readLock(path).run_id, "owner-run", "active recovery must not delete the lease");

  seedLock(path, baseRecord({ ownerPid: 999 }));
  const stale = manager.recover();
  assert.equal(stale.recovered, true);
  assert.equal(stale.owner.runId, "owner-run");
  assert.equal(readLock(path), null);

  seedLock(path, baseRecord({ ownerHost: "other-host" }));
  const foreign = manager.recover();
  assert.equal(foreign.recovered, true);
  assert.equal(foreign.owner.ownerHost, "other-host");
  assert.equal(readLock(path), null);

  seedLock(path, baseRecord({ ownerBootId: null }));
  const missingIdentity = manager.recover();
  assert.equal(missingIdentity.recovered, true);
  assert.equal(readLock(path), null);
});

test("treats malformed persisted lock rows as unverifiable and clears them only through explicit recovery", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  const manager = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });

  for (const malformed of [
    baseRecord({ runId: "" }),
    baseRecord({ ownerHost: "" }),
  ]) {
    seedLock(path, malformed);
    assert.deepEqual(repository.read(), {
      status: "corrupt",
      reason: "persisted Dream lock row is malformed or corrupt",
    });
    assert.throws(
      () => manager.acquire("new-run"),
      (error) => error.code === "dream_running"
        && error.httpStatus === 409
        && /unverifiable/i.test(error.message)
        && error.message.includes("--recover-lock"),
    );
    assert.notEqual(readLock(path), null, "malformed lock must fail closed and never be auto-stolen");
    assert.equal(readLock(path).run_id, malformed.runId);

    const recovered = manager.recover();
    assert.deepEqual(recovered, { recovered: true, owner: null });
    assert.equal(readLock(path), null, "explicit recovery removes the malformed row by id");
    const lease = manager.acquire("new-run");
    assert.equal(lease.runId, "new-run");
    lease.release();
  }
});

function fakeProcStat(state, ppid, starttime) {
  const fields = [state, String(ppid)];
  while (fields.length < 19) fields.push("0");
  fields.push(String(starttime));
  return `100 (dream) ${fields.join(" ")}\n`;
}

test("treats an unreadable owner stat as unverifiable and missing pid as stale", (t) => {
  const path = tempDatabase(t);
  const procRoot = mkdtempSync(join(tmpdir(), "pi-kit-dream-lock-proc-"));
  t.after(() => rmSync(procRoot, { recursive: true, force: true }));
  mkdirSync(join(procRoot, "sys", "kernel", "random"), { recursive: true });
  writeFileSync(join(procRoot, "sys", "kernel", "random", "boot_id"), "boot-a\n");
  mkdirSync(join(procRoot, String(process.pid)), { recursive: true });
  writeFileSync(join(procRoot, String(process.pid), "stat"), fakeProcStat("S", 1, "123456"));
  // A directory at the stat path makes readFileSync fail with a non-ENOENT error.
  mkdirSync(join(procRoot, "100", "stat"), { recursive: true });
  writeFileSync(join(procRoot, "100", "stat", "unexpected"), "not a stat file");

  const liveness = new SystemProcessLiveness(procRoot);
  const state = clock();
  const repository = new DreamLockRepository(path);
  t.after(() => repository.close());
  const manager = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });

  seedLock(path, baseRecord());
  assert.throws(
    () => manager.acquire("new-run"),
    (error) => error.code === "dream_running"
      && error.httpStatus === 409
      && /unverifiable/i.test(error.message)
      && error.message.includes("--recover-lock"),
  );
  assert.equal(readLock(path).run_id, "owner-run", "unreadable stat must not auto-steal the lock");

  rmSync(join(procRoot, "100"), { recursive: true, force: true });
  const lease = manager.acquire("new-run-after-missing");
  assert.equal(lease.runId, "new-run-after-missing");
  assert.equal(readLock(path).run_id, "new-run-after-missing", "missing pid is stale and reclaimable");
  lease.release();
  assert.equal(readLock(path), null);
});

test("closes the repository and manager idempotently", (t) => {
  const path = tempDatabase(t);
  const liveness = new FakeLiveness();
  const repository = new DreamLockRepository(path);
  const manager = new DreamLockManager(repository, liveness, {
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });
  manager.close();
  manager.close();
  repository.close();
  repository.close();
});

test("maps database and store failures to typed dream_lock_unavailable with Retry-After 1", (t) => {
  const liveness = new FakeLiveness();
  const state = clock();
  liveness.processes.set(process.pid, { starttime: "self-start", alive: true });
  const failingStore = {
    read() { throw new Error("SQLITE_BUSY: database is locked"); },
    tryClaim() { throw new Error("unreachable"); },
    recordChild() { return false; },
    release() { return false; },
    clear() { return { status: "missing" }; },
    clearCorrupt() { return { status: "missing" }; },
    close() {},
  };
  const manager = new DreamLockManager(failingStore, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });
  for (const action of [() => manager.acquire(), () => manager.recover()]) {
    assert.throws(
      action,
      (error) => error.code === "dream_lock_unavailable"
        && error.httpStatus === 503
        && error.retryAfterSeconds === 1
        && /SQLITE_BUSY/.test(error.message),
    );
  }

  const path = tempDatabase(t);
  const repository = new DreamLockRepository(path);
  const actual = new DreamLockManager(repository, liveness, {
    now: state.now,
    hostname: "host-a",
    timeoutMs: TIMEOUT_MS,
  });
  repository.close();
  assert.throws(
    () => actual.acquire(),
    (error) => error.code === "dream_lock_unavailable" && error.httpStatus === 503,
  );
});
