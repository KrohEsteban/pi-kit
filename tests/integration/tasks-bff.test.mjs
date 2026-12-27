import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const tasksRoute = await jiti.import(resolve("web/pages/api/tasks/[chatId]/index.ts"));
const taskRoute = await jiti.import(resolve("web/pages/api/tasks/[chatId]/[taskId].ts"));
const { MAX_TASK_PATCH_BODY_BYTES, MAX_TASK_ERROR_MESSAGE_CHARS } = await jiti.import(
  resolve("web/lib/task-bff.ts"),
);

const CHAT_ID = "chat-abc123";
const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "session-abc123";
const ENGINE_TOKEN = "e".repeat(64);
const AUTH_HEADERS = {
  cookie: `pi_kit_auth=${SESSION_ID}`,
  "content-type": "application/json",
};
const LIST_PARAMS = { chatId: CHAT_ID };
const DETAIL_PARAMS = { chatId: CHAT_ID, taskId: TASK_ID };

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

test("chat task BFF routes require a valid web session before touching the engine", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ ok: true }));
  const contexts = [
    ["GET", tasksRoute.GET, LIST_PARAMS, `http://localhost/api/tasks/${CHAT_ID}`],
    ["GET", taskRoute.GET, DETAIL_PARAMS, `http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`],
    ["PATCH", taskRoute.PATCH, DETAIL_PARAMS, `http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`],
    ["DELETE", taskRoute.DELETE, DETAIL_PARAMS, `http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`],
  ];
  for (const [method, handler, params, url] of contexts) {
    const request = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify({ status: "ready" }),
    });
    const response = await handler({ request, params });
    assert.equal(response.status, 401, `${method} without cookie must be rejected`);
    assert.equal((await response.json()).code, "unauthorized");
  }
  for (const cookie of ["pi_kit_auth=revoked-session", "pi_kit_auth=%ZZ", "pi_kit_auth=", "pi_kit_locale=en"]) {
    const list = await tasksRoute.GET({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}`, { headers: { cookie } }),
      params: LIST_PARAMS,
    });
    assert.equal(list.status, 401, cookie);
    assert.equal((await list.json()).code, "unauthorized");
    const patch = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ status: "ready" }),
      }),
      params: DETAIL_PARAMS,
    });
    assert.equal(patch.status, 401, cookie);
    assert.equal((await patch.json()).code, "unauthorized");
  }
  assert.equal(calls.length, 0);
});

test("chat task BFF GET and DELETE routes proxy chat-scoped engine paths with the server-side token and validate ids", async (t) => {
  const calls = withStubEnvironment(t, (url, init) => {
    if (init.method === "DELETE") {
      return Response.json({ deleted: true, id: TASK_ID });
    }
    if (url.pathname === `/v1/tasks/${CHAT_ID}`) {
      return Response.json({ tasks: [{ id: TASK_ID, title: "Task", status: "ready" }] });
    }
    return Response.json({
      task: { id: TASK_ID, title: "Task" },
      brief: "# Task\n",
      preview: "# Task\n",
    });
  });

  const list = await tasksRoute.GET({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}`, { headers: AUTH_HEADERS }),
    params: LIST_PARAMS,
  });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.equal(list.headers.get("x-content-type-options"), "nosniff");
  assert.equal(list.headers.get("authorization"), null);
  const listBody = await list.json();
  assert.equal(listBody.tasks[0].id, TASK_ID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://engine.test:8787/v1/tasks/${CHAT_ID}`);
  assert.equal(calls[0].init.method, undefined);
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(JSON.stringify(listBody).includes(ENGINE_TOKEN), false);

  const detail = await taskRoute.GET({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, { headers: AUTH_HEADERS }),
    params: DETAIL_PARAMS,
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.headers.get("cache-control"), "no-store");
  assert.deepEqual(await detail.json(), {
    task: { id: TASK_ID, title: "Task" },
    brief: "# Task\n",
    preview: "# Task\n",
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `http://engine.test:8787/v1/tasks/${CHAT_ID}/${TASK_ID}`);
  assert.equal(calls[1].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);

  const deleted = await taskRoute.DELETE({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
      method: "DELETE",
      headers: AUTH_HEADERS,
    }),
    params: DETAIL_PARAMS,
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: TASK_ID });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, `http://engine.test:8787/v1/tasks/${CHAT_ID}/${TASK_ID}`);
  assert.equal(calls[2].init.method, "DELETE");
  assert.equal(calls[2].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);

  for (const invalidChat of ["bad chat", "../escape", ".hidden", "", `${CHAT_ID}/../x`]) {
    const listResponse = await tasksRoute.GET({
      request: new Request("http://localhost/api/tasks/bad", { headers: AUTH_HEADERS }),
      params: { chatId: invalidChat },
    });
    assert.equal(listResponse.status, 400, invalidChat);
    assert.equal((await listResponse.json()).code, "invalid_chat_id", invalidChat);
    const detailResponse = await taskRoute.GET({
      request: new Request("http://localhost/api/tasks/bad/bad", { headers: AUTH_HEADERS }),
      params: { chatId: invalidChat, taskId: TASK_ID },
    });
    assert.equal(detailResponse.status, 400, invalidChat);
    assert.equal((await detailResponse.json()).code, "invalid_chat_id", invalidChat);
  }
  for (const invalidId of ["bad", "../escape", `${TASK_ID}/../x`, "11111111-1111-4111-8111-11111111111"]) {
    const response = await taskRoute.GET({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}/bad`, { headers: AUTH_HEADERS }),
      params: { chatId: CHAT_ID, taskId: invalidId },
    });
    assert.equal(response.status, 400, invalidId);
    assert.equal((await response.json()).code, "invalid_task_id", invalidId);
  }
  assert.equal(calls.length, 3, "invalid ids must never be proxied");
});

test("chat task BFF PATCH validates bounded JSON bodies and forwards only status and links", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({
    task: { id: TASK_ID, title: "Task", status: "resolved" },
    brief: "# Task\n",
    preview: "# Task\n",
  }));

  const payloads = [
    JSON.stringify({ status: "ready" }),
    JSON.stringify({ status: "resolved" }),
    JSON.stringify({
      links: {
        issueUrl: "https://example.test/issues/1",
        pr: "https://example.test/pr/1",
        branch: "feature/tasks",
      },
    }),
    JSON.stringify({ status: "resolved", links: { pr: "https://example.test/pr/2" } }),
  ];
  for (const rawBody of payloads) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: DETAIL_PARAMS,
    });
    assert.equal(response.status, 200, rawBody);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const recorded = calls.at(-1);
    assert.equal(recorded.url, `http://engine.test:8787/v1/tasks/${CHAT_ID}/${TASK_ID}`);
    assert.equal(recorded.init.method, "PATCH");
    assert.equal(recorded.init.body, rawBody);
    assert.equal(recorded.headers.get("content-type"), "application/json");
    assert.equal(recorded.headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  }
  const proxiedCount = calls.length;
  assert.equal(proxiedCount, payloads.length);

  for (const rawBody of ["", "not json", "[]", "null", '"text"']) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: rawBody,
      }),
      params: DETAIL_PARAMS,
    });
    assert.equal(response.status, 400, `body ${rawBody} must be rejected`);
    assert.equal((await response.json()).code, "invalid_json");
  }

  for (const invalid of [
    { title: "frozen field" },
    { directory: "/projects/other" },
    { objective: "frozen field" },
    { acceptanceCriteria: ["frozen"] },
    { scope: { in: [] } },
    { status: "done" },
    { status: "blocked" },
    { status: "in-progress" },
    { status: "unknown" },
    { origin: { kind: "manual" } },
    { parentTaskId: TASK_ID },
    { followups: [TASK_ID] },
    { links: null },
    { links: [] },
    { links: { pr: 42 } },
    { links: { branch: false } },
    { links: { issueUrl: [] } },
    { links: { unknown: "value" } },
    { links: { chatIds: ["chat-1"] } },
    { [("unknown_" + "x".repeat(200))]: true },
  ]) {
    const response = await taskRoute.PATCH({
      request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
        method: "PATCH",
        headers: AUTH_HEADERS,
        body: JSON.stringify(invalid),
      }),
      params: DETAIL_PARAMS,
    });
    assert.equal(response.status, 400, JSON.stringify(invalid));
    const body = await response.json();
    assert.equal(body.code, "invalid_task");
    assert.ok(body.message.length <= MAX_TASK_ERROR_MESSAGE_CHARS);
  }
  assert.equal(calls.length, proxiedCount, "invalid patches must never be proxied");

  const oversized = JSON.stringify({ status: "ready", padding: "x".repeat(MAX_TASK_PATCH_BODY_BYTES + 100) });
  const tooLarge = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: oversized,
    }),
    params: DETAIL_PARAMS,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).code, "body_too_large");
  assert.equal(calls.length, proxiedCount);

  const invalidId = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/bad`, {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ status: "ready" }),
    }),
    params: { chatId: CHAT_ID, taskId: "bad" },
  });
  assert.equal(invalidId.status, 400);
  assert.equal((await invalidId.json()).code, "invalid_task_id");
  const invalidChat = await taskRoute.PATCH({
    request: new Request("http://localhost/api/tasks/bad/bad", {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ status: "ready" }),
    }),
    params: { chatId: "../escape", taskId: TASK_ID },
  });
  assert.equal(invalidChat.status, 400);
  assert.equal((await invalidChat.json()).code, "invalid_chat_id");
  assert.equal(calls.length, proxiedCount);
});

test("chat task BFF rejects cross-origin requests with a typed JSON error", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ tasks: [] }));
  const listRequest = (headers) => tasksRoute.GET({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}`, { headers }),
    params: LIST_PARAMS,
  });
  const crossOriginList = await listRequest({ ...AUTH_HEADERS, origin: "https://evil.example" });
  assert.equal(crossOriginList.status, 403);
  assert.equal((await crossOriginList.json()).code, "forbidden_origin");

  const crossSitePatch = await taskRoute.PATCH({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
      method: "PATCH",
      headers: {
        ...AUTH_HEADERS,
        origin: "http://localhost",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ status: "ready" }),
    }),
    params: DETAIL_PARAMS,
  });
  assert.equal(crossSitePatch.status, 403);
  assert.equal((await crossSitePatch.json()).code, "forbidden_origin");

  const nullOrigin = await listRequest({ ...AUTH_HEADERS, origin: "null" });
  assert.equal(nullOrigin.status, 403);
  assert.equal((await nullOrigin.json()).code, "forbidden_origin");

  const malformedOrigin = await listRequest({ ...AUTH_HEADERS, origin: "not a url" });
  assert.equal(malformedOrigin.status, 403);
  assert.equal((await malformedOrigin.json()).code, "forbidden_origin");
  assert.equal(calls.length, 0);

  const sameOriginWithoutHost = await listRequest({
    ...AUTH_HEADERS,
    origin: "http://localhost",
    "sec-fetch-site": "same-origin",
  });
  assert.equal(sameOriginWithoutHost.status, 200);
  assert.equal(calls.length, 1);

  const astroLikeUrl = `http://localhost:7777/api/tasks/${CHAT_ID}`;
  const sameOriginWithHost = await tasksRoute.GET({
    request: new Request(astroLikeUrl, {
      headers: {
        ...AUTH_HEADERS,
        host: "127.0.0.1:4321",
        origin: "http://127.0.0.1:4321",
        "sec-fetch-site": "same-origin",
      },
    }),
    params: LIST_PARAMS,
  });
  assert.equal(sameOriginWithHost.status, 200);
  assert.equal(calls.length, 2);

  const sameOriginPatchWithHost = await taskRoute.PATCH({
    request: new Request(`http://localhost:7777/api/tasks/${CHAT_ID}/${TASK_ID}`, {
      method: "PATCH",
      headers: {
        ...AUTH_HEADERS,
        host: "127.0.0.1:4321",
        origin: "http://127.0.0.1:4321",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ status: "ready" }),
    }),
    params: DETAIL_PARAMS,
  });
  assert.equal(sameOriginPatchWithHost.status, 200);
  assert.equal(calls.length, 3);

  const defaultHttpsPort = await tasksRoute.GET({
    request: new Request(astroLikeUrl, {
      headers: {
        ...AUTH_HEADERS,
        host: "Tasks.Example.Test:443",
        origin: "https://tasks.example.test",
      },
    }),
    params: LIST_PARAMS,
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
      params: LIST_PARAMS,
    });
    assert.equal(response.status, 403, label);
    assert.equal((await response.json()).code, "forbidden_origin", label);
  }
  assert.equal(calls.length, 4);
});

test("chat task BFF bounds and sanitizes upstream errors without leaking engine tokens", async (t) => {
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
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, {
      method: "PATCH",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ status: "ready" }),
    }),
    params: DETAIL_PARAMS,
  });
  assert.equal(frozen.status, 409);
  assert.equal(frozen.headers.get("cache-control"), "no-store");
  assert.deepEqual(await frozen.json(), {
    code: "task_brief_frozen",
    message: "Task brief fields are frozen after draft: title",
  });

  mode = "huge";
  const huge = await taskRoute.GET({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}/${TASK_ID}`, { headers: AUTH_HEADERS }),
    params: DETAIL_PARAMS,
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
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}`, { headers: AUTH_HEADERS }),
    params: LIST_PARAMS,
  });
  assert.equal(nonJson.status, 502);
  const nonJsonText = await nonJson.text();
  assert.ok(nonJsonText.length < 512);
  const nonJsonBody = JSON.parse(nonJsonText);
  assert.equal(nonJsonBody.code, "engine_error");
  assert.equal(nonJsonText.includes("<html>"), false);

  mode = "network";
  const unavailable = await tasksRoute.GET({
    request: new Request(`http://localhost/api/tasks/${CHAT_ID}`, { headers: AUTH_HEADERS }),
    params: LIST_PARAMS,
  });
  assert.equal(unavailable.status, 502);
  const unavailableText = await unavailable.text();
  assert.equal(unavailableText.includes("secret-engine-detail"), false);
  assert.equal(unavailableText.includes(ENGINE_TOKEN), false);
  const unavailableBody = JSON.parse(unavailableText);
  assert.equal(unavailableBody.code, "engine_unavailable");
  assert.ok(calls.length >= 3);
});
