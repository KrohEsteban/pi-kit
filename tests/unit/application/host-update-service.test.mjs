import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostUpdateService } from "../../../dist/application/host-update-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";
import { UpdateRepository } from "../../../dist/infrastructure/update-repository.js";

const BASE_MS = Date.parse("2026-12-14T12:00:00.000Z");

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-host-update-"));
  const databaseFile = join(directory, "state.sqlite");
  let nowMs = options.nowMs ?? BASE_MS;
  let updates = null;
  let chats = null;
  const openUpdates = () => {
    updates ??= new UpdateRepository(databaseFile);
    return updates;
  };
  const openChats = () => {
    chats ??= new ChatRepository(databaseFile);
    return chats;
  };
  const state = {
    active: options.active ?? true,
    dispatchAvailable: options.dispatchAvailable ?? true,
    dispatchProbeCalls: 0,
    detachCalls: [],
    detachError: options.detachError ?? null,
    live: options.live ?? true,
  };
  const broadcasts = [];
  const logs = [];
  const service = new HostUpdateService({
    packageRoot: "/pkg",
    openUpdates,
    openChats,
    dispatcher: {
      async engineActive() {
        if (options.engineActiveError !== undefined) throw options.engineActiveError;
        return state.active;
      },
      async updateDispatchAvailable() {
        state.dispatchProbeCalls += 1;
        if (options.dispatchProbeError !== undefined) throw options.dispatchProbeError;
        return state.dispatchAvailable;
      },
      async detachUpdateTransaction(operationId) {
        state.detachCalls.push(operationId);
        if (state.detachError !== null) throw state.detachError;
      },
    },
    liveness: {
      currentBootId: () => "boot-a",
      selfStarttime: () => "100",
      isAlive: () => state.live,
      readParentPid: () => null,
    },
    broadcast: options.broadcast ?? ((event) => broadcasts.push(event)),
    now: () => new Date(nowMs),
    ...(options.useDefaultLogger ? {} : { log: (record) => logs.push(record) }),
    scheduledGraceMs: 30_000,
    deliveryBatchLimit: 20,
    ...(options.notifications === undefined ? {} : { notifications: options.notifications }),
  });
  t.after(() => {
    updates?.close();
    chats?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    databaseFile,
    service,
    state,
    broadcasts,
    logs,
    openUpdates,
    openChats,
    setNow: (value) => { nowMs = value; },
    advanceNow: (ms) => { nowMs += ms; },
  };
}

function seedChat(context, chatId = "chat-1") {
  context.openChats().create({
    id: chatId,
    title: `Chat ${chatId}`,
    createdAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS).toISOString(),
    busy: false,
  });
}

function seedTerminalOperation(context, {
  operationId = "11111111-1111-4111-8111-111111111111",
  chatId = "chat-1",
  status = "succeeded",
  errorCode = null,
  errorMessage = null,
  createdAt = new Date(BASE_MS).toISOString(),
  finishedAt = new Date(BASE_MS + 1_000).toISOString(),
} = {}) {
  const store = context.openUpdates();
  store.insertScheduled({
    operationId,
    tunnel: false,
    packageRoot: "/pkg",
    chatId,
    sessionId: chatId,
    createdAt,
  });
  store.markRunning(operationId, { pid: 10, starttime: "1", bootId: "boot-a" }, createdAt);
  store.startStep(operationId, "refresh-links", createdAt);
  store.finishStep(operationId, "refresh-links", {
    status: "succeeded",
    finishedAt,
    exitCode: 0,
    summary: "Refreshed runtime config",
  });
  store.skipPendingSteps(operationId, finishedAt, "Skipped after cancellation");
  store.finishOperation(operationId, { status, errorCode, errorMessage, finishedAt });
}

test("schedule records a scheduled operation with four pending steps and dispatches the operation id", async (t) => {
  const context = fixture(t);
  const result = await context.service.schedule({
    tunnel: true,
    chatId: "chat-1",
    sessionId: "chat-1",
  });
  assert.equal(result.scheduled, true);
  assert.equal(result.tunnel, true);
  assert.match(result.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(context.state.detachCalls, [result.operationId]);
  const operation = context.openUpdates().findById(result.operationId);
  assert.equal(operation.status, "scheduled");
  assert.equal(operation.activeKey, "update");
  assert.equal(operation.tunnel, true);
  assert.equal(operation.chatId, "chat-1");
  assert.equal(operation.sessionId, "chat-1");
  assert.deepEqual(
    context.openUpdates().listSteps(result.operationId).map((step) => step.status),
    ["pending", "pending", "pending", "pending"],
  );
});

test("schedule refuses inactive engine units up front without recording state or dispatching", async (t) => {
  const context = fixture(t, { active: false });
  await assert.rejects(
    context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "update_dispatch_unavailable");
      assert.equal(error.httpStatus, 503);
      assert.match(error.message, /pi-kit-engine\.service/);
      assert.match(error.message, /pi-kit service install/);
      assert.match(error.message, /pi-kit restart/);
      return true;
    },
  );
  assert.equal(context.state.detachCalls.length, 0);
  assert.equal(existsSync(context.databaseFile), false, "preflight refusal must not create update records");

  const failing = fixture(t, { active: false, engineActiveError: new Error("systemctl missing") });
  await assert.rejects(
    failing.service.schedule({ tunnel: false, chatId: null, sessionId: null }),
    (error) => error instanceof AppError && error.code === "update_dispatch_unavailable",
  );
  assert.equal(existsSync(failing.databaseFile), false);
});

test("schedule enforces single-flight with a typed 409 and no second dispatch", async (t) => {
  const context = fixture(t);
  const first = await context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" });
  await assert.rejects(
    context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "update_in_progress");
      assert.equal(error.httpStatus, 409);
      assert.match(error.message, new RegExp(first.operationId));
      return true;
    },
  );
  assert.equal(context.state.detachCalls.length, 1);
  assert.equal(context.openUpdates().listInFlight().length, 1);
});

test("dispatch failures finalize failed with a redacted actionable error and release active_key", async (t) => {
  const context = fixture(t);
  context.state.detachError = new Error("bus unavailable TOKEN=top-secret https://user:pass@host/x");
  await assert.rejects(
    context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "update_dispatch_unavailable");
      assert.equal(error.httpStatus, 503);
      assert.match(error.message, /systemd user session/);
      assert.match(error.message, /pi-kit service install/);
      assert.match(error.message, /external terminal/);
      assert.ok(!error.message.includes("top-secret"));
      assert.ok(!error.message.includes("user:pass"));
      assert.ok(error.message.length <= 500);
      return true;
    },
  );
  const [operation] = context.openUpdates().listInFlight();
  assert.equal(operation, undefined);
  const failed = context.openUpdates().latestOperation();
  assert.equal(failed.operation.status, "failed");
  assert.equal(failed.operation.errorCode, "update_dispatch_unavailable");
  assert.equal(failed.operation.activeKey, null);
  assert.equal(failed.operation.noticeDelivery, null);
  assert.ok(failed.steps.every((step) => step.status === "skipped"));
  assert.ok(failed.steps.every((step) => step.summary.length <= 500));
  assert.ok(context.logs.some((record) => record.event === "update_dispatch_failed"));
  assert.ok(!JSON.stringify(context.logs).includes("top-secret"));

  context.state.detachError = null;
  const second = await context.service.schedule({ tunnel: false, chatId: null, sessionId: null });
  assert.equal(second.scheduled, true);
  assert.notEqual(second.operationId, failed.operation.id);
});

test("default logger writes dispatch failure to stderr without changing the failed operation outcome", async (t) => {
  const context = fixture(t, { useDefaultLogger: true });
  context.state.detachError = new Error("systemd bus unavailable TOKEN=top-secret");
  const entries = [];
  const originalError = console.error;
  console.error = (value) => { entries.push(JSON.parse(String(value))); };
  t.after(() => { console.error = originalError; });
  await assert.rejects(
    () => context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError && error.code === "update_dispatch_unavailable",
  );
  const entry = entries.find((record) => record.event === "update_dispatch_failed");
  assert.ok(entry);
  assert.equal(entry.level, "error");
  assert.equal(entry.code, "update_dispatch_unavailable");
  assert.match(entry.operationId, /^[0-9a-f-]{36}$/);
  assert.match(entry.message, /Failed to dispatch detached update transaction/);
  assert.ok(!JSON.stringify(entry).includes("top-secret"));
  const failed = context.openUpdates().latestOperation();
  assert.equal(failed.operation.id, entry.operationId);
  assert.equal(failed.operation.status, "failed");
  assert.equal(failed.operation.errorCode, "update_dispatch_unavailable");
  assert.equal(failed.operation.activeKey, null);
});

test("default logger writes mirror failure to stderr and leaves delivery pending", async (t) => {
  const notifications = fakePublisher({ fail: true });
  const context = fixture(t, { useDefaultLogger: true, notifications });
  seedChat(context);
  seedTerminalOperation(context);
  const entries = [];
  const originalError = console.error;
  console.error = (value) => { entries.push(JSON.parse(String(value))); };
  t.after(() => { console.error = originalError; });
  await context.service.deliverOutcomes();
  const entry = entries.find((record) => record.event === "notification_publish_failed");
  assert.ok(entry);
  assert.equal(entry.level, "error");
  assert.equal(entry.operationId, "11111111-1111-4111-8111-111111111111");
  assert.match(entry.message, /notification store offline/);
  const operation = context.openUpdates().findById("11111111-1111-4111-8111-111111111111");
  assert.equal(operation.noticeDelivery, null);
  assert.equal(notifications.published.length, 0);
});

test("reconcile interrupts a running operation whose runner is dead and skips unfinished steps", async (t) => {
  const context = fixture(t, { live: false });
  const operationId = "11111111-1111-4111-8111-111111111111";
  const createdAt = new Date(BASE_MS).toISOString();
  const store = context.openUpdates();
  store.insertScheduled({
    operationId,
    tunnel: false,
    packageRoot: "/pkg",
    chatId: null,
    sessionId: null,
    createdAt,
  });
  store.markRunning(operationId, { pid: 999, starttime: "1", bootId: "boot-a" }, createdAt);
  store.startStep(operationId, "refresh-links", createdAt);
  await context.service.reconcileInFlight();
  const operation = store.findById(operationId);
  assert.equal(operation.status, "interrupted");
  assert.equal(operation.errorCode, "update_interrupted");
  assert.equal(operation.errorMessage, "Interrupted: update runner is no longer running");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.finishedAt, new Date(BASE_MS).toISOString());
  assert.deepEqual(
    store.listSteps(operationId).map((step) => step.status),
    ["skipped", "skipped", "skipped", "skipped"],
  );
  assert.ok(context.logs.some((record) => record.event === "update_interrupted"));
});

test("reconcile keeps live runners and young scheduled operations, but interrupts stale scheduled ones", async (t) => {
  const live = fixture(t, { live: true });
  const liveId = "11111111-1111-4111-8111-111111111111";
  const createdAt = new Date(BASE_MS).toISOString();
  live.openUpdates().insertScheduled({
    operationId: liveId,
    tunnel: false,
    packageRoot: "/pkg",
    chatId: null,
    sessionId: null,
    createdAt,
  });
  live.openUpdates().markRunning(liveId, { pid: 10, starttime: "1", bootId: "boot-a" }, createdAt);
  await live.service.reconcileInFlight();
  assert.equal(live.openUpdates().findById(liveId).status, "running");
  assert.equal(live.openUpdates().findById(liveId).activeKey, "update");

  const young = fixture(t);
  young.openUpdates().insertScheduled({
    operationId: "22222222-2222-4222-8222-222222222222",
    tunnel: false,
    packageRoot: "/pkg",
    chatId: null,
    sessionId: null,
    createdAt: new Date(BASE_MS - 1_000).toISOString(),
  });
  await young.service.reconcileInFlight();
  assert.equal(young.openUpdates().findById("22222222-2222-4222-8222-222222222222").status, "scheduled");

  const stale = fixture(t);
  stale.openUpdates().insertScheduled({
    operationId: "33333333-3333-4333-8333-333333333333",
    tunnel: false,
    packageRoot: "/pkg",
    chatId: null,
    sessionId: null,
    createdAt: new Date(BASE_MS - 30_001).toISOString(),
  });
  await stale.service.reconcileInFlight();
  const interrupted = stale.openUpdates().findById("33333333-3333-4333-8333-333333333333");
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.errorCode, "update_interrupted");
  assert.equal(interrupted.errorMessage, "Interrupted: scheduled update did not start");
  assert.equal(interrupted.activeKey, null);
});

test("deliverOutcomes inserts one durable chat notice, emits one SSE notice, and marks delivery", async (t) => {
  const context = fixture(t);
  seedChat(context);
  seedTerminalOperation(context);
  await context.service.deliverOutcomes();
  const operation = context.openUpdates().latestOperation();
  assert.equal(operation.operation.noticeDelivery, "delivered");
  const notices = context.openChats().listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.equal(notice.operationId, operation.operation.id);
  assert.equal(notice.title, "Host update succeeded");
  assert.equal(notice.level, "info");
  assert.match(notice.body, /refresh-links: succeeded - Refreshed runtime config/);
  assert.deepEqual(context.broadcasts, [{
    type: "notice",
    chatId: "chat-1",
    message: `${notice.title}\n${notice.body}`,
    level: "info",
    noticeId: notice.id,
  }]);

  await context.service.deliverOutcomes();
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 1);
  assert.equal(context.broadcasts.length, 1);
});

test("deliverOutcomes is idempotent after a crash between notice insert and delivery mark", async (t) => {
  const context = fixture(t);
  seedChat(context);
  seedTerminalOperation(context);
  const operation = context.openUpdates().findById("11111111-1111-4111-8111-111111111111");
  const existing = context.openChats().insertNoticeIfAbsent({
    id: "preexisting-notice",
    chatId: "chat-1",
    createdAt: new Date(BASE_MS).toISOString(),
    level: "info",
    title: "Host update succeeded",
    body: "existing",
    operationId: operation.id,
  });
  assert.equal(existing, true);
  await context.service.deliverOutcomes();
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 1);
  assert.equal(context.openUpdates().findById(operation.id).noticeDelivery, "delivered");
  assert.equal(context.broadcasts.length, 0);
});

test("deliverOutcomes records chat_missing for deleted chats without inserting notices", async (t) => {
  const context = fixture(t);
  seedTerminalOperation(context, { chatId: "deleted-chat" });
  await context.service.deliverOutcomes();
  const operation = context.openUpdates().findById("11111111-1111-4111-8111-111111111111");
  assert.equal(operation.noticeDelivery, "chat_missing");
  assert.equal(context.broadcasts.length, 0);
  const chats = context.openChats();
  assert.equal(chats.find("deleted-chat"), null);
});

test("cancelled operations deliver a warning notice that never claims success", async (t) => {
  const context = fixture(t);
  seedChat(context);
  seedTerminalOperation(context, {
    status: "cancelled",
    errorCode: "update_cancelled",
    errorMessage: "Cancelled by SIGTERM/SIGINT",
  });
  await context.service.deliverOutcomes();
  const [notice] = context.openChats().listNotices("chat-1", 10);
  assert.equal(notice.title, "Host update cancelled");
  assert.equal(notice.level, "warning");
  assert.ok(!/succeeded/i.test(notice.title));
  assert.match(notice.body, /update_cancelled/);
  assert.equal(context.broadcasts[0].level, "warning");
  assert.match(context.broadcasts[0].message, /Host update cancelled/);
});

function fakePublisher({ fail = false } = {}) {
  const published = [];
  const records = new Map();
  const publisher = {
    published,
    fail,
    publishAttempts: 0,
    publish(input) {
      publisher.publishAttempts += 1;
      if (publisher.fail) throw new Error("notification store offline");
      if (input.dedupeKey !== undefined) {
        const existing = records.get(input.dedupeKey);
        if (existing !== undefined) return existing;
      }
      published.push(input);
      const record = {
        ...input,
        id: `note-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
      if (input.dedupeKey !== undefined) records.set(input.dedupeKey, record);
      return record;
    },
  };
  return publisher;
}

test("deliverOutcomes mirrors every terminal status once with dedupe keys while keeping one chat notice", async (t) => {
  const statuses = [
    ["succeeded", "info", "Host update succeeded"],
    ["failed", "error", "Host update failed"],
    ["interrupted", "warning", "Host update interrupted"],
    ["cancelled", "warning", "Host update cancelled"],
  ];
  for (const [status, level, title] of statuses) {
    const notifications = fakePublisher();
    const context = fixture(t, { notifications });
    seedChat(context);
    seedTerminalOperation(context, {
      status,
      errorCode: status === "succeeded" ? null : `update_${status}`,
      errorMessage: status === "succeeded" ? null : `${status} detail`,
    });
    await context.service.deliverOutcomes();
    assert.equal(notifications.published.length, 1, status);
    const notification = notifications.published[0];
    assert.equal(notification.level, level, status);
    assert.equal(notification.source, "update", status);
    assert.equal(notification.title, title, status);
    assert.equal(notification.ref, "/?chat=chat-1", status);
    assert.equal(notification.dedupeKey, "update:11111111-1111-4111-8111-111111111111:outcome");
    assert.match(notification.body, new RegExp(`Status: ${status}`));
    assert.equal(context.openChats().listNotices("chat-1", 10).length, 1, status);

    await context.service.deliverOutcomes();
    assert.equal(notifications.published.length, 1, `${status} replay must not republish`);
    assert.equal(context.openChats().listNotices("chat-1", 10).length, 1, status);
  }
});

test("deliverOutcomes mirrors deleted-chat and null-chat operations with /operations ref and no chat notices", async (t) => {
  const deletedPublisher = fakePublisher();
  const deleted = fixture(t, { notifications: deletedPublisher });
  seedTerminalOperation(deleted, { chatId: "deleted-chat" });
  await deleted.service.deliverOutcomes();
  assert.equal(deletedPublisher.published.length, 1);
  assert.equal(deletedPublisher.published[0].ref, "/operations");
  assert.equal(deleted.openUpdates().findById("11111111-1111-4111-8111-111111111111").noticeDelivery, "chat_missing");
  assert.equal(deleted.openChats().listNotices("deleted-chat", 10).length, 0);
  await deleted.service.deliverOutcomes();
  assert.equal(deletedPublisher.published.length, 1);

  const nullPublisher = fakePublisher();
  const nullChat = fixture(t, { notifications: nullPublisher });
  seedTerminalOperation(nullChat, { chatId: null });
  await nullChat.service.deliverOutcomes();
  assert.equal(nullPublisher.published.length, 1);
  assert.equal(nullPublisher.published[0].ref, "/operations");
  assert.match(nullPublisher.published[0].body, /Operation: 11111111-1111-4111-8111-111111111111/);
  assert.equal(nullChat.openUpdates().findById("11111111-1111-4111-8111-111111111111").noticeDelivery, "delivered");
  await nullChat.service.deliverOutcomes();
  assert.equal(nullPublisher.published.length, 1);
});

test("deliverOutcomes logs mirror failures and leaves delivery pending for retry", async (t) => {
  const notifications = fakePublisher({ fail: true });
  const context = fixture(t, { notifications });
  seedChat(context);
  seedTerminalOperation(context);
  await context.service.deliverOutcomes();
  assert.equal(notifications.published.length, 0);
  assert.equal(context.openUpdates().findById("11111111-1111-4111-8111-111111111111").noticeDelivery, null);
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 0);
  assert.ok(context.logs.some((record) => (
    record.event === "notification_publish_failed"
    && record.operationId === "11111111-1111-4111-8111-111111111111"
  )));

  notifications.fail = false;
  await context.service.deliverOutcomes();
  assert.equal(notifications.published.length, 1);
  assert.equal(context.openUpdates().findById("11111111-1111-4111-8111-111111111111").noticeDelivery, "delivered");
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 1);
});

test("dispatch failures mirror a failed update notification at schedule time", async (t) => {
  const notifications = fakePublisher();
  const context = fixture(t, { notifications });
  seedChat(context);
  context.state.detachError = new Error("systemd bus unavailable TOKEN=secret-value");
  await assert.rejects(
    () => context.service.schedule({ tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError && error.code === "update_dispatch_unavailable",
  );
  const operation = context.openUpdates().latestOperation().operation;
  assert.equal(operation.status, "failed");
  assert.equal(notifications.published.length, 1);
  const notification = notifications.published[0];
  assert.equal(notification.level, "error");
  assert.equal(notification.source, "update");
  assert.equal(notification.title, "Host update failed");
  assert.equal(notification.ref, "/?chat=chat-1");
  assert.equal(notification.dedupeKey, `update:${operation.id}:outcome`);
  assert.match(notification.body, /update_dispatch_unavailable/);
  assert.ok(!notification.body.includes("secret-value"));
  assert.equal(operation.noticeDelivery, null);
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 0);
  assert.equal(context.broadcasts.length, 0);

  await context.service.deliverOutcomes();
  assert.equal(notifications.published.length, 1, "later delivery must not republish the dispatch failure");
  assert.equal(context.openUpdates().findById(operation.id).noticeDelivery, "delivered");
  const notices = context.openChats().listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  assert.equal(context.broadcasts.length, 1);
  assert.equal(context.broadcasts[0].type, "notice");
  assert.equal(context.broadcasts[0].noticeId, notices[0].id);
});

test("extension no-broadcast dispatch failure stays pending for one engine SSE notice and one notification", async (t) => {
  const notifications = fakePublisher();
  const context = fixture(t, {
    notifications,
    broadcast: () => {},
  });
  seedChat(context);
  context.state.detachError = new Error("systemd bus unavailable TOKEN=secret-value");
  await assert.rejects(
    () => context.service.schedule({
      kind: "update",
      tunnel: false,
      chatId: "chat-1",
      sessionId: "chat-1",
    }),
    (error) => error instanceof AppError && error.code === "update_dispatch_unavailable",
  );
  const failed = context.openUpdates().latestOperation();
  assert.equal(failed.operation.status, "failed");
  assert.equal(failed.operation.kind, "update");
  assert.equal(failed.operation.noticeDelivery, null);
  assert.equal(failed.steps.length, 8);
  assert.ok(failed.steps.every((step) => step.status === "skipped"));
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 0);
  assert.equal(context.broadcasts.length, 0);
  assert.equal(notifications.published.length, 1);
  assert.equal(notifications.published[0].dedupeKey, `update:${failed.operation.id}:outcome`);

  const engineBroadcasts = [];
  const engine = new HostUpdateService({
    packageRoot: "/pkg",
    openUpdates: context.openUpdates,
    openChats: context.openChats,
    dispatcher: {
      async engineActive() { return true; },
      async updateDispatchAvailable() { return true; },
      async detachUpdateTransaction() {},
    },
    liveness: {
      currentBootId: () => "boot-a",
      selfStarttime: () => "100",
      isAlive: () => true,
      readParentPid: () => null,
    },
    broadcast: (event) => engineBroadcasts.push(event),
    now: () => new Date(BASE_MS + 5_000),
    log: (record) => context.logs.push(record),
    notifications,
  });
  await engine.deliverOutcomes();
  assert.equal(notifications.publishAttempts, 2, "engine delivery reuses the notification dedupe key");
  assert.equal(context.openUpdates().findById(failed.operation.id).noticeDelivery, "delivered");
  const notices = context.openChats().listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].operationId, failed.operation.id);
  assert.equal(notices[0].title, "Host update failed");
  assert.equal(notices[0].level, "error");
  assert.deepEqual(engineBroadcasts, [{
    type: "notice",
    chatId: "chat-1",
    message: `${notices[0].title}\n${notices[0].body}`,
    level: "error",
    noticeId: notices[0].id,
  }]);
  assert.equal(notifications.published.length, 1, "engine delivery must reuse the durable notification");

  await engine.deliverOutcomes();
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 1);
  assert.equal(engineBroadcasts.length, 1, "SSE notice must be emitted once");
  assert.equal(notifications.published.length, 1);
});


test("update schedules with kind update and eight pending steps while preserving the response shape", async (t) => {
  const context = fixture(t);
  const result = await context.service.schedule({
    kind: "update",
    tunnel: true,
    chatId: "chat-1",
    sessionId: "chat-1",
  });
  assert.deepEqual(result, {
    operationId: result.operationId,
    scheduled: true,
    tunnel: true,
  });
  assert.equal(context.state.dispatchProbeCalls, 1);
  assert.deepEqual(context.state.detachCalls, [result.operationId]);
  const operation = context.openUpdates().findById(result.operationId);
  assert.equal(operation.kind, "update");
  assert.equal(operation.status, "scheduled");
  assert.deepEqual(context.openUpdates().listSteps(result.operationId).map((step) => step.name), [
    "stop-engine",
    "package-update",
    "reconcile-lockfile",
    "reload-cli",
    "refresh-links",
    "compose-up",
    "start-engine",
    "verify",
  ]);
});

test("update preflight refuses inactive units or a missing dispatcher probe without recording state", async (t) => {
  const inactive = fixture(t, { active: false });
  await assert.rejects(
    inactive.service.schedule({ kind: "update", tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError
      && error.code === "update_dispatch_unavailable"
      && error.httpStatus === 503
      && /active pi-kit-engine\.service/.test(error.message)
      && /pi-kit service install/.test(error.message)
      && /pi update git:github\.com\/KrohEsteban\/pi-kit/.test(error.message)
      && /pi-kit restart \[--tunnel\]/.test(error.message)
      && !/pi-kit restart --tunnel/.test(error.message),
  );
  assert.equal(inactive.state.dispatchProbeCalls, 0);
  assert.equal(inactive.state.detachCalls.length, 0);
  assert.equal(existsSync(inactive.databaseFile), false);

  const unavailable = fixture(t, { dispatchAvailable: false });
  await assert.rejects(
    unavailable.service.schedule({ kind: "update", tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError
      && error.code === "update_dispatch_unavailable"
      && error.httpStatus === 503
      && /systemd-run/.test(error.message)
      && /external terminal/.test(error.message)
      && /pi update git:github\.com\/KrohEsteban\/pi-kit/.test(error.message)
      && /pi-kit restart \[--tunnel\]/.test(error.message)
      && !/pi-kit restart --tunnel/.test(error.message),
  );
  assert.equal(unavailable.state.dispatchProbeCalls, 1);
  assert.equal(unavailable.state.detachCalls.length, 0);
  assert.equal(existsSync(unavailable.databaseFile), false);

  const probeError = fixture(t, { dispatchProbeError: new Error("probe exploded TOKEN=secret") });
  await assert.rejects(
    probeError.service.schedule({ kind: "update", tunnel: false, chatId: null, sessionId: null }),
    (error) => error instanceof AppError
      && error.code === "update_dispatch_unavailable"
      && !error.message.includes("secret"),
  );
  assert.equal(existsSync(probeError.databaseFile), false);
});

test("restart and update share cross-kind single-flight conflict handling", async (t) => {
  const context = fixture(t);
  const first = await context.service.schedule({
    kind: "update",
    tunnel: false,
    chatId: "chat-1",
    sessionId: "chat-1",
  });
  await assert.rejects(
    context.service.schedule({ kind: "restart", tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError
      && error.code === "update_in_progress"
      && error.httpStatus === 409
      && error.message.includes(first.operationId),
  );
  assert.equal(context.state.detachCalls.length, 1);
  assert.equal(context.openUpdates().listInFlight().length, 1);
});

test("update dispatch failure finalizes failed, releases single-flight, and mirrors one kind-aware notification", async (t) => {
  const notifications = fakePublisher();
  const context = fixture(t, { notifications });
  seedChat(context);
  context.state.detachError = new Error("systemd bus unavailable TOKEN=secret-value");
  await assert.rejects(
    context.service.schedule({ kind: "update", tunnel: false, chatId: "chat-1", sessionId: "chat-1" }),
    (error) => error instanceof AppError && error.code === "update_dispatch_unavailable",
  );
  const operation = context.openUpdates().latestOperation();
  assert.equal(operation.operation.kind, "update");
  assert.equal(operation.operation.status, "failed");
  assert.equal(operation.operation.activeKey, null);
  assert.equal(operation.steps.length, 8);
  assert.ok(operation.steps.every((step) => step.status === "skipped"));
  assert.equal(notifications.published.length, 1);
  const notification = notifications.published[0];
  assert.equal(notification.title, "Host update failed");
  assert.equal(notification.level, "error");
  assert.equal(notification.ref, "/?chat=chat-1");
  assert.equal(notification.dedupeKey, `update:${operation.operation.id}:outcome`);
  assert.match(notification.body, /Kind: update/);
  assert.match(notification.body, /update_dispatch_unavailable/);
  assert.ok(!notification.body.includes("secret-value"));
});

test("deliverOutcomes includes update kind and revisions remain untouched for restart operations", async (t) => {
  const notifications = fakePublisher();
  const context = fixture(t, { notifications });
  seedChat(context);
  seedTerminalOperation(context);
  await context.service.deliverOutcomes();
  assert.equal(notifications.published.length, 1);
  assert.match(notifications.published[0].body, /Kind: restart/);
  assert.equal(context.openUpdates().latestOperation().operation.kind, "restart");
});
