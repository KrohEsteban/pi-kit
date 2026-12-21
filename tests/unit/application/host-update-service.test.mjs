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
    broadcast: (event) => broadcasts.push(event),
    now: () => new Date(nowMs),
    log: (record) => logs.push(record),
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
    summary: "Refreshed links",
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
  assert.match(notice.body, /refresh-links: succeeded - Refreshed links/);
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
  const publisher = {
    published,
    fail,
    publish(input) {
      if (publisher.fail) throw new Error("notification store offline");
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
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
  assert.equal(operation.noticeDelivery, "delivered");
  assert.equal(context.openChats().listNotices("chat-1", 10).length, 1);

  await context.service.deliverOutcomes();
  assert.equal(notifications.published.length, 1, "later delivery must not republish the dispatch failure");
});
