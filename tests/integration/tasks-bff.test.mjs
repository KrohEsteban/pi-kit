import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const tasksRoute = await jiti.import(resolve("web/pages/api/tasks/index.ts"));
const taskRoute = await jiti.import(resolve("web/pages/api/tasks/[id].ts"));
const { MAX_TASK_PATCH_BODY_BYTES, MAX_TASK_ERROR_MESSAGE_CHARS } = await jiti.import(
  resolve("web/lib/task-bff.ts"),
);

const TASK_ID = "11111111-1111-4111-8111-111111111111";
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
        return Response.json({ valid: true, expiresAt: Date.now() + 60_000 });
      }
      return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
    }
    const record = { url: String(url), init, headers: new Headers(init.headers) };
    calls.push(record);
    return handler(requestUrl, init, record);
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

test("task BFF routes require a valid web session before touching the engine", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  const contexts = [
    ["GET", tasksRoute.GET, undefined, "http://localhost/api/tasks"],
    ["GET", taskRoute.GET, { id: TASK_ID }, `http://localhost/api/tasks/${TASK_ID}`],
    ["PATCH", taskRoute.PATCH, { id: TASK_ID }, `http://localhost/api/tasks/${TASK_ID}`],
  ];
  for (const [method, handler, params, url] of contexts) {
    const request = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify({ status: "done" }),
    });
    const response = await handler({ request, params });
    assert.equal(response.status, 401, `${method} without cookie must be rejected`);
    assert.equal((await response.json()).code, "unauthorized");
  }
  for (const cookie of ["pi_kit_auth=revoked-session", "pi_kit_auth=%ZZ", "pi_kit_auth=", "pi_kit_locale=en"]) {
    const list = await tasksRoute.GET({
      request: new Request("http://localhost/api/tasks", { headers: { cookie } }),
    });
    assert.equal(list.status, 401, cookie);
    assert.equal((await list.json()).code, "unauthorized");
    const patch = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      }),
      params: { id: TASK_ID },
    });
    assert.equal(patch.status, 401, cookie);
    assert.equal((await patch.json()).code, "unauthorized");
  }
  assert.equal(calls.length, 0);
});

test("task BFF GET routes proxy the engine with the server-side token and validate UUIDs", async (t) => {
  const calls = withStubEnvironment(t, (url) => {
    if (url.pathname === "/v1/tasks") {
      return Response.json({ tasks: [{ id: TASK_ID, title: "Task", status: "ready" }] });
    }
    return Response.json({ task: { id: TASK_ID, title: "Task" }, brief: "# Task\n" });
  });

  const list = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", { headers: AUTH_HEADERS }),
  });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.equal(list.headers.get("x-content-type-options"), "nosniff");
  assert.equal(list.headers.get("authorization"), null);
  const listBody = await list.json();
  assert.equal(listBody.tasks[0].id, TASK_ID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/tasks");
  assert.equal(calls[0].init.method, undefined);
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(JSON.stringify(listBody).includes(ENGINE_TOKEN), false);

  const detail = await taskRoute.GET({
    request: new Request(`http://localhost/api/tasks/${TASK_ID}`, { headers: AUTH_HEADERS }),
    params: { id: TASK_ID },
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.headers.get("cache-control"), "no-store");
  assert.deepEqual(await detail.json(), { task: { id: TASK_ID, title: "Task" }, brief: "# Task\n" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `http://engine.test:8787/v1/tasks/${TASK_ID}`);
  assert.equal(calls[1].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);

  for (const invalidId of ["bad", "../escape", `${TASK_ID}/../x`, "11111111-1111-4111-8111-11111111111"]) {
    const response = await taskRoute.GET({
      request: new Request("http://localhost/api/tasks/bad", { headers: AUTH_HEADERS }),
      params: { id: invalidId },
    });
    assert.equal(response.status, 400, invalidId);
    assert.equal((await response.json()).code, "invalid_task_id", invalidId);
  }
  assert.equal(calls.length, 2, "invalid ids must never be proxied");
});

test("task BFF PATCH validates bounded JSON bodies and forwards status and links patches", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({
    task: { id: TASK_ID, title: "Task", status: "done" },
    brief: "# Task\n",
  }));

  const payloads = [
    JSON.stringify({ status: "done" }),
    JSON.stringify({
      links: {
        pr: "https://example.test/pr/1",
        branch: "feature/tasks",
        issueUrl: "https://example.test/issues/1",
        chatIds: ["chat-1"],
      },
    }),
    JSON.stringify({ status: "blocked", parentTaskId: TASK_ID, followups: [TASK_ID] }),
  ];
  for (const rawBody of payloads) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: TASK_ID },
    });
    assert.equal(response.status, 200, rawBody);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const recorded = calls.at(-1);
    assert.equal(recorded.url, `http://engine.test:8787/v1/tasks/${TASK_ID}`);
    assert.equal(recorded.init.method, "PATCH");
    assert.equal(recorded.init.body, rawBody);
    assert.equal(recorded.headers.get("content-type"), "application/json");
    assert.equal(recorded.headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  }
  const proxiedCount = calls.length;
  assert.equal(proxiedCount, payloads.length);

  for (const rawBody of ["", "not json", "[]", "null", '"text"']) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: { id: TASK_ID },
    });
    assert.equal(response.status, 400, `body ${rawBody} must be rejected`);
    assert.equal((await response.json()).code, "invalid_json");
  }

  for (const invalid of [
    { title: "frozen field" },
    { objective: "frozen field" },
    { scope: { in: [] } },
    { status: "unknown" },
    { links: null },
    { links: [] },
    { links: { pr: 42 } },
    { links: { branch: false } },
    { links: { issueUrl: [] } },
    { links: { unknown: "value" } },
    { links: { chatIds: "chat-1" } },
    { links: { chatIds: [42] } },
    { parentTaskId: "not-a-uuid" },
    { followups: "not-an-array" },
    { followups: ["not-a-uuid"] },
    { [("unknown_" + "x".repeat(200))]: true },
  ]) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: JSON.stringify(invalid),
      }),
      params: { id: TASK_ID },
    });
    assert.equal(response.status, 400, JSON.stringify(invalid));
    const body = await response.json();
    assert.equal(body.code, "invalid_task");
    assert.ok(body.message.length <= MAX_TASK_ERROR_MESSAGE_CHARS);
  }
  assert.equal(calls.length, proxiedCount, "invalid patches must never be proxied");

  const oversized = JSON.stringify({ status: "done", padding: "x".repeat(MAX_TASK_PATCH_BODY_BYTES + 100) });
  const tooLarge = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: oversized,
    }),
    params: { id: TASK_ID },
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).code, "body_too_large");
  assert.equal(calls.length, proxiedCount);

  const invalidId = await taskRoute.PATCH({
    request: new Request("http://localhost/api/tasks/bad", {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ status: "done" }),
    }),
    params: { id: "bad" },
  });
  assert.equal(invalidId.status, 400);
  assert.equal((await invalidId.json()).code, "invalid_task_id");
  assert.equal(calls.length, proxiedCount);
});

test("task BFF rejects cross-origin requests with a typed JSON error", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ tasks: [] }));
  const crossOriginList = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", {
      headers: { ...AUTH_HEADERS, origin: "https://evil.example" },
    }),
  });
  assert.equal(crossOriginList.status, 403);
  assert.equal((await crossOriginList.json()).code, "forbidden_origin");

  const crossSitePatch = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
      method: "PATCH",
      headers: {
        ...AUTH_HEADERS,
        origin: "http://localhost",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ status: "done" }),
    }),
    params: { id: TASK_ID },
  });
  assert.equal(crossSitePatch.status, 403);
  assert.equal((await crossSitePatch.json()).code, "forbidden_origin");

  const nullOrigin = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", {
      headers: { ...AUTH_HEADERS, origin: "null" },
    }),
  });
  assert.equal(nullOrigin.status, 403);
  assert.equal((await nullOrigin.json()).code, "forbidden_origin");

  const malformedOrigin = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", {
      headers: { ...AUTH_HEADERS, origin: "not a url" },
    }),
  });
  assert.equal(malformedOrigin.status, 403);
  assert.equal((await malformedOrigin.json()).code, "forbidden_origin");
  assert.equal(calls.length, 0);

  const sameOriginWithoutHost = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", {
      headers: { ...AUTH_HEADERS, origin: "http://localhost", "sec-fetch-site": "same-origin" },
    }),
  });
  assert.equal(sameOriginWithoutHost.status, 200);
  assert.equal(calls.length, 1);

  // Astro's Node adapter may leave request.url at http://localhost:<port> while the browser
  // sends the real Host header; same-origin validation must compare Origin to Host.
  const astroLikeUrl = "http://localhost:7777/api/tasks";
  const sameOriginWithHost = await tasksRoute.GET({
    request: new Request(astroLikeUrl, {
      headers: {
        ...AUTH_HEADERS,
        host: "127.0.0.1:4321",
        origin: "http://127.0.0.1:4321",
        "sec-fetch-site": "same-origin",
      },
    }),
  });
  assert.equal(sameOriginWithHost.status, 200);
  assert.equal(calls.length, 2);

  const sameOriginPatchWithHost = await taskRoute.PATCH({
    request: new Request(`http://localhost:7777/api/tasks/${TASK_ID}`, {
      method: "PATCH",
      headers: {
        ...AUTH_HEADERS,
        host: "127.0.0.1:4321",
        origin: "http://127.0.0.1:4321",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ status: "done" }),
    }),
    params: { id: TASK_ID },
  });
  assert.equal(sameOriginPatchWithHost.status, 200);
  assert.equal(calls.length, 3);

  const defaultHttpsPort = await tasksRoute.GET({
    request: new Request("http://localhost:7777/api/tasks", {
      headers: {
        ...AUTH_HEADERS,
        host: "Tasks.Example.Test:443",
        origin: "https://tasks.example.test",
      },
    }),
  });
  assert.equal(defaultHttpsPort.status, 200);
  assert.equal(calls.length, 4);

  for (const [headers, label] of [
    [{ host: "127.0.0.1:4321", origin: "http://127.0.0.1:9999" }, "mismatched host port"],
    [{ host: "evil.example:4321", origin: "http://127.0.0.1:4321" }, "mismatched host name"],
    [{ host: "127.0.0.1:4321/path", origin: "http://127.0.0.1:4321" }, "malformed host header"],
  ]) {
    const response = await tasksRoute.GET({
      request: new Request(astroLikeUrl, {
        headers: { ...AUTH_HEADERS, ...headers },
      }),
    });
    assert.equal(response.status, 403, label);
    assert.equal((await response.json()).code, "forbidden_origin", label);
  }
  assert.equal(calls.length, 4);
});

test("task BFF bounds and sanitizes upstream errors without leaking engine tokens", async (t) => {
  let mode = "frozen";
  const calls = withStubEnvironment(t, () => {
    if (mode === "frozen") {
      return Response.json({
        code: "task_brief_frozen",
        message: "Task brief fields are frozen after draft: title",
      }, { status: 409 });
    }
    if (mode === "huge") {
      return Response.json({
        code: "task_corrupt",
        message: `Task file /secret/path is invalid\u0000 ${ENGINE_TOKEN} ${"x".repeat(4000)}`,
      }, { status: 500 });
    }
    if (mode === "non-json") {
      return new Response(`<html>${"y".repeat(400_000)}</html>`, {
        status: 502,
        headers: { "content-type": "text/html" },
      });
    }
    throw new Error("connect ECONNREFUSED secret-engine-detail");
  });

  const frozen = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${TASK_ID}`, {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ status: "done" }),
    }),
    params: { id: TASK_ID },
  });
  assert.equal(frozen.status, 409);
  assert.equal(frozen.headers.get("cache-control"), "no-store");
  assert.deepEqual(await frozen.json(), {
    code: "task_brief_frozen",
    message: "Task brief fields are frozen after draft: title",
  });

  mode = "huge";
  const huge = await taskRoute.GET({
    request: new Request(`http://localhost/api/tasks/${TASK_ID}`, { headers: AUTH_HEADERS }),
    params: { id: TASK_ID },
  });
  assert.equal(huge.status, 500);
  assert.equal(huge.headers.get("cache-control"), "no-store");
  assert.equal(huge.headers.get("authorization"), null);
  const hugeText = await huge.text();
  assert.equal(hugeText.includes(ENGINE_TOKEN), false);
  assert.equal(hugeText.includes("/secret/path"), false);
  assert.equal(hugeText.includes("\u0000"), false);
  assert.ok(hugeText.length < 1024, "bounded upstream error body");
  const hugeBody = JSON.parse(hugeText);
  assert.equal(hugeBody.code, "task_corrupt");
  assert.ok(hugeBody.message.length <= MAX_TASK_ERROR_MESSAGE_CHARS);

  mode = "non-json";
  const nonJson = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", { headers: AUTH_HEADERS }),
  });
  assert.equal(nonJson.status, 502);
  const nonJsonText = await nonJson.text();
  assert.ok(nonJsonText.length < 512);
  const nonJsonBody = JSON.parse(nonJsonText);
  assert.equal(nonJsonBody.code, "engine_error");
  assert.equal(nonJsonText.includes("<html>"), false);

  mode = "network";
  const unavailable = await tasksRoute.GET({
    request: new Request("http://localhost/api/tasks", { headers: AUTH_HEADERS }),
  });
  assert.equal(unavailable.status, 502);
  const unavailableText = await unavailable.text();
  assert.equal(unavailableText.includes("secret-engine-detail"), false);
  assert.equal(unavailableText.includes(ENGINE_TOKEN), false);
  const unavailableBody = JSON.parse(unavailableText);
  assert.equal(unavailableBody.code, "engine_unavailable");
  assert.ok(calls.length >= 3);
});
