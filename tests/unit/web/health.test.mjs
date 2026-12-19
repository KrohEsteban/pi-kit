import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { GET: healthz } = await jiti.import(resolve("web/pages/healthz.ts"));
const { GET: readyz } = await jiti.import(resolve("web/pages/readyz.ts"));

function withEnvironment(t, env) {
  const previous = {
    url: process.env.PI_KIT_ENGINE_URL,
    token: process.env.PI_KIT_ENGINE_TOKEN,
    fetch: globalThis.fetch,
  };
  if (env.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
  else process.env.PI_KIT_ENGINE_URL = env.url;
  if (env.token === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
  else process.env.PI_KIT_ENGINE_TOKEN = env.token;
  t.after(() => {
    if (previous.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
    else process.env.PI_KIT_ENGINE_URL = previous.url;
    if (previous.token === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
    else process.env.PI_KIT_ENGINE_TOKEN = previous.token;
    globalThis.fetch = previous.fetch;
  });
}

test("healthz reports liveness without calling the engine", async (t) => {
  withEnvironment(t, { url: "http://127.0.0.1:1", token: "unit-token" });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("engine must not be called");
  };

  const response = await healthz({} /* context is unused */);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls, 0);
});

test("readyz reports engine up and sends the bearer token with a timeout signal", async (t) => {
  withEnvironment(t, { url: "http://engine.test:8787/", token: "unit-token" });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ ok: true }, { status: 200 });
  };

  const response = await readyz({});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, engine: "up" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/healthz");
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer unit-token");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("readyz reports engine down on network failure without leaking engine details", async (t) => {
  withEnvironment(t, { url: "http://engine.test:8787", token: "unit-token" });
  globalThis.fetch = async () => {
    throw new Error("connect ECONNREFUSED secret-engine-detail");
  };

  const response = await readyz({});
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), { ok: false, engine: "down" });
  assert.doesNotMatch(text, /secret-engine-detail|engine_unavailable|request_id|unit-token/);
});

test("readyz reports engine down when the engine health check is not ok", async (t) => {
  withEnvironment(t, { url: "http://engine.test:8787", token: "unit-token" });
  globalThis.fetch = async () => Response.json(
    { code: "engine_unavailable", message: "sensitive engine body", request_id: "req-123" },
    { status: 503 },
  );

  const response = await readyz({});
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), { ok: false, engine: "down" });
  assert.doesNotMatch(text, /sensitive engine body|engine_unavailable|req-123|unit-token/);
});
