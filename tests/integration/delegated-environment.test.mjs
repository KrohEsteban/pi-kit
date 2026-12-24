import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const HARNESS_KEYS = [
  "PI_KIT_DEVELOPER_MODE",
  "PI_KIT_DELEGATION_CWD",
  "PI_KIT_REVIEWER_MODE",
  "PI_KIT_DREAM_MODE",
  "PI_KIT_ENGINE_PID",
  "PI_KIT_CHAT_ID",
  "PI_KIT_DELEGATION_URL",
  "PI_KIT_DELEGATION_TOKEN",
];
const SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
];

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function assertNoHarnessOrSecrets(env, label) {
  for (const key of new Set([...HARNESS_KEYS, ...SECRET_KEYS])) {
    assert.ok(!(key in env), `${label} must not expose ${key}`);
  }
}

test("extension captures harness config, scrubs process.env, and keeps guard/delegation working", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegated-env-"));
  const workspace = join(root, "workspace");
  const home = join(root, "state");
  const outside = join(root, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({ authorization: request.headers.authorization, body });
    if (request.headers.authorization !== "Bearer chat-token") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthorized", message: "Unauthorized" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
    response.write(`${JSON.stringify({ type: "progress", message: "developer started" })}\n`);
    const result = {
      runId: "run-env-1",
      role: "developer",
      directory: workspace,
      baseSha: "abc1234",
      artifactDirectory: join(home, "agent-runs", "run-env-1"),
      output: "implemented with captured delegation channel\n",
      review: null,
    };
    response.end(`${JSON.stringify({ type: "result", result })}\n`);
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });

  setEnv(t, "HOME", root);
  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PI_KIT_DEVELOPER_MODE", "1");
  setEnv(t, "PI_KIT_DELEGATION_CWD", workspace);
  setEnv(t, "PI_KIT_REVIEWER_MODE", "1");
  setEnv(t, "PI_KIT_DREAM_MODE", "1");
  setEnv(t, "PI_KIT_ENGINE_PID", "424242");
  setEnv(t, "PI_KIT_CHAT_ID", "chat-1");
  setEnv(t, "PI_KIT_DELEGATION_URL", url);
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", "chat-token");
  setEnv(t, "PI_KIT_ENGINE_TOKEN", "engine-secret");
  setEnv(t, "PI_KIT_WEB_TOKEN", "web-secret");
  setEnv(t, "SEARXNG_SECRET", "search-secret");
  setEnv(t, "CLOUDFLARED_TOKEN", "cloudflare-secret");

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const handlers = new Map();
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (name, handler) => {
      handlers.set(name, handler);
      return () => {};
    },
  });

  assertNoHarnessOrSecrets(process.env, "Pi child process.env");
  assert.equal(process.env.PI_KIT_HOME, home, "non-harness settings stay available");
  assert.equal(process.env.HOME, root);
  assert.ok(handlers.has("tool_call"), "captured developer guard must still register");

  const guard = handlers.get("tool_call");
  assert.equal(guard({ toolName: "write", input: { path: "new.txt" } }), undefined);
  assert.equal(guard({ toolName: "write", input: { path: join(outside, "evil.txt") } }).block, true);
  assert.equal(guard({ toolName: "bash", input: { command: "git commit -m x" } }).block, true);
  assert.equal(guard({ toolName: "bash", input: { command: "npm test" } }), undefined);

  const nested = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(process.env))"],
    { env: process.env, encoding: "utf8" },
  );
  assert.equal(nested.status, 0, nested.stderr);
  const nestedEnv = JSON.parse(nested.stdout);
  assertNoHarnessOrSecrets(nestedEnv, "nested bash/test subprocess env");
  assert.equal(nestedEnv.PI_KIT_HOME, home);
  assert.equal(typeof nestedEnv.PATH, "string");

  const result = await tools.get("developer").execute(
    "call-captured",
    { directory: workspace, task: "Use the captured channel." },
  );
  assert.match(result.content[0].text, /developer completed/);
  assert.match(result.content[0].text, /implemented with captured delegation channel/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, "Bearer chat-token");
  assert.equal(requests[0].body.role, "developer");
});
