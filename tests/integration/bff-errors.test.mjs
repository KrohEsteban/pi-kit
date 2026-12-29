import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const apiRoute = await jiti.import(resolve("web/lib/api-route.ts"));
const promptRoute = await jiti.import(resolve("web/pages/api/sessions/[id]/prompt.ts"));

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
    calls.push({ url: String(url), init });
    return handler(requestUrl, init);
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

function apiRouteFiles(directory = resolve("web/pages/api")) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...apiRouteFiles(path));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

test("every /api BFF route wraps its handlers with the shared JSON error wrapper", () => {
  const files = apiRouteFiles();
  assert.ok(files.length >= 20);
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /import \{[^}]*withApiErrors[^}]*\} from "[^"]*lib\/api-route"/, file);
    assert.match(source, /export const (?:GET|POST|PATCH|DELETE): APIRoute = withApiErrors\(/, file);
  }
});

test("withApiErrors converts unexpected exceptions to JSON internal_error without leaking details", async () => {
  const logged = [];
  const previousError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const handler = apiRoute.withApiErrors(async () => {
      throw new Error(`secret ${ENGINE_TOKEN} Bearer abcdef123456 <html>boom</html>`);
    });
    const response = await handler({ request: new Request("http://localhost/api/boom") });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type"), /application\/json/);
    const payload = await response.json();
    assert.equal(payload.code, "internal_error");
    assert.equal(typeof payload.message, "string");
    assert.equal(typeof payload.request_id, "string");
    assert.ok(payload.request_id.length > 0);
    assert.equal(JSON.stringify(payload).includes(ENGINE_TOKEN), false);
    assert.equal(JSON.stringify(payload).includes("<html>"), false);
    assert.ok(logged.length >= 1);
    const record = JSON.parse(logged.at(-1));
    assert.equal(record.code, "internal_error");
    assert.equal(record.request_id, payload.request_id);
    assert.equal(record.error.name, "Error");
    assert.match(record.error.message, /boom/);
    assert.match(record.error.stack, /boom/);
    assert.match(record.error.message, /\[redacted\]/);
    const serialized = logged.join("\n");
    assert.equal(serialized.includes(ENGINE_TOKEN), false);
    assert.equal(serialized.includes("abcdef123456"), false);
  } finally {
    console.error = previousError;
  }
});

test("withApiErrors preserves existing responses and typed engine error passthrough", async (t) => {
  const redirect = new Response(null, { status: 303, headers: { location: "/login" } });
  const redirectHandler = apiRoute.withApiErrors(async () => redirect);
  assert.equal(await redirectHandler({ request: new Request("http://localhost/api/redirect") }), redirect);

  const calls = withStubEnvironment(t, () => Response.json(
    { code: "chat_busy", message: "This chat already has an active run", request_id: "engine-req-1" },
    { status: 409 },
  ));
  const response = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ text: "hello" }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    code: "chat_busy",
    message: "This chat already has an active run",
    request_id: "engine-req-1",
  });
  assert.equal(calls.length, 1);

  const unauthorized = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { code: "unauthorized", message: "Unauthorized" });

  const invalid = await promptRoute.POST({
    request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
      method: "POST",
      headers: AUTH_HEADERS,
      body: "[]",
    }),
    params: { id: SESSION_ID },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    code: "invalid_json",
    message: "Request body must be a JSON object",
  });
});

test("a route-level unexpected failure returns JSON internal_error with request_id", async (t) => {
  withStubEnvironment(t, () => Response.json({ accepted: true }, { status: 202 }));
  const logged = [];
  const previousError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("body stream failed"));
      },
    });
    const response = await promptRoute.POST({
      request: new Request(`http://localhost/api/sessions/${SESSION_ID}/prompt`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body,
        duplex: "half",
      }),
      params: { id: SESSION_ID },
    });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await response.json();
    assert.equal(payload.code, "internal_error");
    assert.equal(typeof payload.request_id, "string");
    assert.ok(payload.request_id.length > 0);
    assert.equal(JSON.stringify(payload).includes("body stream failed"), false);
    assert.ok(logged.some((line) => line.includes("internal_error")));
    const record = JSON.parse(logged.at(-1));
    assert.equal(record.request_id, payload.request_id);
    assert.match(record.error.message, /body stream failed/);
  } finally {
    console.error = previousError;
  }
});
