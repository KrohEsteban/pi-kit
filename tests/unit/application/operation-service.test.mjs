import assert from "node:assert/strict";
import test from "node:test";
import { OperationService } from "../../../dist/application/operation-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { MAX_OPERATION_SNAPSHOTS } from "../../../dist/domain/operation.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakePublisher() {
  const published = [];
  return {
    published,
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `id-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
}

class FakeDream {
  calls = [];
  pending = null;
  abortAware = false;
  acquireError = null;
  acquireCalls = 0;
  leases = [];
  releases = [];

  acquireLease() {
    this.acquireCalls += 1;
    if (this.acquireError !== null) throw this.acquireError;
    const fakeDream = this;
    const lease = {
      runId: `lease-${this.acquireCalls}`,
      released: false,
      recordChild() {
        return true;
      },
      release() {
        if (lease.released) return;
        lease.released = true;
        fakeDream.releases.push(lease.runId);
      },
      close() {
        lease.release();
      },
    };
    this.leases.push(lease);
    return lease;
  }

  runWithLease(lease, onProgress, options = {}) {
    this.leases.at(-1).used = lease;
    return this.run(onProgress, options);
  }

  run(onProgress, options = {}) {
    const pending = deferred();
    this.pending = pending;
    this.calls.push({ onProgress, options });
    if (this.abortAware) {
      options.signal?.addEventListener("abort", () => {
        pending.reject(new AppError("dream_failed", "Dream cancelled", 500));
      }, { once: true });
    }
    return pending.promise;
  }
}

class FakeBackup {
  destinationCalls = [];
  createCalls = [];
  validationError = null;
  pending = null;
  abortAware = false;

  destinationPath(destination) {
    this.destinationCalls.push(destination);
    if (this.validationError !== null) throw this.validationError;
    return destination ?? "/safe/default.tar.gz";
  }

  create(target, options = {}) {
    const pending = deferred();
    this.pending = pending;
    this.createCalls.push({ target, options });
    if (this.abortAware) {
      options.signal?.addEventListener("abort", () => {
        pending.reject(new Error("Command aborted"));
      }, { once: true });
    }
    return pending.promise;
  }
}

function setup() {
  const dream = new FakeDream();
  const backup = new FakeBackup();
  const publisher = fakePublisher();
  const events = [];
  let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
  const service = new OperationService(dream, backup, {
    now: () => new Date(nowMs),
    notifications: publisher,
    onEvent: (event) => events.push(event),
  });
  return {
    dream,
    backup,
    publisher,
    events,
    service,
    advance(ms = 1_000) {
      nowMs += ms;
    },
  };
}

async function waitFor(check, description) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test("starts one async Dream, streams progress, and publishes completion and no-op notifications", async () => {
  const { dream, publisher, events, service, advance } = setup();
  const start = service.startDream();
  assert.equal(start.kind, "dream");
  assert.equal(start.status, "running");
  assert.equal(start.startedAt, "2026-12-14T12:00:00.000Z");
  assert.equal(start.finishedAt, null);
  assert.equal(start.progress, null);
  assert.equal(start.result, null);
  assert.equal(start.error, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "operation");
  assert.equal(events[0].operation.id, start.id);

  assert.throws(
    () => service.startDream(),
    (error) => error instanceof AppError && error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(service.list().length, 1);
  assert.equal(service.get(start.id).id, start.id);
  assert.throws(
    () => service.get("missing-operation"),
    (error) => error instanceof AppError && error.code === "operation_not_found" && error.httpStatus === 404,
  );

  const call = dream.calls[0];
  assert.ok(call.options.signal instanceof AbortSignal);
  call.onProgress({ kind: "start", message: "Dream running in test", elapsedMs: 25 });
  assert.deepEqual(service.get(start.id).progress, {
    message: "Dream running in test",
    kind: "start",
    elapsedMs: 25,
  });
  assert.equal(events.length, 2);

  advance();
  dream.pending.resolve({ ran: true, processed: 2, cursor: 2, output: "ignored in snapshot" });
  await waitFor(() => service.get(start.id).status === "completed", "dream completion");
  const completed = service.get(start.id);
  assert.equal(completed.finishedAt, "2026-12-14T12:00:01.000Z");
  assert.deepEqual(completed.result, { ran: true, processed: 2, cursor: 2 });
  assert.equal(completed.progress, null);
  assert.equal(completed.error, null);
  assert.equal(events.at(-1).operation.status, "completed");
  assert.equal(events.at(-1).operation.result.ran, true);
  assert.equal(publisher.published.length, 1);
  const notification = publisher.published[0];
  assert.equal(notification.level, "info");
  assert.equal(notification.source, "dream");
  assert.equal(notification.title, "Dream completed");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /Processed: 2/);
  assert.match(notification.body, /Cursor: 2/);

  const noop = service.startDream();
  advance();
  dream.pending.resolve({ ran: false, processed: 0, cursor: 2, output: "" });
  await waitFor(() => service.get(noop.id).status === "completed", "no-op dream completion");
  assert.deepEqual(service.get(noop.id).result, { ran: false, processed: 0, cursor: 2 });
  assert.equal(publisher.published.length, 2);
  assert.equal(publisher.published[1].title, "Dream did not run");
  assert.equal(publisher.published[1].level, "info");
  assert.equal(publisher.published[1].ref, "/operations");
});

test("maps Dream failures to failed snapshots without publishing a duplicate notification", async () => {
  const { dream, publisher, events, service } = setup();
  const start = service.startDream();
  dream.pending.reject(new AppError("dream_failed", "fake dream error", 500));
  await waitFor(() => service.get(start.id).status === "failed", "dream failure");
  const failed = service.get(start.id);
  assert.deepEqual(failed.error, { code: "dream_failed", message: "fake dream error" });
  assert.equal(failed.result, null);
  assert.equal(failed.progress, null);
  assert.equal(events.at(-1).operation.status, "failed");
  assert.equal(publisher.published.length, 0, "DreamService owns the terminal failure notification");

  const generic = service.startDream();
  dream.pending.reject(new Error("unexpected failure"));
  await waitFor(() => service.get(generic.id).status === "failed", "generic dream failure");
  assert.deepEqual(service.get(generic.id).error, { code: "dream_failed", message: "unexpected failure" });
});

test("validates backup destinations before accepting the operation and notifies outcomes", async () => {
  const { backup, publisher, events, service, advance } = setup();
  backup.validationError = new AppError("invalid_backup_path", "outside PI_KIT_HOME", 400);
  assert.throws(
    () => service.startBackup("/state/backup.tar.gz"),
    (error) => error instanceof AppError && error.code === "invalid_backup_path" && error.httpStatus === 400,
  );
  assert.equal(service.list().length, 0);
  assert.equal(events.length, 0);
  assert.equal(backup.createCalls.length, 0);

  backup.validationError = null;
  const start = service.startBackup("/safe/backup.tar.gz");
  assert.equal(start.kind, "backup");
  assert.equal(start.status, "running");
  assert.equal(backup.createCalls.length, 1);
  assert.equal(backup.createCalls[0].target, "/safe/backup.tar.gz");
  assert.throws(
    () => service.startBackup("/safe/other.tar.gz"),
    (error) => error instanceof AppError && error.code === "backup_running" && error.httpStatus === 409,
  );

  advance();
  backup.pending.resolve({ path: "/safe/backup.tar.gz", bytes: 123 });
  await waitFor(() => service.get(start.id).status === "completed", "backup completion");
  assert.deepEqual(service.get(start.id).result, { path: "/safe/backup.tar.gz", bytes: 123 });
  assert.equal(publisher.published.length, 1);
  const completed = publisher.published[0];
  assert.equal(completed.level, "info");
  assert.equal(completed.source, "backup");
  assert.equal(completed.title, "Backup completed");
  assert.equal(completed.ref, "/operations");
  assert.match(completed.body, /\/safe\/backup\.tar\.gz/);
  assert.match(completed.body, /Bytes: 123/);
  assert.match(completed.body, /credentials and runtime secrets/);

  const failing = service.startBackup("/safe/failing.tar.gz");
  backup.pending.reject(new AppError("backup_failed", "disk full", 500));
  await waitFor(() => service.get(failing.id).status === "failed", "backup failure");
  assert.deepEqual(service.get(failing.id).error, { code: "backup_failed", message: "disk full" });
  assert.equal(publisher.published.length, 2);
  const failed = publisher.published[1];
  assert.equal(failed.level, "error");
  assert.equal(failed.source, "backup");
  assert.equal(failed.title, "Backup failed");
  assert.match(failed.body, /disk full/);
  assert.equal(events.at(-1).operation.status, "failed");
});

test("keeps an active operation snapshot when older snapshots are evicted", async () => {
  const { dream, backup, publisher, service, advance } = setup();
  const activeDream = service.startDream();
  for (let index = 0; index < MAX_OPERATION_SNAPSHOTS + 2; index += 1) {
    const completedBackup = service.startBackup(`/safe/backup-${index}.tar.gz`);
    advance();
    backup.pending.resolve({ path: `/safe/backup-${index}.tar.gz`, bytes: index });
    await waitFor(() => service.get(completedBackup.id).status === "completed", `backup ${index} completion`);
  }

  assert.equal(service.list().length, MAX_OPERATION_SNAPSHOTS);
  assert.equal(service.get(activeDream.id).status, "running");
  dream.calls[0].onProgress({ kind: "start", message: "Still running", elapsedMs: 75 });
  assert.equal(service.get(activeDream.id).progress?.message, "Still running");

  advance();
  dream.pending.resolve({ ran: true, processed: 3, cursor: 5 });
  await waitFor(
    () => service.get(activeDream.id).status === "completed",
    "dream completion after eviction pressure",
  );
  assert.deepEqual(service.get(activeDream.id).result, { ran: true, processed: 3, cursor: 5 });
  assert.ok(
    publisher.published.some((notification) => notification.source === "dream" && notification.title === "Dream completed"),
  );
});

test("dispose aborts active operations and waits for settlement", async () => {
  const { dream, backup, service } = setup();
  dream.abortAware = true;
  backup.abortAware = true;
  const dreamOperation = service.startDream();
  const backupOperation = service.startBackup("/safe/backup.tar.gz");
  assert.equal(dream.calls[0].options.signal.aborted, false);
  assert.equal(backup.createCalls[0].options.signal.aborted, false);

  await service.dispose();
  assert.equal(dream.calls[0].options.signal.aborted, true);
  assert.equal(backup.createCalls[0].options.signal.aborted, true);
  assert.equal(service.get(dreamOperation.id).status, "failed");
  assert.equal(service.get(dreamOperation.id).error.code, "dream_failed");
  assert.equal(service.get(backupOperation.id).status, "failed");
  assert.equal(service.get(backupOperation.id).error.code, "backup_failed");
  await service.dispose();
});

test("acquires a Dream lease before creating operation snapshots and releases it on every outcome", async () => {
  const { dream, events, publisher, service } = setup();
  dream.acquireError = new AppError("dream_running", "A Dream run is already active", 409);
  assert.throws(
    () => service.startDream(),
    (error) => error instanceof AppError && error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.equal(dream.acquireCalls, 1);
  assert.equal(service.list().length, 0, "lock conflict must not create an operation snapshot");
  assert.equal(events.length, 0, "lock conflict must not emit an operation event");
  assert.equal(publisher.published.length, 0, "lock conflict must not publish a notification");

  dream.acquireError = null;
  const started = service.startDream();
  assert.equal(dream.acquireCalls, 2);
  assert.equal(dream.leases.length, 1);
  assert.equal(dream.leases[0].released, false);
  const reused = service.get(started.id);
  assert.equal(reused.status, "running");
  dream.pending.resolve({ ran: true, processed: 1, cursor: 1, output: "ok" });
  await waitFor(() => service.get(started.id).status === "completed", "dream completion");
  assert.equal(dream.leases[0].released, true);
  assert.equal(dream.releases.length, 1, "exactly one lease release for the active operation");
  await service.dispose();
  assert.equal(dream.releases.length, 1, "release is idempotent");
});

test("releases the Dream lease after failure and does not create a snapshot for lock unavailability", async () => {
  const { dream, events, publisher, service } = setup();
  dream.acquireError = new AppError("dream_lock_unavailable", "busy", 503, 1);
  assert.throws(
    () => service.startDream(),
    (error) => error instanceof AppError
      && error.code === "dream_lock_unavailable"
      && error.httpStatus === 503
      && error.retryAfterSeconds === 1,
  );
  assert.equal(service.list().length, 0);
  assert.equal(events.length, 0);
  assert.equal(publisher.published.length, 0);

  dream.acquireError = null;
  const started = service.startDream();
  dream.pending.reject(new AppError("dream_failed", "boom", 500));
  await waitFor(() => service.get(started.id).status === "failed", "dream failure");
  assert.equal(dream.leases[0].released, true);
  assert.equal(dream.releases.length, 1);
});
