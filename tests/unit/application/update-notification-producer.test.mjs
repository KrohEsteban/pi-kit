import assert from "node:assert/strict";
import test from "node:test";
import {
  ExternalUpdateNotificationProducer,
  UpdateOperationNotificationProducer,
  updateNotificationRef,
} from "../../../dist/application/update-notification-producer.js";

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

const OPERATION_ID = "11111111-1111-4111-8111-111111111111";
const BASE_TIME = "2026-12-14T12:00:00.000Z";

function operation(overrides = {}) {
  return {
    id: OPERATION_ID,
    kind: "restart",
    status: "succeeded",
    tunnel: false,
    previousRevision: null,
    currentRevision: null,
    packageRoot: "/pkg",
    chatId: "chat-1",
    sessionId: "chat-1",
    currentStep: null,
    runnerPid: 10,
    runnerStarttime: "1",
    runnerBootId: "boot-a",
    errorCode: null,
    errorMessage: null,
    noticeDelivery: null,
    activeKey: null,
    createdAt: BASE_TIME,
    startedAt: BASE_TIME,
    finishedAt: "2026-12-14T12:00:02.000Z",
    ...overrides,
  };
}

function steps(overrides = {}) {
  return [
    {
      operationId: OPERATION_ID,
      name: "refresh-links",
      position: 0,
      status: "succeeded",
      startedAt: BASE_TIME,
      finishedAt: "2026-12-14T12:00:01.000Z",
      exitCode: 0,
      summary: "Refreshed runtime config",
      ...overrides,
    },
  ];
}

test("maps terminal host update statuses to bounded notifications with dedupe keys and chat refs", () => {
  const producer = new UpdateOperationNotificationProducer();
  assert.equal(producer.source, "update");
  const cases = [
    ["succeeded", "info", "Host update succeeded"],
    ["failed", "error", "Host update failed"],
    ["interrupted", "warning", "Host update interrupted"],
    ["cancelled", "warning", "Host update cancelled"],
  ];
  for (const [status, level, title] of cases) {
    const publisher = fakePublisher();
    const record = producer.publish({
      operation: operation({
        status,
        errorCode: status === "succeeded" ? null : "update_failed",
        errorMessage: status === "succeeded" ? null : "something failed",
      }),
      steps: steps(),
      chatExists: true,
    }, publisher);
    assert.equal(record.level, level);
    assert.equal(record.source, "update");
    assert.equal(record.title, title);
    assert.equal(record.ref, "/?chat=chat-1");
    assert.equal(publisher.published[0].dedupeKey, `update:${OPERATION_ID}:outcome`);
    assert.ok(record.title.length <= 200);
    assert.ok(record.body.length <= 4000);
    assert.match(record.body, new RegExp(`Status: ${status}`));
    assert.match(record.body, new RegExp(`Operation: ${OPERATION_ID}`));
    assert.match(record.body, /Kind: restart/);
    assert.match(record.body, /refresh-links: succeeded - Refreshed runtime config/);
    if (status !== "succeeded") assert.match(record.body, /update_failed/);
  }
});

test("maps deleted, unavailable, and null chats to the /operations ref", () => {
  assert.equal(updateNotificationRef("chat/1", true), "/?chat=chat%2F1");
  assert.equal(updateNotificationRef("chat-1", false), "/operations");
  assert.equal(updateNotificationRef(null, false), "/operations");
  assert.equal(updateNotificationRef(null, true), "/operations");

  const producer = new UpdateOperationNotificationProducer();
  for (const chatId of ["deleted-chat", null]) {
    const publisher = fakePublisher();
    const record = producer.publish({
      operation: operation({ chatId }),
      steps: steps(),
      chatExists: false,
    }, publisher);
    assert.equal(record.ref, "/operations");
    assert.equal(publisher.published[0].dedupeKey, `update:${OPERATION_ID}:outcome`);
  }
});

test("sanitizes and bounds update operation diagnostics", () => {
  const producer = new UpdateOperationNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    operation: operation({
      status: "failed",
      errorCode: "compose_start_failed",
      errorMessage: `TOKEN=super-secret ${"x".repeat(5_000)}`,
    }),
    steps: steps({ status: "failed", summary: "Bearer abcdef12345" }),
    chatExists: true,
  }, publisher);
  assert.ok(record.body.length <= 4000);
  assert.ok(!record.body.includes("super-secret"));
  assert.match(record.body, /TOKEN=\[redacted\]/);
  assert.match(record.body, /Bearer \[redacted\]/);
  assert.match(record.body, /compose_start_failed/);
});

test("external restart notifications summarize restart versus inactive skip with /operations refs", () => {
  const producer = new ExternalUpdateNotificationProducer();
  assert.equal(producer.source, "update");
  for (const engineRestarted of [true, false]) {
    const publisher = fakePublisher();
    const record = producer.publish({
      invocationId: "invocation-1",
      status: "succeeded",
      engineRestarted,
      tunnel: true,
      error: null,
    }, publisher);
    assert.equal(record.level, engineRestarted ? "info" : "warning");
    assert.equal(record.title, "Host update succeeded");
    assert.equal(record.ref, "/operations");
    assert.equal(publisher.published[0].dedupeKey, "update:external:invocation-1:outcome");
    assert.match(record.body, /Status: succeeded/);
    assert.match(record.body, /Invocation: invocation-1/);
    assert.match(record.body, /Compose: started with tunnel/);
    if (engineRestarted) {
      assert.match(record.body, /Engine: restarted/);
    } else {
      assert.match(record.body, /Engine: inactive, restart skipped/);
      assert.match(record.body, /pi-kit service install/);
      assert.match(record.body, /systemctl --user start pi-kit-engine\.service/);
      assert.match(record.body, /pi-kit start/);
    }
  }
});

test("external restart failures publish a sanitized error notification", () => {
  const producer = new ExternalUpdateNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    invocationId: "invocation-2",
    status: "failed",
    engineRestarted: false,
    tunnel: false,
    error: `systemctl failed TOKEN=critical-secret ${"y".repeat(2_000)}`,
  }, publisher);
  assert.equal(record.level, "error");
  assert.equal(record.title, "Host update failed");
  assert.equal(record.ref, "/operations");
  assert.equal(publisher.published[0].dedupeKey, "update:external:invocation-2:outcome");
  assert.match(record.body, /Status: failed/);
  assert.match(record.body, /Error: systemctl failed/);
  assert.ok(!record.body.includes("critical-secret"));
  assert.ok(record.body.length <= 4000);
});


test("includes the update operation kind in bounded diagnostics without changing titles or dedupe keys", () => {
  const producer = new UpdateOperationNotificationProducer();
  const publisher = fakePublisher();
  const record = producer.publish({
    operation: operation({
      kind: "update",
      status: "failed",
      previousRevision: "old-sha",
      currentRevision: "new-sha",
      errorCode: "package_update_failed",
      errorMessage: "pi update failed",
    }),
    steps: steps({ name: "package-update", status: "failed", summary: "pi update failed" }),
    chatExists: true,
  }, publisher);
  assert.equal(record.title, "Host update failed");
  assert.equal(record.level, "error");
  assert.equal(record.ref, "/?chat=chat-1");
  assert.equal(publisher.published[0].dedupeKey, `update:${OPERATION_ID}:outcome`);
  assert.match(record.body, /Kind: update/);
  assert.match(record.body, /package-update: failed/);
});
