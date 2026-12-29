import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const sessionRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/index.ts"));
const sessionsRoute = await jiti.import(resolve("web/pages/api/sessions/index.ts"));
const promptRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/prompt.ts"));
const compactRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/compact.ts"));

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

test("session BFF routes require the web session cookie", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  const contexts = [
    ["GET", sessionRoute.GET, { id: "chat-a" }],
    ["PATCH", sessionRoute.PATCH, { id: "chat-a" }],
    ["DELETE", sessionRoute.DELETE, { id: "chat-a" }],
    ["GET", sessionsRoute.GET, undefined],
    ["POST", sessionsRoute.POST, undefined],
  ];
  for (const [method, handler, params] of contexts) {
    const request = new Request("http://localhost/api/sessions/chat-a", {
      method: method === "GET" ? "GET" : method,
      headers: { "content-type": "application/json" },
      body: method === "GET" ? undefined : "{}",
    });
    const response = await handler({ request, params });
    assert.equal(response.status, 401, `${method} without cookie must be rejected`);
    assert.equal((await response.json()).code, "unauthorized");
  }
  assert.equal(calls.length, 0);
});

test("session BFF PATCH and DELETE authenticate and proxy to the engine", async (t) => {
  const calls = withStubEnvironment(t, (url) => {
    if (String(url).includes("busy")) {
      return Response.json({ code: "chat_busy", message: "This chat already has an active run" }, { status: 409 });
    }
    return Response.json({ session: { id: "chat-a", title: "Renamed", busy: false } }, { status: 200 });
  });

  const rawPatch = '{ "title" : "  Renamed  " }';
  const patch = await sessionRoute.PATCH({
    request: new Request("http://localhost/api/sessions/chat-a", {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: rawPatch,
    }),
    params: { id: "chat-a" },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.headers.get("cache-control"), "no-store");
  assert.deepEqual(await patch.json(), { session: { id: "chat-a", title: "Renamed", busy: false } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/sessions/chat-a");
  assert.equal(calls[0].init.method, "PATCH");
  assert.equal(calls[0].init.body, rawPatch);
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(new Headers(calls[0].init.headers).get("content-type"), "application/json");

  const remove = await sessionRoute.DELETE({
    request: new Request("http://localhost/api/sessions/chat-busy", {
      method: "DELETE",
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
    params: { id: "chat-busy" },
  });
  assert.equal(remove.status, 409);
  assert.equal(remove.headers.get("cache-control"), "no-store");
  assert.equal((await remove.json()).code, "chat_busy");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://engine.test:8787/v1/sessions/chat-busy");
  assert.equal(calls[1].init.method, "DELETE");
  assert.equal(calls[1].init.body, undefined);
});

test("session BFF GET forwards the exact query string to the engine", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json(
    { sessions: [], nextCursor: null },
    { status: 200 },
  ));
  const response = await sessionsRoute.GET({
    request: new Request(
      "http://localhost/api/sessions?limit=2&cursor=abc_-&q=design%20notes",
      { headers: { cookie: `pi_kit_auth=${SESSION_ID}` } },
    ),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { sessions: [], nextCursor: null });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "http://engine.test:8787/v1/sessions?limit=2&cursor=abc_-&q=design%20notes",
  );
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);
});

test("session detail BFF GET forwards the exact query string and preserves merged and legacy notice payloads", async (t) => {
  const summary = {
    id: "chat-a",
    title: "Chat",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    busy: false,
  };
  const notice = {
    id: "notice-1",
    chatId: "chat-a",
    createdAt: "2026-01-01T00:00:05.000Z",
    level: "warning",
    title: "Host update interrupted",
    body: "refresh-links: skipped",
    operationId: "op-1",
  };
  const structuredResponse = {
    summary,
    history: {
      entries: [{
        type: "notice",
        id: "notice-1",
        createdAt: "2026-01-01T00:00:05.000Z",
        level: "warning",
        title: "Host update interrupted",
        body: "refresh-links: skipped",
        operationId: "op-1",
      }],
      nextCursor: "older-cursor",
      noticesMerged: true,
    },
    notices: [notice],
  };
  const legacyResponse = {
    summary,
    messages: [{ id: "m1", role: "user", text: "legacy" }],
    notices: [notice],
  };
  const calls = withStubEnvironment(t, (url) => {
    if (String(url).includes("?")) {
      return Response.json(structuredResponse, { status: 200 });
    }
    return Response.json(legacyResponse, { status: 200 });
  });

  const paginated = await sessionRoute.GET({
    request: new Request("http://localhost/api/sessions/chat-a?limit=2&cursor=abc_-", {
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
    params: { id: "chat-a" },
  });
  assert.equal(paginated.status, 200);
  assert.equal(paginated.headers.get("cache-control"), "no-store");
  assert.deepEqual(await paginated.json(), structuredResponse, "structured history keeps noticesMerged, typed notice entries, and top-level notices");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/sessions/chat-a?limit=2&cursor=abc_-");
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);

  const legacy = await sessionRoute.GET({
    request: new Request("http://localhost/api/sessions/chat-a", {
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
    params: { id: "chat-a" },
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get("cache-control"), "no-store");
  assert.deepEqual(await legacy.json(), legacyResponse);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://engine.test:8787/v1/sessions/chat-a");
});

test("session BFF POST forwards optional JSON bodies to the engine", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ session: { id: "chat-a", title: "Titled" } }, { status: 201 }));

  const empty = await sessionsRoute.POST({
    request: new Request("http://localhost/api/sessions", {
      method: "POST",
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
  });
  assert.equal(empty.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/sessions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, "{}");

  const rawBody = '{ "title": "  Titled  " }';
  const titled = await sessionsRoute.POST({
    request: new Request("http://localhost/api/sessions", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: rawBody,
    }),
  });
  assert.equal(titled.status, 201);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, rawBody);
});

test("session BFF validates JSON object bodies and preserves the 16 KiB body limit", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  for (const rawBody of ["[]", "not json", "null", '"title"']) {
    const patch = await sessionRoute.PATCH({
      request: new Request("http://localhost/api/sessions/chat-a", {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: "chat-a" },
    });
    assert.equal(patch.status, 400, `PATCH body ${rawBody} must be rejected`);
    assert.equal((await patch.json()).code, "invalid_json");

    const create = await sessionsRoute.POST({
      request: new Request("http://localhost/api/sessions", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
    });
    assert.equal(create.status, 400, `POST body ${rawBody} must be rejected`);
    assert.equal((await create.json()).code, "invalid_json");
  }
  assert.equal(calls.length, 0);

  const oversized = JSON.stringify({ title: "x".repeat(16_500) });
  const tooLargePatch = await sessionRoute.PATCH({
    request: new Request("http://localhost/api/sessions/chat-a", {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: oversized,
    }),
    params: { id: "chat-a" },
  });
  assert.equal(tooLargePatch.status, 413);
  assert.equal((await tooLargePatch.json()).code, "body_too_large");

  const tooLargeCreate = await sessionsRoute.POST({
    request: new Request("http://localhost/api/sessions", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: oversized,
    }),
  });
  assert.equal(tooLargeCreate.status, 413);
  assert.equal((await tooLargeCreate.json()).code, "body_too_large");
  assert.equal(calls.length, 0);
});

test("session BFF rejects revoked or malformed session cookies before proxying", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  for (const cookie of [
    "pi_kit_auth=revoked-session",
    "pi_kit_auth=%ZZ",
    "pi_kit_auth=",
    "pi_kit_locale=en",
  ]) {
    const response = await sessionsRoute.GET({
      request: new Request("http://localhost/api/sessions", { headers: { cookie } }),
    });
    assert.equal(response.status, 401, cookie);
    assert.equal((await response.json()).code, "unauthorized");
  }
  assert.equal(calls.length, 0);
});

test("prompt BFF requires authentication and validates bodies without proxying", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ accepted: true, disposition: "started" }, { status: 202 }));

  const unauthorized = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).code, "unauthorized");
  assert.equal(calls.length, 0);

  for (const rawBody of ["not json", "[]", "null"]) {
    const response = await promptRoute.POST({
      request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: SESSION_ID },
    });
    assert.equal(response.status, 400, `body ${rawBody} must be rejected`);
    assert.equal((await response.json()).code, "invalid_json");
  }

  const invalidPrompt = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ text: 42 }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(invalidPrompt.status, 400);
  assert.equal((await invalidPrompt.json()).code, "invalid_prompt");

  for (const rawBody of ["{}", JSON.stringify({ text: "" })]) {
    const empty = await promptRoute.POST({
      request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: SESSION_ID },
    });
    assert.equal(empty.status, 400, `body ${rawBody} must be rejected`);
    assert.equal((await empty.json()).code, "empty_prompt");
  }
  assert.equal(calls.length, 0);
});

test("prompt BFF proxies the original body and passes through 202 dispositions and errors", async (t) => {
  const calls = withStubEnvironment(t, (_url, init) => {
    const body = JSON.parse(String(init.body));
    if (body.text === "busy") {
      return Response.json({ code: "chat_busy", message: "This chat already has an active run" }, { status: 409 });
    }
    return Response.json({ accepted: true, disposition: "queued" }, { status: 202 });
  });

  const rawBody = '{ "text" : "  hello queued  " }';
  const accepted = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: rawBody,
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get("cache-control"), "no-store");
  assert.deepEqual(await accepted.json(), { accepted: true, disposition: "queued" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://engine.test:8787/v1/sessions/${SESSION_ID}/prompt`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, rawBody);
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(new Headers(calls[0].init.headers).get("content-type"), "application/json");

  const busyBody = JSON.stringify({ text: "busy" });
  const busy = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: busyBody,
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(busy.status, 409);
  assert.equal(busy.headers.get("cache-control"), "no-store");
  assert.deepEqual(await busy.json(), { code: "chat_busy", message: "This chat already has an active run" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `http://engine.test:8787/v1/sessions/${SESSION_ID}/prompt`);
  assert.equal(calls[1].init.body, busyBody);
});


test("compact BFF requires auth, validates optional instructions, and proxies the engine route", async (t) => {
  const calls = withStubEnvironment(t, (_url, init) => {
    const body = JSON.parse(String(init.body));
    if (body.customInstructions === "fail") {
      return Response.json({ code: "pi_rpc_error", message: "Compaction failed" }, { status: 502 });
    }
    return Response.json({ accepted: true }, { status: 202 });
  });

  const unauthorized = await compactRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/compact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(calls.length, 0);

  const invalid = await compactRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/compact`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ customInstructions: 42 }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_compact_instructions");
  assert.equal(calls.length, 0);

  const rawBody = '{ "customInstructions" : "focus on decisions" }';
  const accepted = await compactRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/compact`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: rawBody,
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { accepted: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://engine.test:8787/v1/sessions/${SESSION_ID}/compact`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, rawBody);
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${ENGINE_TOKEN}`);

  const empty = await compactRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/compact`, {
      method: "POST",
      headers: AUTH_HEADERS,
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(empty.status, 202);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, "{}");

  const failed = await compactRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/compact`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ customInstructions: "fail" }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { code: "pi_rpc_error", message: "Compaction failed" });
});
