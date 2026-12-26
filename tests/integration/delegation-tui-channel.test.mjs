import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { resolveRuntimePaths, rotateDelegationCredential } from "../../dist/infrastructure/runtime-config.js";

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

function tuiContext(sessionId, mode = "tui") {
  return { sessionManager: { getSessionId: () => sessionId }, mode };
}

function resultFor(body) {
  if (body.role === "reviewer") {
    return {
      runId: "run-review",
      role: "reviewer",
      directory: body.directory,
      baseSha: "abc1234",
      artifactDirectory: "/tmp/agent-runs/run-review",
      output: "VERDICT: APPROVE\nSCOPE: OK\n\n## Findings\nNone.\n\n## Notes\nNone.\n",
      review: {
        verdict: "APPROVE",
        parseStatus: "valid",
        verdictLine: "VERDICT: APPROVE",
        scope: "ok",
        findings: [],
        notes: [],
        action: "approved",
        escalationReason: null,
        question: null,
      },
    };
  }
  return {
    runId: "run-build",
    role: "developer",
    directory: body.directory,
    baseSha: "abc1234",
    artifactDirectory: "/tmp/agent-runs/run-build",
    output: "implemented and verified\n",
    review: null,
  };
}

test("terminal Pi sessions delegate with the local operator credential and session identity", { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-tui-channel-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });

  let expectedToken = "";
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = request.method === "POST" ? await readBody(request) : {};
    requests.push({ authorization: request.headers.authorization, body });
    if (request.url !== "/v1/delegations") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "not_found", message: "Not found" }));
      return;
    }
    if (request.headers.authorization !== `Bearer ${expectedToken}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthorized", message: "Delegation credential is invalid or unknown; start the engine and run pi-kit doctor" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
    response.write(`${JSON.stringify({ type: "progress", message: `${body.role} started` })}\n`);
    response.write(`${JSON.stringify({
      type: "progress",
      message: `${body.role} running`,
      kind: "periodic",
      elapsedMs: 42,
    })}\n`);
    response.end(`${JSON.stringify({ type: "result", result: resultFor(body) })}\n`);
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  let serverClosed = false;
  const closeServer = async () => {
    if (serverClosed) return;
    serverClosed = true;
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  };
  t.after(closeServer);

  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PI_KIT_DELEGATION_URL", undefined);
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", undefined);

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  await assert.rejects(
    () => tools.get("developer").execute(
      "call-missing",
      { directory: "/projects/demo", task: "Implement it." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /Local delegation channel is not available.*pi-kit start.*pi-kit doctor/s,
  );

  expectedToken = rotateDelegationCredential(paths, url);

  const progressUpdates = [];
  const build = await tools.get("developer").execute(
    "call-build",
    { directory: "/projects/demo", task: "Implement it." },
    undefined,
    (update) => progressUpdates.push(update),
    tuiContext("tui-session-1"),
  );
  assert.match(build.content[0].text, /developer completed/);
  assert.deepEqual(
    progressUpdates.map((update) => update.details.progress),
    ["developer started", "developer running"],
    "optional progress fields must remain compatible with the message-only shape",
  );
  assert.deepEqual(requests[0], {
    authorization: `Bearer ${expectedToken}`,
    body: {
      role: "developer",
      directory: "/projects/demo",
      task: "Implement it.",
      sessionId: "tui-session-1",
      sessionMode: "tui",
    },
  });

  const review = await tools.get("reviewer").execute(
    "call-review",
    { directory: "/projects/demo", task: "Implement it.", baseSha: "abc1234" },
    undefined,
    undefined,
    tuiContext("tui-session-2"),
  );
  assert.match(review.content[0].text, /reviewer completed/);
  assert.equal(requests[1].authorization, `Bearer ${expectedToken}`);
  assert.equal(requests[1].body.sessionId, "tui-session-2");
  assert.equal(requests[1].body.sessionMode, "tui");
  assert.equal(requests[1].body.baseSha, "abc1234");

  const previousToken = expectedToken;
  expectedToken = rotateDelegationCredential(paths, url);
  assert.notEqual(expectedToken, previousToken);
  await tools.get("developer").execute(
    "call-rotated",
    { directory: "/projects/demo", task: "After rotation.", baseSha: "def5678" },
    undefined,
    undefined,
    tuiContext("tui-session-1"),
  );
  assert.equal(requests[2].authorization, `Bearer ${expectedToken}`, "credential is re-read on every call");
  assert.equal(requests[2].body.baseSha, "def5678");

  chmodSync(paths.delegationCredentialFile, 0o644);
  await assert.rejects(
    () => tools.get("reviewer").execute(
      "call-insecure",
      { directory: "/projects/demo", task: "Implement it." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /permissions are too broad/,
  );
  chmodSync(paths.delegationCredentialFile, 0o600);

  chmodSync(paths.runDirectory, 0o755);
  await assert.rejects(
    () => tools.get("reviewer").execute(
      "call-insecure-dir",
      { directory: "/projects/demo", task: "Implement it." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /permissions are too broad/,
  );
  chmodSync(paths.runDirectory, 0o700);

  const validToken = expectedToken;
  expectedToken = "f".repeat(64);
  rotateDelegationCredential(paths, url);
  await assert.rejects(
    () => tools.get("developer").execute(
      "call-rejected",
      { directory: "/projects/demo", task: "Rejected." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /Delegation credential is invalid or unknown/,
  );
  expectedToken = validToken;

  await closeServer();
  rotateDelegationCredential(paths, url);
  await assert.rejects(
    () => tools.get("developer").execute(
      "call-unreachable",
      { directory: "/projects/demo", task: "Unreachable." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /pi-kit engine is not reachable.*pi-kit start.*pi-kit doctor/s,
  );
});

test("partial delegation environment is rejected from configuration captured at load", { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-tui-partial-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PI_KIT_DELEGATION_URL", "http://127.0.0.1:1");
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", undefined);
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  await assert.rejects(
    () => tools.get("developer").execute(
      "call-partial-env",
      { directory: "/projects/demo", task: "Partial env." },
      undefined,
      undefined,
      tuiContext("tui-session-1"),
    ),
    /Delegation channel is not configured/,
  );
});
