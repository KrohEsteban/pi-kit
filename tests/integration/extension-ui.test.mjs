import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { catalogs } from "../../dist/i18n/catalogs.js";

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(check, description, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(40);
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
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

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (raw === "") return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

async function openSse(url, headers) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  assert.equal(response.status, 200, `SSE ${url} must return 200`);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  const waiters = [];
  const done = (async () => {
    try {
      while (true) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("\n");
          if (data.length === 0) continue;
          const event = JSON.parse(data);
          events.push(event);
          for (const waiter of [...waiters]) {
            if (waiter.predicate(event)) {
              waiters.splice(waiters.indexOf(waiter), 1);
              waiter.resolve(event);
            }
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  })();
  done.catch(() => undefined);
  return {
    response,
    events,
    done,
    waitFor(predicate, description, timeoutMs = 15_000) {
      const existing = events.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolvePromise, rejectPromise) => {
        const waiter = {
          predicate,
          resolve: (event) => {
            clearTimeout(timer);
            resolvePromise(event);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          rejectPromise(new Error(`Timed out waiting for ${description}; events=${JSON.stringify(events)}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    async close() {
      controller.abort();
      await done;
    },
  };
}

async function startUiEngine(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-extension-ui-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const responseLog = join(root, "ui-responses.jsonl");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  let scriptPath;
  if (options.uiScript !== undefined) {
    scriptPath = join(root, "ui-script.json");
    writeFileSync(scriptPath, JSON.stringify(options.uiScript));
  }
  const port = 30_000 + Math.floor(Math.random() * 10_000);
  const token = "f".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_HISTORY: history,
      FAKE_PI_UI_RESPONSE_LOG: responseLog,
      FAKE_PI_UI_WAIT_MS: String(options.uiWaitMs ?? 20_000),
      ...(scriptPath === undefined ? {} : { FAKE_PI_UI_SCRIPT: scriptPath }),
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    root,
    home,
    baseUrl,
    token,
    headers,
    responseLog,
    child,
    setLocale(locale) {
      const configPath = join(home, "config.json");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      config.locale = locale;
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    },
    responses() {
      return readJsonLines(responseLog);
    },
  };
}

async function createChat(engine, title) {
  const response = await fetch(`${engine.baseUrl}/v1/sessions`, {
    method: "POST",
    headers: engine.headers,
    body: JSON.stringify(title === undefined ? {} : { title }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).session;
}

async function promptChat(engine, chatId, text = "hello") {
  const response = await fetch(`${engine.baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers: engine.headers,
    body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 202);
}

async function respondUi(engine, chatId, body) {
  return fetch(`${engine.baseUrl}/v1/sessions/${chatId}/ui-response`, {
    method: "POST",
    headers: engine.headers,
    body: JSON.stringify(body),
  });
}

async function waitForAssistant(engine, chatId) {
  return waitFor(async () => {
    const response = await fetch(`${engine.baseUrl}/v1/sessions/${chatId}`, { headers: engine.headers });
    const snapshot = await response.json();
    return snapshot.messages.some((message) => message.role === "assistant") ? snapshot : null;
  }, `assistant message for ${chatId}`);
}

test("all four extension dialogs round-trip exact wire payloads and notify is unchanged", { timeout: 45_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [
      { id: "ui-select-value", method: "select", title: "Pick", options: ["Alpha", "Beta"] },
      { id: "ui-select-cancel", method: "select", title: "Pick", options: ["Alpha"] },
      { id: "ui-confirm-true", method: "confirm", title: "Confirm", message: "Proceed?" },
      { id: "ui-confirm-false", method: "confirm", title: "Confirm", message: "Proceed?" },
      { id: "ui-input-value", method: "input", title: "Name", placeholder: "Enter name" },
      { id: "ui-input-cancel", method: "input", title: "Name" },
      { id: "ui-editor-value", method: "editor", title: "Notes", prefill: "start" },
      { id: "ui-editor-cancel", method: "editor", title: "Notes" },
    ],
  });
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });
  await uiStream.waitFor((event) => event.type === "ready", "ui stream ready");

  await promptChat(engine, chat.id);
  const cases = [
    {
      id: "ui-select-value",
      method: "select",
      reply: { value: "Beta" },
      wire: { type: "extension_ui_response", id: "ui-select-value", value: "Beta" },
      reason: "answered",
    },
    {
      id: "ui-select-cancel",
      method: "select",
      reply: { cancelled: true },
      wire: { type: "extension_ui_response", id: "ui-select-cancel", cancelled: true },
      reason: "cancelled",
    },
    {
      id: "ui-confirm-true",
      method: "confirm",
      reply: { confirmed: true },
      wire: { type: "extension_ui_response", id: "ui-confirm-true", confirmed: true },
      reason: "answered",
    },
    {
      id: "ui-confirm-false",
      method: "confirm",
      reply: { confirmed: false },
      wire: { type: "extension_ui_response", id: "ui-confirm-false", confirmed: false },
      reason: "answered",
    },
    {
      id: "ui-input-value",
      method: "input",
      reply: { value: "Ada" },
      wire: { type: "extension_ui_response", id: "ui-input-value", value: "Ada" },
      reason: "answered",
    },
    {
      id: "ui-input-cancel",
      method: "input",
      reply: { cancelled: true },
      wire: { type: "extension_ui_response", id: "ui-input-cancel", cancelled: true },
      reason: "cancelled",
    },
    {
      id: "ui-editor-value",
      method: "editor",
      reply: { value: "updated" },
      wire: { type: "extension_ui_response", id: "ui-editor-value", value: "updated" },
      reason: "answered",
    },
    {
      id: "ui-editor-cancel",
      method: "editor",
      reply: { cancelled: true },
      wire: { type: "extension_ui_response", id: "ui-editor-cancel", cancelled: true },
      reason: "cancelled",
    },
  ];
  for (const testCase of cases) {
    const requestEvent = await uiStream.waitFor(
      (event) => event.type === "ui_request" && event.request?.id === testCase.id,
      `ui_request ${testCase.id}`,
    );
    assert.equal(requestEvent.chatId, chat.id);
    assert.equal(requestEvent.request.method, testCase.method);
    const response = await respondUi(engine, chat.id, { requestId: testCase.id, ...testCase.reply });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { responded: true });
    const resolved = await uiStream.waitFor(
      (event) => event.type === "ui_resolved" && event.requestId === testCase.id,
      `ui_resolved ${testCase.id}`,
    );
    assert.equal(resolved.reason, testCase.reason);
  }
  await waitForAssistant(engine, chat.id);
  assert.deepEqual(
    engine.responses(),
    cases.map((testCase) => testCase.wire),
  );
  assert.equal(globalStream.events.some((event) => event.type === "ui_request" || event.type === "ui_resolved"), false);

  await promptChat(engine, chat.id, "/pi-kit doctor");
  const notice = await globalStream.waitFor(
    (event) => event.type === "notice" && event.message === "pi-kit doctor: ok",
    "notify notice",
  );
  assert.equal(notice.level, "info");
  const uiNotification = await waitFor(async () => {
    const snapshot = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}`, { headers: engine.headers });
    return (await snapshot.json()).summary.busy ? null : true;
  }, "handled command settled");
  assert.equal(uiNotification, true);
  assert.equal(engine.responses().length, cases.length, "notify must not write an extension_ui_response");
  assert.equal(uiStream.events.some((event) => event.type === "ui_request" && event.request?.id === "ui-notify-1"), false);
});

test("times out pending extension prompts, cancels them, and localizes the warning", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-timeout", method: "input", title: "Slow", timeout: 80 }],
  });
  engine.setLocale("en");
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });

  await promptChat(engine, chat.id);
  await uiStream.waitFor((event) => event.type === "ui_request" && event.request?.id === "ui-timeout", "ui timeout request");
  const resolved = await uiStream.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === "ui-timeout",
    "ui timeout resolution",
  );
  assert.equal(resolved.reason, "timeout");
  const notice = await globalStream.waitFor(
    (event) => event.type === "notice" && event.message === catalogs.en["chat.extension_ui_timeout"],
    "localized timeout warning",
  );
  assert.equal(notice.level, "warning");
  await waitFor(() => engine.responses().length === 1, "timeout response logged");
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-timeout", cancelled: true },
  ]);
  await waitForAssistant(engine, chat.id);
});

test("disconnecting the last chat UI subscriber cancels pending prompts with a warning", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-disconnect", method: "editor", title: "Write", prefill: "x" }],
  });
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });

  await promptChat(engine, chat.id);
  await uiStream.waitFor((event) => event.type === "ui_request" && event.request?.id === "ui-disconnect", "disconnect request");
  await uiStream.close();
  const notice = await globalStream.waitFor(
    (event) => event.type === "notice" && event.message === catalogs.es["chat.extension_ui_disconnected"],
    "disconnect warning",
  );
  assert.equal(notice.level, "warning");
  await waitFor(() => engine.responses().length === 1, "cancelled response logged");
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-disconnect", cancelled: true },
  ]);
  await waitForAssistant(engine, chat.id);
});

test("stop cancels pending prompts without a warning and delete removes chat UI streams", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-cancel", method: "editor", title: "Write", prefill: "x" }],
  });
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });

  await promptChat(engine, chat.id);
  await uiStream.waitFor((event) => event.type === "ui_request" && event.request?.id === "ui-cancel", "cancel request");
  const cancelResponse = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}/cancel`, {
    method: "POST",
    headers: engine.headers,
  });
  assert.equal(cancelResponse.status, 200);
  const resolved = await uiStream.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === "ui-cancel",
    "cancel resolution",
  );
  assert.equal(resolved.reason, "cancelled");
  await waitFor(() => engine.responses().length === 1, "cancel response logged");
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-cancel", cancelled: true },
  ]);
  assert.equal(globalStream.events.some((event) => event.type === "notice"), false);
  await waitFor(async () => {
    const response = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}`, { headers: engine.headers });
    return (await response.json()).summary.busy === false ? true : null;
  }, "chat idle after cancel");

  const deleted = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}`, {
    method: "DELETE",
    headers: engine.headers,
  });
  assert.equal(deleted.status, 200);
  await Promise.race([
    uiStream.done,
    delay(2_000).then(() => { throw new Error("chat UI stream was not closed on delete"); }),
  ]);
  const gone = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, { headers: engine.headers });
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).code, "chat_not_found");
});

test("delivers prompts only to the emitting chat, isolates chats, and validates routing and auth", { timeout: 45_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-{chat}-1", method: "input", title: "Reply" }],
  });
  const chatA = await createChat(engine, "Chat A");
  const chatB = await createChat(engine, "Chat B");
  const idA = `ui-${chatA.id}-1`;
  const idB = `ui-${chatB.id}-1`;
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const streamA = await openSse(`${engine.baseUrl}/v1/sessions/${chatA.id}/ui-events`, engine.headers);
  const streamB = await openSse(`${engine.baseUrl}/v1/sessions/${chatB.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), streamA.close(), streamB.close()]);
  });

  await promptChat(engine, chatA.id, "A");
  await promptChat(engine, chatB.id, "B");
  await streamA.waitFor((event) => event.type === "ui_request" && event.request?.id === idA, "chat A prompt");
  await streamB.waitFor((event) => event.type === "ui_request" && event.request?.id === idB, "chat B prompt");
  assert.equal(streamA.events.some((event) => event.type === "ui_request" && event.request?.id === idB), false);
  assert.equal(streamB.events.some((event) => event.type === "ui_request" && event.request?.id === idA), false);
  assert.equal(globalStream.events.some((event) => event.type === "ui_request" || event.type === "ui_resolved"), false);

  const crossChat = await respondUi(engine, chatB.id, { requestId: idA, value: "wrong chat" });
  assert.equal(crossChat.status, 404);
  assert.equal((await crossChat.json()).code, "extension_ui_request_not_found");
  const unknownId = await respondUi(engine, chatB.id, { requestId: "missing-id", value: "x" });
  assert.equal(unknownId.status, 404);
  assert.equal((await unknownId.json()).code, "extension_ui_request_not_found");
  const mismatch = await respondUi(engine, chatB.id, { requestId: idB, confirmed: true });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).code, "invalid_extension_ui_response");
  const missingId = await respondUi(engine, chatB.id, { value: "x" });
  assert.equal(missingId.status, 400);
  assert.equal((await missingId.json()).code, "invalid_extension_ui_response");
  const unknownChat = await respondUi(engine, randomUUID(), { requestId: idA, value: "x" });
  assert.equal(unknownChat.status, 404);
  assert.equal((await unknownChat.json()).code, "chat_not_found");

  const answerB = await respondUi(engine, chatB.id, { requestId: idB, value: "from B" });
  assert.equal(answerB.status, 200);
  const resolvedB = await streamB.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === idB,
    "chat B resolved",
  );
  assert.equal(resolvedB.reason, "answered");
  await waitForAssistant(engine, chatB.id);
  assert.equal(streamA.events.some((event) => event.type === "ui_resolved"), false, "chat A must remain pending");
  const snapshotA = await (await fetch(`${engine.baseUrl}/v1/sessions/${chatA.id}`, { headers: engine.headers })).json();
  assert.equal(snapshotA.summary.busy, true);

  const answerA = await respondUi(engine, chatA.id, { requestId: idA, value: "from A" });
  assert.equal(answerA.status, 200);
  const resolvedA = await streamA.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === idA,
    "chat A resolved",
  );
  assert.equal(resolvedA.reason, "answered");
  await waitForAssistant(engine, chatA.id);

  const noAuthEvents = await fetch(`${engine.baseUrl}/v1/sessions/${chatA.id}/ui-events`);
  assert.equal(noAuthEvents.status, 401);
  assert.equal((await noAuthEvents.json()).code, "unauthorized");
  const noAuthResponse = await fetch(`${engine.baseUrl}/v1/sessions/${chatA.id}/ui-response`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: idA, value: "x" }),
  });
  assert.equal(noAuthResponse.status, 401);
  assert.equal((await noAuthResponse.json()).code, "unauthorized");
  const unknownEvents = await fetch(`${engine.baseUrl}/v1/sessions/${randomUUID()}/ui-events`, { headers: engine.headers });
  assert.equal(unknownEvents.status, 404);
  assert.equal((await unknownEvents.json()).code, "chat_not_found");
});

test("replays pending extension prompts to a second subscriber and cancels only after the last disconnects", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-replay", method: "input", title: "Replay" }],
  });
  const chat = await createChat(engine);
  const streamA = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([streamA.close(), globalStream.close()]);
  });
  await promptChat(engine, chat.id);
  await streamA.waitFor((event) => event.type === "ui_request" && event.request?.id === "ui-replay", "initial request");

  const streamB = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  await streamB.waitFor((event) => event.type === "ready", "second subscriber ready");
  const replayed = await streamB.waitFor(
    (event) => event.type === "ui_request" && event.request?.id === "ui-replay",
    "replayed pending request",
  );
  assert.equal(replayed.request.method, "input");
  await streamB.close();
  await delay(120);
  assert.equal(engine.responses().length, 0, "closing one of two subscribers must not cancel the prompt");
  assert.equal(globalStream.events.some((event) => event.type === "notice"), false);

  const response = await respondUi(engine, chat.id, { requestId: "ui-replay", value: "ok" });
  assert.equal(response.status, 200);
  const resolved = await streamA.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === "ui-replay",
    "resolved after last subscriber answers",
  );
  assert.equal(resolved.reason, "answered");
  await waitFor(() => engine.responses().length === 1, "answered response logged");
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-replay", value: "ok" },
  ]);
});

test("warns and cancels malformed dialog payloads when a usable request id exists", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [
      { id: "ui-bad", method: "select", title: "Bad", options: [] },
      { id: "   ", method: "input", title: "No id" },
    ],
    uiWaitMs: 150,
  });
  engine.setLocale("en");
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });
  await promptChat(engine, chat.id);
  const notice = await globalStream.waitFor(
    (event) => event.type === "notice" && event.message === catalogs.en["chat.extension_ui_invalid"],
    "invalid dialog warning",
  );
  assert.equal(notice.level, "warning");
  assert.equal(uiStream.events.some((event) => event.type === "ui_request"), false);
  await waitForAssistant(engine, chat.id);
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-bad", cancelled: true },
  ]);
});

test("unexpected Pi child exit clears pending extension prompts with process_stopped", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-exit", method: "input", title: "Crash", exitCode: 1 }],
  });
  const chat = await createChat(engine);
  const globalStream = await openSse(`${engine.baseUrl}/v1/events`, engine.headers);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await Promise.allSettled([globalStream.close(), uiStream.close()]);
  });

  await promptChat(engine, chat.id);
  await uiStream.waitFor(
    (event) => event.type === "ui_request" && event.request?.id === "ui-exit",
    "pending request before child exit",
  );
  const resolved = await uiStream.waitFor(
    (event) => event.type === "ui_resolved" && event.requestId === "ui-exit",
    "child exit resolution",
  );
  assert.equal(resolved.reason, "process_stopped");
  const errorEvent = await globalStream.waitFor(
    (event) => event.type === "error" && event.chatId === chat.id,
    "child exit error",
  );
  assert.match(errorEvent.message, /Pi exited with code 1/);
  await waitFor(async () => {
    const response = await fetch(`${engine.baseUrl}/v1/sessions/${chat.id}`, { headers: engine.headers });
    return (await response.json()).summary.busy === false;
  }, "chat idle after child exit");

  const replayStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => { await replayStream.close(); });
  await replayStream.waitFor((event) => event.type === "ready", "replay stream ready");
  await delay(100);
  assert.equal(
    replayStream.events.some((event) => event.type === "ui_request"),
    false,
    "pending prompt is cleared after process exit",
  );
  const lateResponse = await respondUi(engine, chat.id, { requestId: "ui-exit", value: "late" });
  assert.equal(lateResponse.status, 404);
  assert.equal((await lateResponse.json()).code, "extension_ui_request_not_found");
});

test("engine shutdown cancels pending extension prompts while stopping child processes", { timeout: 30_000 }, async (t) => {
  const engine = await startUiEngine(t, {
    uiScript: [{ id: "ui-shutdown", method: "input", title: "Shutdown" }],
  });
  const chat = await createChat(engine);
  const uiStream = await openSse(`${engine.baseUrl}/v1/sessions/${chat.id}/ui-events`, engine.headers);
  t.after(async () => {
    await uiStream.close();
  });
  await promptChat(engine, chat.id);
  await uiStream.waitFor((event) => event.type === "ui_request" && event.request?.id === "ui-shutdown", "shutdown request");
  await stopEngine(engine.child);
  await waitFor(() => engine.responses().length === 1, "shutdown cancellation logged");
  assert.deepEqual(engine.responses(), [
    { type: "extension_ui_response", id: "ui-shutdown", cancelled: true },
  ]);
});
