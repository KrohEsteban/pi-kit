import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import {
  MAX_EXTENSION_UI_RESPONSE_BODY_BYTES,
  MAX_EXTENSION_UI_VALUE_CHARS,
} from "../../dist/domain/extension-ui.js";

const jiti = createJiti(import.meta.url);
const uiEventsRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/ui-events.ts"));
const uiResponseRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/ui-response.ts"));

const SESSION_ID = "session-abc123";
const ENGINE_TOKEN = "e".repeat(64);
const AUTH_HEADERS = {
  cookie: `pi_kit_auth=${SESSION_ID}`,
  "content-type": "application/json",
};

function withStubEnvironment(t, handler) {
  const previous = {
    engine: process.env.PI_KIT_ENGINE_TOKEN,
    url: process.env.PI_KIT_ENGINE_URL,
    fetch: globalThis.fetch,
  };
  process.env.PI_KIT_ENGINE_TOKEN = ENGINE_TOKEN;
  process.env.PI_KIT_ENGINE_URL = "http://engine.test:8787";
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const requestUrl = new URL(String(url));
    if (requestUrl.pathname === "/v1/auth/session" && init.method === "POST") {
      let payload = {};
      try {
        payload = JSON.parse(String(init.body));
      } catch {
        payload = {};
      }
      if (payload.sessionId === SESSION_ID) {
        return Response.json({ valid: true, expiresAt: Date.now() + 60_000 }, { status: 200 });
      }
      return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
    }
    calls.push({ url: String(url), init });
    return handler(url, init);
  };
  t.after(() => {
    if (previous.engine === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
    else process.env.PI_KIT_ENGINE_TOKEN = previous.engine;
    if (previous.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
    else process.env.PI_KIT_ENGINE_URL = previous.url;
    globalThis.fetch = previous.fetch;
  });
  return calls;
}

test("extension UI BFF routes require a valid session cookie before proxying", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  const contexts = [
    ["GET", uiEventsRoute.GET],
    ["POST", uiResponseRoute.POST],
  ];
  for (const [method, handler] of contexts) {
    const request = new Request("http://localhost/api/sessions/chat-a/ui-events", {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify({ requestId: "req", value: "x" }),
    });
    const response = await handler({ request, params: { id: "chat-a" } });
    assert.equal(response.status, 401, `${method} without cookie must be rejected`);
    assert.equal((await response.json()).code, "unauthorized");
  }
  for (const cookie of [
    "pi_kit_auth=revoked-session",
    "pi_kit_auth=%ZZ",
    "pi_kit_auth=",
    "pi_kit_locale=en",
  ]) {
    const events = await uiEventsRoute.GET({
      request: new Request("http://localhost/api/sessions/chat-a/ui-events", { headers: { cookie } }),
      params: { id: "chat-a" },
    });
    assert.equal(events.status, 401, cookie);
    const reply = await uiResponseRoute.POST({
      request: new Request("http://localhost/api/sessions/chat-a/ui-response", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req", value: "x" }),
      }),
      params: { id: "chat-a" },
    });
    assert.equal(reply.status, 401, cookie);
  }
  assert.equal(calls.length, 0);
});

test("extension UI events BFF route proxies SSE headers and aborts with the browser request", async (t) => {
  const calls = withStubEnvironment(t, () => new Response(
    "data: {\"type\":\"ready\"}\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  ));
  const controller = new AbortController();
  const request = new Request("http://localhost/api/sessions/chat-a/ui-events", {
    headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    signal: controller.signal,
  });
  const response = await uiEventsRoute.GET({ request, params: { id: "chat-a" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("cache-control"), "no-cache");
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.match(await response.text(), /"type":"ready"/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/sessions/chat-a/ui-events");
  assert.equal(calls[0].init.method, undefined);
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(calls[0].init.signal, request.signal, "browser abort signal propagates to the engine fetch");
  assert.equal(calls[0].init.signal.aborted, false);
  controller.abort();
  assert.equal(calls[0].init.signal.aborted, true);
});

test("extension UI response BFF route validates JSON objects, bounds the body, and proxies raw JSON", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ responded: true }, { status: 200 }));
  for (const rawBody of ["[]", "not json", "null", '"text"']) {
    const response = await uiResponseRoute.POST({
      request: new Request("http://localhost/api/sessions/chat-a/ui-response", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: "chat-a" },
    });
    assert.equal(response.status, 400, `body ${rawBody} must be rejected`);
    assert.equal((await response.json()).code, "invalid_json");
  }
  assert.equal(calls.length, 0);

  const raw = '{ "requestId" : "req-1", "value" : "ok" }';
  const proxied = await uiResponseRoute.POST({
    request: new Request("http://localhost/api/sessions/chat-a/ui-response", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: raw,
    }),
    params: { id: "chat-a" },
  });
  assert.equal(proxied.status, 200);
  assert.equal(proxied.headers.get("cache-control"), "no-store");
  assert.deepEqual(await proxied.json(), { responded: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/sessions/chat-a/ui-response");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, raw);
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(new Headers(calls[0].init.headers).get("content-type"), "application/json");

  const maxValueBody = JSON.stringify({
    requestId: "req-1",
    value: "\u0001".repeat(MAX_EXTENSION_UI_VALUE_CHARS),
  });
  assert.ok(Buffer.byteLength(maxValueBody) <= MAX_EXTENSION_UI_RESPONSE_BODY_BYTES);
  const maxValue = await uiResponseRoute.POST({
    request: new Request("http://localhost/api/sessions/chat-a/ui-response", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: maxValueBody,
    }),
    params: { id: "chat-a" },
  });
  assert.equal(maxValue.status, 200, "worst-case JSON-escaped value fits the bounded body");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, maxValueBody);

  const oversized = JSON.stringify({ requestId: "req-1", value: "x".repeat(MAX_EXTENSION_UI_RESPONSE_BODY_BYTES) });
  const tooLarge = await uiResponseRoute.POST({
    request: new Request("http://localhost/api/sessions/chat-a/ui-response", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: oversized,
    }),
    params: { id: "chat-a" },
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).code, "body_too_large");
  assert.equal(calls.length, 2);
});
