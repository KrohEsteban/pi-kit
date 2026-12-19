import assert from "node:assert/strict";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { GET: healthz } = await jiti.import(resolve("web/pages/healthz.ts"));
const { GET: readyz } = await jiti.import(resolve("web/pages/readyz.ts"));

async function listen(server, port = 0) {
  await new Promise((resolvePromise) => server.listen(port, "127.0.0.1", resolvePromise));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolvePromise) => server.close(resolvePromise));
}

test("web health separates liveness from engine readiness and recovers", { timeout: 30_000 }, async (t) => {
  const requests = [];
  let server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: "not_found" }));
  });
  const port = await listen(server);

  const previous = {
    url: process.env.PI_KIT_ENGINE_URL,
    token: process.env.PI_KIT_ENGINE_TOKEN,
  };
  process.env.PI_KIT_ENGINE_URL = `http://127.0.0.1:${port}`;
  process.env.PI_KIT_ENGINE_TOKEN = "integration-engine-token";
  t.after(async () => {
    if (previous.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
    else process.env.PI_KIT_ENGINE_URL = previous.url;
    if (previous.token === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
    else process.env.PI_KIT_ENGINE_TOKEN = previous.token;
    if (server.listening) await close(server);
  });

  const liveness = await healthz({});
  assert.equal(liveness.status, 200);
  assert.equal(liveness.headers.get("cache-control"), "no-store");
  assert.deepEqual(await liveness.json(), { ok: true });
  assert.equal(requests.length, 0, "liveness must not call the engine");

  const ready = await readyz({});
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ready.json(), { ok: true, engine: "up" });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    method: "GET",
    url: "/healthz",
    authorization: "Bearer integration-engine-token",
  });

  await close(server);
  server = createServer();

  const livenessDown = await healthz({});
  assert.equal(livenessDown.status, 200);
  assert.equal(livenessDown.headers.get("cache-control"), "no-store");
  assert.deepEqual(await livenessDown.json(), { ok: true });

  const readyDown = await readyz({});
  assert.equal(readyDown.status, 503);
  assert.equal(readyDown.headers.get("cache-control"), "no-store");
  assert.deepEqual(await readyDown.json(), { ok: false, engine: "down" });
  assert.equal(requests.length, 1, "liveness check made no additional engine calls");

  server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  await listen(server, port);

  const readyRecovered = await readyz({});
  assert.equal(readyRecovered.status, 200);
  assert.deepEqual(await readyRecovered.json(), { ok: true, engine: "up" });
});
