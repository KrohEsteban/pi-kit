import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function waitFor(check, description) {
  const deadline = Date.now() + 10_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function loadExtensionTools(t, serverUrl) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-delegation-transport-"));
  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PI_KIT_DELEGATION_URL", serverUrl);
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", "chat-token");
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return tools;
}

test("delegation client ignores Pi's global fetch HTTP idle timeout", { timeout: 30_000 }, async (t) => {
  let hangResponse;
  let resolveHangClosed;
  const hangClosed = new Promise((resolvePromise) => { resolveHangClosed = resolvePromise; });
  const server = createServer(async (request, response) => {
    const body = request.method === "POST" ? await readBody(request) : {};
    if (body.task === "hang") {
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      response.write(`${JSON.stringify({ type: "progress", message: "developer started" })}\n`);
      hangResponse = response;
      response.on("close", () => resolveHangClosed());
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
    response.write(`${JSON.stringify({ type: "progress", message: "developer started" })}\n`);
    setTimeout(() => {
      const result = {
        runId: "run-slow",
        role: "developer",
        mode: "plan",
        directory: "/projects/demo",
        baseSha: "abc1234",
        artifactDirectory: "/tmp/agent-runs/run-slow",
        output: "# Slow Plan\n",
        review: null,
      };
      response.write(`${JSON.stringify({ type: "result", result })}\n`);
      response.end();
    }, 180);
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    throw new Error("simulated Pi global fetch idle timeout");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const tools = await loadExtensionTools(t, url);
  const started = Date.now();
  const plan = await tools.get("developer").execute(
    "call-slow",
    { directory: "/projects/demo", mode: "plan", task: "slow" },
  );
  const elapsed = Date.now() - started;
  assert.equal(fetchCalls, 0, "delegation must not use Pi's global fetch dispatcher");
  assert.ok(elapsed >= 150, `expected delayed response, took ${elapsed}ms`);
  assert.match(plan.content[0].text, /developer \(plan\) completed/);
  assert.match(plan.content[0].text, /# Slow Plan/);

  const controller = new AbortController();
  let progressSeen;
  const sawProgress = new Promise((resolvePromise) => { progressSeen = resolvePromise; });
  const pending = tools.get("developer").execute(
    "call-hang",
    { directory: "/projects/demo", mode: "plan", task: "hang" },
    controller.signal,
    () => progressSeen(),
  );
  await sawProgress;
  assert.ok(hangResponse !== undefined);
  controller.abort();
  await assert.rejects(() => pending, /aborted/i);
  await Promise.race([
    hangClosed,
    new Promise((_, rejectPromise) => setTimeout(() => rejectPromise(new Error("server response did not close")), 2_000)),
  ]);
  assert.equal(fetchCalls, 0);
});

test("NDJSON stream errors preserve the engine error code in the thrown tool error", { timeout: 30_000 }, async (t) => {
  const server = createServer(async (request, response) => {
    const body = request.method === "POST" ? await readBody(request) : {};
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
    if (body.task === "missing base") {
      response.write(`${JSON.stringify({
        type: "error",
        code: "delegation_base_required",
        message: "No base commit is recorded for this reviewer task.",
      })}\n`);
    } else {
      response.write(`${JSON.stringify({ type: "error", message: "plain stream failure" })}\n`);
    }
    response.end();
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });
  const tools = await loadExtensionTools(t, url);
  await assert.rejects(
    () => tools.get("reviewer").execute(
      "call-missing-base",
      { directory: "/projects/demo", task: "missing base", plan: "# Plan" },
    ),
    (error) => {
      assert.equal(error.code, "delegation_base_required");
      assert.match(error.message, /delegation_base_required/);
      assert.match(error.message, /No base commit is recorded/);
      return true;
    },
  );
  await assert.rejects(
    () => tools.get("developer").execute(
      "call-plain",
      { directory: "/projects/demo", mode: "plan", task: "plain failure" },
    ),
    (error) => {
      assert.equal(error.code, undefined);
      assert.equal(error.message, "plain stream failure");
      return true;
    },
  );
});

test("HTTP non-2xx engine errors preserve the error code in the thrown tool error", { timeout: 30_000 }, async (t) => {
  const failures = {
    invalid_base_sha: {
      code: "invalid_base_sha",
      message: "baseSha must be a hexadecimal git revision",
    },
    plan_required: {
      code: "plan_required",
      message: "developer build requires the approved plan in plan",
    },
    invalid_directory: {
      code: "invalid_directory",
      message: "Delegation target must be an existing directory: /projects/missing",
    },
  };
  const server = createServer(async (request, response) => {
    const body = request.method === "POST" ? await readBody(request) : {};
    const failure = failures[body.task] ?? { code: "unexpected", message: "unexpected failure" };
    response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(failure));
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });
  const tools = await loadExtensionTools(t, url);
  for (const [task, failure] of Object.entries(failures)) {
    await assert.rejects(
      () => tools.get("developer").execute(
        `call-${task}`,
        {
          directory: "/projects/demo",
          mode: task === "plan_required" ? "build" : "plan",
          task,
          ...(task === "invalid_base_sha" ? { baseSha: "not-a-sha" } : {}),
        },
      ),
      (error) => {
        assert.equal(error.code, failure.code);
        assert.equal(error.message, `${failure.code}: ${failure.message}`);
        return true;
      },
    );
  }
});

test("errors thrown by the progress callback reject the tool instead of crashing", { timeout: 30_000 }, async (t) => {
  let responseClosed;
  const closed = new Promise((resolvePromise) => { responseClosed = resolvePromise; });
  const server = createServer(async (request, response) => {
    await readBody(request);
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
    response.write(`${JSON.stringify({ type: "progress", message: "started" })}\n`);
    response.on("close", () => responseClosed());
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });
  const tools = await loadExtensionTools(t, url);
  await assert.rejects(
    () => tools.get("developer").execute(
      "call-throw",
      { directory: "/projects/demo", mode: "plan", task: "slow" },
      undefined,
      () => { throw new Error("onUpdate failed"); },
    ),
    /onUpdate failed/,
  );
  await Promise.race([
    closed,
    new Promise((_, rejectPromise) => setTimeout(() => rejectPromise(new Error("server response did not close")), 2_000)),
  ]);
});
