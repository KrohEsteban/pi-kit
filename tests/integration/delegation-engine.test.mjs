import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function setupContext(t, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegation-engine-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const counterDir = join(root, "counters");
  const envLog = join(root, "pi-env.jsonl");
  const argsLog = join(root, "pi-args.jsonl");
  const history = join(root, "history.json");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(counterDir, { recursive: true });
  writeFileSync(envLog, "");
  writeFileSync(argsLog, "");

  git(root, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  git(project, ["remote", "add", "origin", remote]);
  const initialSha = git(project, ["rev-parse", "HEAD"]);

  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const port = 20_300 + Math.floor(Math.random() * 300);
  const token = "e".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const context = {
    root,
    home,
    project,
    remote,
    bin,
    paths: { agentRunsDirectory: join(home, "agent-runs") },
    port,
    token,
    baseUrl,
    initialSha,
    envLog,
    argsLog,
    stderr: "",
    engine: null,
  };
  context.start = async () => {
    context.stderr = "";
    const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        PI_KIT_HOME: home,
        PI_KIT_ENGINE_BIND: "127.0.0.1",
        PI_KIT_ENGINE_PORT: String(port),
        PI_KIT_ENGINE_TOKEN: token,
        FAKE_PI_HISTORY: history,
        FAKE_PI_ENV_LOG: envLog,
        FAKE_PI_ARGS_APPEND: argsLog,
        FAKE_COUNTER_DIR: counterDir,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.on("data", (chunk) => { context.stderr += chunk.toString("utf8"); });
    context.engine = child;
    await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  };
  t.after(async () => {
    if (context.engine !== null) await stopEngine(context.engine);
    for (const key of ["FAKE_DELEGATE_HANG", "FAKE_DELEGATE_PID_FILE"]) delete process.env[key];
    rmSync(root, { recursive: true, force: true });
  });
  return context;
}

async function chatDelegationChannel(context) {
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const created = await (await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" })).json();
  const chatId = created.session.id;
  const prompt = await fetch(`${context.baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(prompt.status, 202);
  const snapshot = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${chatId}`, { headers });
    const body = await response.json();
    return body.messages.some((message) => message.role === "assistant") ? body : null;
  }, "chat response");
  assert.ok(snapshot);
  const entries = readFileSync(context.envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const chatEntry = entries.find((entry) => entry.PI_KIT_CHAT_ID === chatId);
  assert.ok(chatEntry);
  assert.equal(typeof chatEntry.PI_KIT_DELEGATION_TOKEN, "string");
  return {
    chatId,
    headers,
    token: chatEntry.PI_KIT_DELEGATION_TOKEN,
    url: chatEntry.PI_KIT_DELEGATION_URL,
  };
}

function ndjson(text) {
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function slowJsonDelegationRequest(url, body, token, between) {
  const payload = JSON.stringify(body);
  const target = new URL(url);
  return new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest({
      host: target.hostname,
      port: target.port,
      method: "POST",
      path: `${target.pathname}${target.search}`,
      agent: false,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        expect: "100-continue",
        connection: "close",
      },
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { raw += chunk; });
      response.once("end", () => {
        resolvePromise({
          status: response.statusCode,
          body: raw.length === 0 ? null : JSON.parse(raw),
        });
      });
      response.once("error", rejectPromise);
    });
    request.once("error", rejectPromise);
    request.once("continue", () => {
      Promise.resolve()
        .then(between)
        .then(() => { request.end(payload); }, (error) => {
          request.destroy();
          rejectPromise(error);
        });
    });
    request.flushHeaders();
  });
}

test("engine backs authenticated streaming delegation and artifacts", { timeout: 60_000 }, async (t) => {
  const context = setupContext(t);
  await context.start();
  const channel = await chatDelegationChannel(context);
  assert.equal(channel.url, context.baseUrl);

  const unauthorized = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${context.token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unauthorized.status, 401);

  const invalid = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({ role: "developer", directory: join(context.root, "missing"), task: "x" }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_directory");

  for (const [field, value, code] of [
    ["mode", "plan", "invalid_delegation_mode"],
    ["plan", "# plan", "invalid_plan"],
  ]) {
    const retired = await fetch(`${context.baseUrl}/v1/delegations`, {
      method: "POST",
      headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        role: "developer",
        directory: context.project,
        task: "Retired field must be rejected.",
        [field]: value,
      }),
    });
    assert.equal(retired.status, 400, `${field} must be rejected`);
    assert.equal((await retired.json()).code, code);
  }

  const planResponse = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Build the delegated feature.",
    }),
  });
  assert.equal(planResponse.status, 200);
  assert.match(planResponse.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const planRecords = ndjson(await planResponse.text());
  const progress = planRecords.find((record) => record.type === "progress");
  assert.ok(progress);
  assert.equal(progress.kind, "start");
  assert.equal(typeof progress.elapsedMs, "number");
  assert.match(progress.message, /developer started/);
  const progressRecords = planRecords.filter((record) => record.type === "progress");
  assert.equal(progressRecords.at(-1).kind, "end");
  assert.match(progressRecords.at(-1).message, /developer finished/);
  const planResult = planRecords.find((record) => record.type === "result").result;
  assert.equal(planResult.role, "developer");
  assert.equal(planResult.baseSha, context.initialSha);
  assert.match(planResult.output, /implemented delegated feature/);
  assert.ok(planResult.artifactDirectory.startsWith(join(context.home, "agent-runs")));
  assert.ok(existsSync(join(planResult.artifactDirectory, "meta.json")));

  const envEntries = readFileSync(context.envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(envEntries.length, 2);
  const delegatedEntry = envEntries[1];
  assert.ok(!("PI_KIT_DELEGATION_TOKEN" in delegatedEntry));
  assert.ok(!("PI_KIT_ENGINE_TOKEN" in delegatedEntry));
  assert.ok(!("PI_KIT_WEB_TOKEN" in delegatedEntry));

  const removedDelivery = await fetch(`${context.baseUrl}/v1/deliveries`, {
    method: "POST",
    headers: { authorization: `Bearer ${context.token}`, "content-type": "application/json" },
    body: JSON.stringify({ directory: context.project, title: "[FEAT] Removed endpoint" }),
  });
  assert.equal(removedDelivery.status, 404, "the /v1/deliveries endpoint is removed");

  const reviewResponse = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "reviewer",
      directory: context.project,
      task: "Build the delegated feature.",
    }),
  });
  assert.equal(reviewResponse.status, 200);
  const reviewResult = ndjson(await reviewResponse.text()).find((record) => record.type === "result").result;
  assert.equal(reviewResult.role, "reviewer");
  assert.equal(reviewResult.baseSha, context.initialSha);
  assert.match(reviewResult.output, /VERDICT: APPROVE/);
  assert.equal(reviewResult.review.action, "approved");
  assert.equal(reviewResult.review.verdict, "APPROVE");
  assert.equal(reviewResult.review.question, null);

  const chatHeaders = { authorization: `Bearer ${channel.token}` };
  const tasksResponse = await fetch(`${context.baseUrl}/v1/tasks/${channel.chatId}`, {
    headers: chatHeaders,
  });
  assert.equal(tasksResponse.status, 200);
  assert.deepEqual(await tasksResponse.json(), { tasks: [] });
  const crossChatTasks = await fetch(`${context.baseUrl}/v1/tasks/other-chat`, {
    headers: chatHeaders,
  });
  assert.equal(crossChatTasks.status, 403);
});

test("deleting a chat revokes its delegation token while live chats keep delegating", { timeout: 60_000 }, async (t) => {
  const context = setupContext(t);
  await context.start();
  const deleted = await chatDelegationChannel(context);
  const live = await chatDelegationChannel(context);

  const deletedResponse = await fetch(`${context.baseUrl}/v1/sessions/${deleted.chatId}`, {
    method: "DELETE",
    headers: deleted.headers,
  });
  assert.equal(deletedResponse.status, 200);
  assert.deepEqual(await deletedResponse.json(), { deleted: true, id: deleted.chatId });

  const rejected = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${deleted.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Retained token from a deleted chat must not start work.",
    }),
  });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).code, "unauthorized");

  const rejectedTasks = await fetch(`${context.baseUrl}/v1/tasks/${deleted.chatId}`, {
    headers: { authorization: `Bearer ${deleted.token}` },
  });
  assert.equal(rejectedTasks.status, 401);

  const accepted = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${live.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Live chat token keeps delegating after another chat is deleted.",
    }),
  });
  assert.equal(accepted.status, 200);
  const result = ndjson(await accepted.text()).find((record) => record.type === "result")?.result;
  assert.ok(result);
  assert.equal(result.role, "developer");
  assert.match(result.output, /implemented delegated feature/);
});

test("deleting a chat during a slow delegation body rejects without starting work and live chats keep delegating", { timeout: 45_000 }, async (t) => {
  const context = setupContext(t);
  await context.start();
  const deleted = await chatDelegationChannel(context);
  const live = await chatDelegationChannel(context);
  const argsBefore = readFileSync(context.argsLog, "utf8").trim().split("\n").filter(Boolean).length;

  const late = await slowJsonDelegationRequest(`${context.baseUrl}/v1/delegations`, {
    role: "developer",
    directory: context.project,
    task: "A slow body must not start after its chat is deleted.",
  }, deleted.token, async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${deleted.chatId}`, {
      method: "DELETE",
      headers: deleted.headers,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { deleted: true, id: deleted.chatId });
  });
  assert.equal(late.status, 404);
  assert.equal(late.body.code, "chat_not_found");

  const argsAfter = readFileSync(context.argsLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.equal(argsAfter, argsBefore, "deleted chat must not spawn a delegated child");
  assert.equal(
    existsSync(context.paths.agentRunsDirectory) ? readdirSync(context.paths.agentRunsDirectory).length : 0,
    0,
    "deleted chat must not create delegation artifacts",
  );

  const accepted = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${live.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Live chat keeps delegating after another chat is deleted during a slow body.",
    }),
  });
  assert.equal(accepted.status, 200);
  const result = ndjson(await accepted.text()).find((record) => record.type === "result")?.result;
  assert.ok(result);
  assert.equal(result.role, "developer");
  assert.match(result.output, /implemented delegated feature/);
});

test("deleting a chat cancels its active delegated child", { timeout: 45_000 }, async (t) => {
  const pidFile = join(tmpdir(), `pi-kit-delegate-delete-${Date.now()}-${Math.random()}.pid`);
  const context = setupContext(t, {
    FAKE_DELEGATE_HANG: "1",
    FAKE_DELEGATE_PID_FILE: pidFile,
  });
  await context.start();
  const channel = await chatDelegationChannel(context);

  const pending = fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Hang until the chat is deleted.",
    }),
  });
  await waitFor(() => existsSync(pidFile), "delegated child pid file");
  const delegatedPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(delegatedPid), true);

  const deleted = await fetch(`${context.baseUrl}/v1/sessions/${channel.chatId}`, {
    method: "DELETE",
    headers: channel.headers,
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: channel.chatId });
  const response = await pending;
  assert.equal(response.status, 200);
  const records = ndjson(await response.text());
  const errorRecord = records.find((record) => record.type === "error");
  assert.ok(errorRecord);
  assert.equal(errorRecord.code, "delegation_cancelled");
  await waitFor(() => !isAlive(delegatedPid), "delegated child exited after chat deletion");
  rmSync(pidFile, { force: true });
});

test("aborting the extension delegation transport cancels its child and releases the directory", { timeout: 45_000 }, async (t) => {
  const pidFile = join(tmpdir(), `pi-kit-delegate-client-abort-${Date.now()}-${Math.random()}.pid`);
  const context = setupContext(t, {
    FAKE_DELEGATE_HANG: "1",
    FAKE_DELEGATE_PID_FILE: pidFile,
  });
  await context.start();
  const channel = await chatDelegationChannel(context);

  const previousUrl = process.env.PI_KIT_DELEGATION_URL;
  const previousToken = process.env.PI_KIT_DELEGATION_TOKEN;
  process.env.PI_KIT_DELEGATION_URL = context.baseUrl;
  process.env.PI_KIT_DELEGATION_TOKEN = channel.token;
  t.after(() => {
    if (previousUrl === undefined) delete process.env.PI_KIT_DELEGATION_URL;
    else process.env.PI_KIT_DELEGATION_URL = previousUrl;
    if (previousToken === undefined) delete process.env.PI_KIT_DELEGATION_TOKEN;
    else process.env.PI_KIT_DELEGATION_TOKEN = previousToken;
  });
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  const controller = new AbortController();
  const pending = tools.get("developer").execute(
    "call-abort",
    { directory: context.project, task: "Hang until client abort." },
    controller.signal,
  );
  await waitFor(() => existsSync(pidFile), "delegated child pid file");
  const delegatedPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(delegatedPid), true);

  controller.abort();
  await assert.rejects(() => pending, /aborted/i);
  await waitFor(() => !isAlive(delegatedPid), "delegated child exited after client abort");
  assert.equal(tools.has("deliver"), false);
  rmSync(pidFile, { force: true });
});

test("client disconnect during NDJSON delegation cancels the child and keeps the engine healthy", { timeout: 45_000 }, async (t) => {
  const pidFile = join(tmpdir(), `pi-kit-delegate-disconnect-${Date.now()}-${Math.random()}.pid`);
  const context = setupContext(t, {
    FAKE_DELEGATE_HANG: "1",
    FAKE_DELEGATE_PID_FILE: pidFile,
  });
  t.after(() => rmSync(pidFile, { force: true }));
  await context.start();
  const channel = await chatDelegationChannel(context);

  const controller = new AbortController();
  const pending = fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Hang until the client disconnects mid-stream.",
    }),
    signal: controller.signal,
  });
  const response = await pending;
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  const firstRecord = JSON.parse(decoder.decode(firstChunk.value).trim().split("\n")[0]);
  assert.equal(firstRecord.type, "progress");

  await waitFor(() => existsSync(pidFile), "delegated child pid file");
  const delegatedPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(delegatedPid), true);

  controller.abort();
  await waitFor(() => !isAlive(delegatedPid), "delegated child exited after NDJSON client disconnect");
  assert.equal(context.engine.exitCode, null, "engine must stay alive after NDJSON client disconnect");
  assert.equal((await fetch(`${context.baseUrl}/healthz`)).status, 200);
  assert.doesNotMatch(context.stderr, /uncaught_exception|unhandled_rejection|Unhandled 'error' event/);
});

test("cancelling a chat cancels its active delegated child", { timeout: 45_000 }, async (t) => {
  const pidFile = join(tmpdir(), `pi-kit-delegate-cancel-${Date.now()}-${Math.random()}.pid`);
  const context = setupContext(t, {
    FAKE_DELEGATE_HANG: "1",
    FAKE_DELEGATE_PID_FILE: pidFile,
  });
  await context.start();
  const channel = await chatDelegationChannel(context);

  const pending = fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Hang until cancelled.",
    }),
  });
  await waitFor(() => existsSync(pidFile), "delegated child pid file");
  const delegatedPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(delegatedPid), true);

  const cancel = await fetch(`${context.baseUrl}/v1/sessions/${channel.chatId}/cancel`, {
    method: "POST",
    headers: channel.headers,
  });
  assert.equal(cancel.status, 200);
  const response = await pending;
  assert.equal(response.status, 200);
  const records = ndjson(await response.text());
  const errorRecord = records.find((record) => record.type === "error");
  assert.ok(errorRecord);
  assert.equal(errorRecord.code, "delegation_cancelled");
  await waitFor(() => !isAlive(delegatedPid), "delegated child exited after cancellation");
  rmSync(pidFile, { force: true });
});


test("local operator credential authorizes TUI sessions, validates identity and rotates on restart", { timeout: 60_000 }, async (t) => {
  const context = setupContext(t);
  await context.start();
  const credentialFile = join(context.home, "run", "delegation.json");
  assert.equal(statSync(join(context.home, "run")).mode & 0o777, 0o700);
  assert.equal(statSync(credentialFile).mode & 0o777, 0o600);
  const credential = JSON.parse(readFileSync(credentialFile, "utf8"));
  assert.equal(credential.url, context.baseUrl);

  const headers = (token) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
  const requestBody = (sessionId, extra = {}) => ({
    role: "developer",
    directory: context.project,
    task: "Build the TUI delegated feature.",
    sessionId,
    sessionMode: "tui",
    ...extra,
  });

  const invalid = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers("a".repeat(64)),
    body: JSON.stringify(requestBody("tui-session-1")),
  });
  assert.equal(invalid.status, 401);

  const missingSession = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(credential.token),
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Missing session id.",
    }),
  });
  assert.equal(missingSession.status, 400);
  assert.equal((await missingSession.json()).code, "invalid_session_id");

  const malformedSession = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(credential.token),
    body: JSON.stringify(requestBody("../escape")),
  });
  assert.equal(malformedSession.status, 400);
  assert.equal((await malformedSession.json()).code, "invalid_session_id");

  const badMode = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(credential.token),
    body: JSON.stringify(requestBody("tui-session-1", { sessionMode: "browser" })),
  });
  assert.equal(badMode.status, 400);
  assert.equal((await badMode.json()).code, "invalid_session_mode");

  const ok = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(credential.token),
    body: JSON.stringify(requestBody("tui-session-1")),
  });
  assert.equal(ok.status, 200);
  const records = ndjson(await ok.text());
  const result = records.find((record) => record.type === "result").result;
  assert.equal(result.role, "developer");
  assert.match(result.output, /implemented delegated feature/);
  const meta = JSON.parse(readFileSync(join(result.artifactDirectory, "meta.json"), "utf8"));
  assert.equal(meta.chatId, "tui-session-1");
  assert.equal(meta.origin, "tui");
  assert.equal(meta.status, "completed");

  await stopEngine(context.engine);
  context.engine = null;
  await context.start();
  const rotated = JSON.parse(readFileSync(credentialFile, "utf8"));
  assert.notEqual(rotated.token, credential.token);
  assert.equal(statSync(credentialFile).mode & 0o777, 0o600);

  const stale = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(credential.token),
    body: JSON.stringify(requestBody("tui-session-2")),
  });
  assert.equal(stale.status, 401);

  const fresh = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: headers(rotated.token),
    body: JSON.stringify(requestBody("tui-session-2")),
  });
  assert.equal(fresh.status, 200);
  const freshRecords = ndjson(await fresh.text());
  assert.equal(freshRecords.find((record) => record.type === "result").result.role, "developer");
});

test("local operator sessions share the per-directory lock and cancel independently", { timeout: 45_000 }, async (t) => {
  const pidLog = join(tmpdir(), `pi-kit-delegate-pid-log-${Date.now()}-${Math.random()}.log`);
  const context = setupContext(t, {
    FAKE_DELEGATE_HANG: "1",
    FAKE_DELEGATE_PID_LOG: pidLog,
  });
  t.after(() => rmSync(pidLog, { force: true }));
  await context.start();
  const secondProject = join(context.root, "project-b");
  mkdirSync(secondProject, { recursive: true });
  const credential = JSON.parse(readFileSync(join(context.home, "run", "delegation.json"), "utf8"));
  const auth = { authorization: `Bearer ${credential.token}`, "content-type": "application/json" };
  const body = (sessionId, directory) => JSON.stringify({
    role: "developer",
    directory,
    task: "Hang until cancelled.",
    sessionId,
    sessionMode: "tui",
  });
  const readPidList = () => {
    try {
      return readFileSync(pidLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };

  const controllerA = new AbortController();
  const pendingA = fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: auth,
    body: body("tui-a", context.project),
    signal: controllerA.signal,
  });
  await waitFor(() => readPidList().length === 1, "first delegated child pid");
  const [pidA] = readPidList();
  assert.equal(isAlive(pidA), true);

  const busy = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: auth,
    body: body("tui-b", context.project),
  });
  assert.equal(busy.status, 200);
  const busyRecords = ndjson(await busy.text());
  assert.equal(busyRecords.find((record) => record.type === "error").code, "delegation_busy");

  const controllerB = new AbortController();
  const pendingB = fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: auth,
    body: body("tui-b", secondProject),
    signal: controllerB.signal,
  });
  await waitFor(() => readPidList().length === 2, "second delegated child pid");
  const [, pidB] = readPidList();
  assert.equal(isAlive(pidB), true);

  controllerA.abort();
  try {
    await pendingA;
    assert.fail("expected aborted request");
  } catch (error) {
    assert.match(String(error), /abort/i);
  }
  await waitFor(() => !isAlive(pidA), "first delegated child exited");
  assert.equal(isAlive(pidB), true, "cancelling one session must not cancel another session");

  controllerB.abort();
  try {
    await pendingB;
    assert.fail("expected aborted request");
  } catch (error) {
    assert.match(String(error), /abort/i);
  }
  await waitFor(() => !isAlive(pidB), "second delegated child exited");
});


test("a failed engine start on an occupied port preserves the published credential", { timeout: 45_000 }, async (t) => {
  const context = setupContext(t);
  await context.start();
  const credentialFile = join(context.home, "run", "delegation.json");
  const credentialBefore = JSON.parse(readFileSync(credentialFile, "utf8"));

  const duplicate = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.bin}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
      FAKE_PI_HISTORY: join(context.root, "unused-history.json"),
      FAKE_PI_ENV_LOG: join(context.root, "unused-env.jsonl"),
      FAKE_PI_ARGS_APPEND: join(context.root, "unused-args.jsonl"),
      FAKE_COUNTER_DIR: join(context.root, "unused-counters"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const duplicateExit = await new Promise((resolvePromise) => {
    duplicate.once("close", (code) => resolvePromise(code));
  });
  assert.notEqual(duplicateExit, 0, "starting on an occupied port must fail");

  const credentialAfter = JSON.parse(readFileSync(credentialFile, "utf8"));
  assert.equal(credentialAfter.token, credentialBefore.token, "failed startup must not rotate the published credential");
  assert.equal(statSync(credentialFile).mode & 0o777, 0o600);

  const ok = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${credentialBefore.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      directory: context.project,
      task: "Still authorized after failed duplicate start.",
      sessionId: "tui-session-1",
      sessionMode: "tui",
    }),
  });
  assert.equal(ok.status, 200);
  const records = ndjson(await ok.text());
  assert.equal(records.find((record) => record.type === "result").result.role, "developer");
});
