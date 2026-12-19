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
  assert.equal(list.notifications[0].readAt, null);
  assert.ok(list.notifications.every((record) => typeof record.id === "string" && typeof record.createdAt === "string"));

  const unreadLimited = await (await fetch(`${context.baseUrl}/v1/notifications?unread=1&limit=2`, { headers })).json();
  assert.deepEqual(unreadLimited.notifications.map((record) => record.title), ["Fourth", "Third"]);
  assert.equal(unreadLimited.unreadCount, 4);

  const warningOnly = await (await fetch(`${context.baseUrl}/v1/notifications?level=warning`, { headers })).json();
  assert.deepEqual(warningOnly.notifications.map((record) => record.title), ["Second"]);
  assert.equal(warningOnly.unreadCount, 4);

  const infoUnread = await (await fetch(`${context.baseUrl}/v1/notifications?level=info&unread=true`, { headers })).json();
  assert.deepEqual(infoUnread.notifications.map((record) => record.title), ["Fourth", "First"]);

  const errorLimited = await (await fetch(`${context.baseUrl}/v1/notifications?level=error&limit=1`, { headers })).json();
  assert.deepEqual(errorLimited.notifications.map((record) => record.title), ["Third"]);

  for (const query of ["limit=0", "limit=201", "limit=abc", "level=critical", "unread=maybe"]) {
    const response = await fetch(`${context.baseUrl}/v1/notifications?${query}`, { headers });
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.equal(typeof body.code, "string");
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
  const secondRead = await (await fetch(`${context.baseUrl}/v1/notifications/${secondId}/read`, {
    method: "POST",
    headers,
  })).json();
  assert.equal(secondRead.notification.readAt, firstReadBody.notification.readAt, "read transition is idempotent");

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

  const markAll = await fetch(`${context.baseUrl}/v1/notifications/read-all`, { method: "POST", headers });
  assert.equal(markAll.status, 200);
  assert.deepEqual(await markAll.json(), { updated: 3, unreadCount: 0 });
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

  await tools.get("notify").execute("1", {
    title: "Second agent notice",
    body: "Info body",
  });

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
