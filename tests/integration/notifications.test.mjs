import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { NotificationService } from "../../dist/application/notification-service.js";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/healthz`);
    return response.ok;
  }, "engine health");
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("notification routes, cross-process writes, and extension tools share one WAL store", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-notifications-"));
  const context = {
    home: join(directory, "home"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "c".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };

  for (const [path, method] of [
    ["/v1/notifications", "GET"],
    ["/v1/notifications/some-id/read", "POST"],
    ["/v1/notifications/read-all", "POST"],
  ]) {
    for (const authHeaders of [{}, { authorization: `Bearer ${"b".repeat(64)}` }]) {
      const response = await fetch(`${context.baseUrl}${path}`, { method, headers: authHeaders });
      assert.equal(response.status, 401, `${method} ${path} must require the engine token`);
    }
  }

  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  let clock = Date.parse("2026-12-14T12:00:00.000Z");
  const service = new NotificationService(
    new NotificationRepository(paths.databaseFile),
    () => {
      const now = new Date(clock);
      clock += 1000;
      return now;
    },
  );
  try {
    service.publish({ level: "info", source: "chat", title: "First", body: "First body", ref: "/?chat=chat-1" });
    service.publish({ level: "warning", source: "dream", title: "Second", body: "Second body" });
    service.publish({
      level: "error",
      source: "orchestrator",
      title: "Third",
      body: "Third body",
      ref: "https://example.com/report",
    });
    service.publish({ level: "info", source: "chat", title: "Fourth", body: "Fourth body" });
  } finally {
    service.close();
  }

  const list = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications`, { headers });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.notifications?.length === 4 ? body : null;
  }, "cross-process notifications");
  assert.deepEqual(list.notifications.map((record) => record.title), ["Fourth", "Third", "Second", "First"]);
  assert.equal(list.unreadCount, 4);
  assert.equal(list.nextCursor, null);
  assert.equal(list.notifications[0].readAt, null);
  assert.ok(list.notifications.every((record) => typeof record.id === "string" && typeof record.createdAt === "string"));

  const unreadLimitedResponse = await fetch(`${context.baseUrl}/v1/notifications?unread=1&limit=2`, { headers });
  assert.equal(unreadLimitedResponse.status, 200);
  const unreadLimited = await unreadLimitedResponse.json();
  assert.deepEqual(unreadLimited.notifications.map((record) => record.title), ["Fourth", "Third"]);
  assert.equal(unreadLimited.unreadCount, 4);
  assert.equal(typeof unreadLimited.nextCursor, "string");
  const unreadNext = await (await fetch(
    `${context.baseUrl}/v1/notifications?unread=1&limit=2&cursor=${encodeURIComponent(unreadLimited.nextCursor)}`,
    { headers },
  )).json();
  assert.deepEqual(unreadNext.notifications.map((record) => record.title), ["Second", "First"]);
  assert.equal(unreadNext.nextCursor, null);

  const warningOnly = await (await fetch(`${context.baseUrl}/v1/notifications?level=warning`, { headers })).json();
  assert.deepEqual(warningOnly.notifications.map((record) => record.title), ["Second"]);
  assert.equal(warningOnly.unreadCount, 4);
  assert.equal(warningOnly.nextCursor, null);

  const infoUnread = await (await fetch(`${context.baseUrl}/v1/notifications?level=info&unread=true`, { headers })).json();
  assert.deepEqual(infoUnread.notifications.map((record) => record.title), ["Fourth", "First"]);
  assert.equal(infoUnread.nextCursor, null);

  const infoLimitedResponse = await fetch(`${context.baseUrl}/v1/notifications?level=info&limit=1`, { headers });
  assert.equal(infoLimitedResponse.status, 200);
  const infoLimited = await infoLimitedResponse.json();
  assert.deepEqual(infoLimited.notifications.map((record) => record.title), ["Fourth"]);
  assert.equal(typeof infoLimited.nextCursor, "string");
  const infoNext = await (await fetch(
    `${context.baseUrl}/v1/notifications?level=info&limit=1&cursor=${encodeURIComponent(infoLimited.nextCursor)}`,
    { headers },
  )).json();
  assert.deepEqual(infoNext.notifications.map((record) => record.title), ["First"]);
  assert.equal(infoNext.nextCursor, null);

  const errorLimited = await (await fetch(`${context.baseUrl}/v1/notifications?level=error&limit=1`, { headers })).json();
  assert.deepEqual(errorLimited.notifications.map((record) => record.title), ["Third"]);
  assert.equal(errorLimited.nextCursor, null);

  for (const [query, code] of [
    ["limit=0", "invalid_notification_limit"],
    ["limit=201", "invalid_notification_limit"],
    ["limit=abc", "invalid_notification_limit"],
    ["level=critical", "invalid_notification_level"],
    ["unread=maybe", "invalid_notification_query"],
    ["cursor=not-a-cursor", "invalid_notification_cursor"],
    ["cursor=", "invalid_notification_cursor"],
    [`cursor=${"a".repeat(600)}`, "invalid_notification_cursor"],
  ]) {
    const response = await fetch(`${context.baseUrl}/v1/notifications?${query}`, { headers });
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.equal(body.code, code, query);
  }

  const secondId = list.notifications.find((record) => record.title === "Second").id;
  const firstRead = await fetch(`${context.baseUrl}/v1/notifications/${secondId}/read`, {
    method: "POST",
    headers,
  });
  assert.equal(firstRead.status, 200);
  const firstReadBody = await firstRead.json();
  assert.equal(firstReadBody.notification.id, secondId);
  assert.equal(typeof firstReadBody.notification.readAt, "string");
  assert.equal(firstReadBody.unreadCount, 3);
  const secondRead = await (await fetch(`${context.baseUrl}/v1/notifications/${secondId}/read`, {
    method: "POST",
    headers,
  })).json();
  assert.equal(secondRead.notification.readAt, firstReadBody.notification.readAt, "read transition is idempotent");
  assert.equal(secondRead.unreadCount, 3);

  const missing = await fetch(`${context.baseUrl}/v1/notifications/does-not-exist/read`, {
    method: "POST",
    headers,
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "notification_not_found");

  for (const malformedId of ["%E0%A4%A", "%ZZ", "%"]) {
    const response = await fetch(`${context.baseUrl}/v1/notifications/${malformedId}/read`, {
      method: "POST",
      headers,
    });
    assert.equal(response.status, 400, `malformed id ${malformedId} must be a typed validation error`);
    assert.equal((await response.json()).code, "invalid_notification_id");
  }

  const unreadAfterOne = await (await fetch(`${context.baseUrl}/v1/notifications?unread=1`, { headers })).json();
  assert.deepEqual(unreadAfterOne.notifications.map((record) => record.title), ["Fourth", "Third", "First"]);
  assert.equal(unreadAfterOne.unreadCount, 3);

  const markInfoRead = await fetch(`${context.baseUrl}/v1/notifications/read-all?level=info&unread=true`, {
    method: "POST",
    headers,
  });
  assert.equal(markInfoRead.status, 200);
  assert.deepEqual(await markInfoRead.json(), { updated: 2, unreadCount: 1 });
  const markInfoAgain = await fetch(`${context.baseUrl}/v1/notifications/read-all?level=info&unread=true`, {
    method: "POST",
    headers,
  });
  assert.equal(markInfoAgain.status, 200);
  assert.deepEqual(await markInfoAgain.json(), { updated: 0, unreadCount: 1 });
  const markAll = await fetch(`${context.baseUrl}/v1/notifications/read-all`, { method: "POST", headers });
  assert.equal(markAll.status, 200);
  assert.deepEqual(await markAll.json(), { updated: 1, unreadCount: 0 });
  const markAllAgain = await fetch(`${context.baseUrl}/v1/notifications/read-all`, { method: "POST", headers });
  assert.equal(markAllAgain.status, 200);
  assert.deepEqual(await markAllAgain.json(), { updated: 0, unreadCount: 0 });
  for (const [query, code] of [
    ["level=critical", "invalid_notification_level"],
    ["unread=maybe", "invalid_notification_query"],
  ]) {
    const response = await fetch(`${context.baseUrl}/v1/notifications/read-all?${query}`, {
      method: "POST",
      headers,
    });
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, code, query);
  }
  const allRead = await (await fetch(`${context.baseUrl}/v1/notifications`, { headers })).json();
  assert.equal(allRead.unreadCount, 0);
  assert.ok(allRead.notifications.every((record) => record.readAt !== null));

  const previousHome = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = context.home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
  });
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => { tools.set(tool.name, tool); },
    on: () => () => {},
  });

  const notified = await tools.get("notify").execute("1", {
    level: "warning",
    title: "Agent notice",
    body: "Body from tool",
    ref: "/?chat=chat-1",
    source: "spoofed",
  });
  assert.equal(notified.details.source, "orchestrator");
  assert.equal(notified.details.level, "warning");
  assert.equal(notified.details.ref, "/?chat=chat-1");
  assert.match(notified.content[0].text, /Source: orchestrator/);

  const firstCreatedAt = Date.parse(notified.details.createdAt);
  // notify uses the real wall clock while storage orders by created_at DESC, id DESC;
  // waiting past the first timestamp's millisecond makes the second row strictly newer
  // regardless of the random UUID tie-break.
  await waitFor(() => Date.now() > firstCreatedAt, "next millisecond boundary");
  const secondNotified = await tools.get("notify").execute("1", {
    title: "Second agent notice",
    body: "Info body",
  });
  assert.ok(
    Date.parse(secondNotified.details.createdAt) > firstCreatedAt,
    "second agent notice must have a strictly later created timestamp",
  );

  const latest = await tools.get("notifications_list").execute("1", { unread: true, limit: 1 });
  assert.equal(latest.details.notifications.length, 1);
  assert.equal(latest.details.notifications[0].title, "Second agent notice");
  assert.equal(latest.details.unreadCount, 2);

  const filtered = await tools.get("notifications_list").execute("1", {
    unread: true,
    level: "warning",
    limit: 5,
  });
  assert.equal(filtered.details.notifications.length, 1);
  assert.equal(filtered.details.notifications[0].title, "Agent notice");
  assert.equal(filtered.details.notifications[0].source, "orchestrator");
  assert.match(filtered.content[0].text, /Unread: 2/);
  assert.match(filtered.content[0].text, /\[warning\]/);
  assert.match(filtered.content[0].text, /unread/);
  assert.match(filtered.content[0].text, /Agent notice/);
  assert.match(filtered.content[0].text, /ref: \/\?chat=chat-1/);

  const engineUnread = await (await fetch(`${context.baseUrl}/v1/notifications?unread=1`, { headers })).json();
  assert.deepEqual(
    engineUnread.notifications.map((record) => record.title),
    ["Second agent notice", "Agent notice"],
  );
  assert.equal(engineUnread.unreadCount, 2);
});


test("notification API pagination, filters, external inserts, and dedupe keys stay consistent", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-notifications-pagination-"));
  const context = {
    home: join(directory, "home"),
    port: 20_000 + Math.floor(Math.random() * 1_000),
    token: "d".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}` };
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  let clock = Date.parse("2026-12-14T12:00:00.000Z");
  const incrementingNow = () => {
    const now = new Date(clock);
    clock += 1000;
    return now;
  };
  const service = new NotificationService(new NotificationRepository(paths.databaseFile), incrementingNow);
  let deduped;
  try {
    service.publish({ level: "info", source: "test", title: "Original 1", body: "Body" });
    service.publish({ level: "warning", source: "test", title: "Original 2", body: "Body" });
    service.publish({ level: "info", source: "test", title: "Original 3", body: "Body" });
    service.publish({ level: "error", source: "test", title: "Original 4", body: "Body" });
    service.publish({ level: "warning", source: "test", title: "Original 5", body: "Body" });
    deduped = service.publish({
      level: "warning",
      source: "job",
      title: "Deduped",
      body: "Body",
      dedupeKey: "job:run-1",
    });
    const duplicate = service.publish({
      level: "error",
      source: "job",
      title: "Deduped duplicate",
      body: "Changed body",
      dedupeKey: "job:run-1",
    });
    assert.equal(duplicate.id, deduped.id);
  } finally {
    service.close();
  }

  const seeded = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications?limit=200`, { headers });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.notifications?.length === 6 ? body : null;
  }, "seeded notifications");
  assert.deepEqual(
    seeded.notifications.map((record) => record.title),
    ["Deduped", "Original 5", "Original 4", "Original 3", "Original 2", "Original 1"],
  );
  assert.equal(seeded.unreadCount, 6);
  assert.equal(seeded.nextCursor, null);
  assert.equal(seeded.notifications.filter((record) => record.id === deduped.id).length, 1);

  const pageOne = await (await fetch(`${context.baseUrl}/v1/notifications?limit=2`, { headers })).json();
  assert.deepEqual(pageOne.notifications.map((record) => record.title), ["Deduped", "Original 5"]);
  assert.equal(typeof pageOne.nextCursor, "string");

  const external = new NotificationService(
    new NotificationRepository(paths.databaseFile),
    () => new Date("2026-12-14T13:00:00.000Z"),
  );
  try {
    external.publish({ level: "info", source: "external", title: "External newest", body: "Body" });
    const duplicate = external.publish({
      level: "error",
      source: "job",
      title: "Dedupe retry",
      body: "Body",
      dedupeKey: "job:run-1",
    });
    assert.equal(duplicate.id, deduped.id);
  } finally {
    external.close();
  }

  const collected = pageOne.notifications.map((record) => record.title);
  let cursor = pageOne.nextCursor;
  while (cursor !== null) {
    const response = await fetch(
      `${context.baseUrl}/v1/notifications?limit=2&cursor=${encodeURIComponent(cursor)}`,
      { headers },
    );
    assert.equal(response.status, 200);
    const page = await response.json();
    collected.push(...page.notifications.map((record) => record.title));
    cursor = page.nextCursor;
  }
  assert.deepEqual(collected, ["Deduped", "Original 5", "Original 4", "Original 3", "Original 2", "Original 1"]);
  assert.equal(new Set(collected).size, collected.length);

  const refreshed = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/notifications?limit=2`, { headers });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.notifications?.[0]?.title === "External newest" ? body : null;
  }, "external newest notification");
  assert.deepEqual(refreshed.notifications.map((record) => record.title), ["External newest", "Deduped"]);
  assert.equal(refreshed.unreadCount, 7);

  const infoFiltered = [];
  let infoCursor = null;
  for (let pages = 0; pages < 5; pages += 1) {
    const query = infoCursor === null
      ? "unread=1&level=info&limit=1"
      : `unread=1&level=info&limit=1&cursor=${encodeURIComponent(infoCursor)}`;
    const page = await (await fetch(`${context.baseUrl}/v1/notifications?${query}`, { headers })).json();
    infoFiltered.push(...page.notifications.map((record) => record.title));
    infoCursor = page.nextCursor;
    if (infoCursor === null) break;
  }
  assert.deepEqual(infoFiltered, ["External newest", "Original 3", "Original 1"]);

  const warningsRead = await fetch(`${context.baseUrl}/v1/notifications/read-all?level=warning&unread=true`, {
    method: "POST",
    headers,
  });
  assert.equal(warningsRead.status, 200);
  assert.deepEqual(await warningsRead.json(), { updated: 3, unreadCount: 4 });
  const warningsAgain = await fetch(`${context.baseUrl}/v1/notifications/read-all?level=warning&unread=true`, {
    method: "POST",
    headers,
  });
  assert.deepEqual(await warningsAgain.json(), { updated: 0, unreadCount: 4 });

  const remaining = await (await fetch(`${context.baseUrl}/v1/notifications?unread=1`, { headers })).json();
  const errorRecord = remaining.notifications.find((record) => record.title === "Original 4");
  assert.ok(errorRecord);
  const readOne = await fetch(`${context.baseUrl}/v1/notifications/${errorRecord.id}/read`, {
    method: "POST",
    headers,
  });
  assert.equal(readOne.status, 200);
  const readOneBody = await readOne.json();
  assert.equal(readOneBody.notification.id, errorRecord.id);
  assert.equal(typeof readOneBody.notification.readAt, "string");
  assert.equal(readOneBody.unreadCount, 3);

  const globalReadAll = await fetch(`${context.baseUrl}/v1/notifications/read-all?unread=false`, {
    method: "POST",
    headers,
  });
  assert.equal(globalReadAll.status, 200);
  assert.deepEqual(await globalReadAll.json(), { updated: 3, unreadCount: 0 });
});
