import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const ghLog = join(root, "gh.log");
  const history = join(root, "history.json");
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(counterDir, { recursive: true });
  writeFileSync(envLog, "");
  writeFileSync(argsLog, "");
  writeFileSync(ghLog, "");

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
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, [
    "#!/bin/sh",
    "echo \"$@\" >> \"$FAKE_GH_LOG\"",
    "case \"$1 $2\" in",
    "  \"pr create\") echo \"https://github.com/owner/demo/pull/88\" ;;",
    "  *) echo \"\" ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(fakeGh, 0o755);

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
    ghLog,
    engine: null,
  };
  context.start = async () => {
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
        FAKE_GH_LOG: ghLog,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
  const chatEntry = entries[0];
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

test("engine backs authenticated streaming delegation, artifacts, and default PR delivery", { timeout: 60_000 }, async (t) => {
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
    body: JSON.stringify({ role: "developer", mode: "plan", directory: join(context.root, "missing"), task: "x" }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_directory");

  const planResponse = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "developer",
      mode: "plan",
      directory: context.project,
      task: "Plan the delegated feature.",
    }),
  });
  assert.equal(planResponse.status, 200);
  assert.match(planResponse.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const planRecords = ndjson(await planResponse.text());
  const progress = planRecords.find((record) => record.type === "progress");
  assert.ok(progress);
  assert.match(progress.message, /developer \(plan\) started/);
  const planResult = planRecords.find((record) => record.type === "result").result;
  assert.equal(planResult.role, "developer");
  assert.equal(planResult.mode, "plan");
  assert.equal(planResult.baseSha, context.initialSha);
  assert.match(planResult.output, /# Plan/);
  assert.ok(planResult.artifactDirectory.startsWith(join(context.home, "agent-runs")));
  assert.ok(existsSync(join(planResult.artifactDirectory, "meta.json")));

  const envEntries = readFileSync(context.envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(envEntries.length, 2);
  const delegatedEntry = envEntries[1];
  assert.ok(!("PI_KIT_DELEGATION_TOKEN" in delegatedEntry));
  assert.ok(!("PI_KIT_ENGINE_TOKEN" in delegatedEntry));
  assert.ok(!("PI_KIT_WEB_TOKEN" in delegatedEntry));

  const reviewResponse = await fetch(`${context.baseUrl}/v1/delegations`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      role: "reviewer",
      directory: context.project,
      task: "Plan the delegated feature.",
      plan: "# Plan\n\n1. Implement and verify.",
    }),
  });
  assert.equal(reviewResponse.status, 200);
  const reviewResult = ndjson(await reviewResponse.text()).find((record) => record.type === "result").result;
  assert.equal(reviewResult.role, "reviewer");
  assert.equal(reviewResult.baseSha, context.initialSha);
  assert.match(reviewResult.output, /VERDICT: APPROVE/);
  assert.equal(reviewResult.review.action, "approved");
  assert.equal(reviewResult.review.verdict, "APPROVE");
  assert.equal(reviewResult.review.rounds, 1);
  assert.equal(reviewResult.review.reworkRounds, 0);
  assert.equal(reviewResult.review.question, null);

  writeFileSync(join(context.project, "delegated-feature.txt"), "engine delivered\n");
  const deliveryResponse = await fetch(`${context.baseUrl}/v1/deliveries`, {
    method: "POST",
    headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
    body: JSON.stringify({ directory: context.project, title: "[FEAT] Add engine delivery" }),
  });
  assert.equal(deliveryResponse.status, 200);
  const delivered = (await deliveryResponse.json()).result;
  assert.equal(delivered.mode, "pr");
  assert.equal(delivered.prUrl, "https://github.com/owner/demo/pull/88");
  assert.equal(git(context.project, ["log", "-1", "--format=%s", delivered.branch]), "[FEAT] Add engine delivery");
  assert.equal(git(context.project, ["branch", "--show-current"]), "main");
  assert.equal(git(context.project, ["status", "--porcelain"]), "");
  assert.match(git(context.remote, ["branch", "--list", delivered.branch]), new RegExp(delivered.branch));
  assert.match(readFileSync(context.ghLog, "utf8"), /pr create --base main/);

  const tasksResponse = await fetch(`${context.baseUrl}/v1/tasks`, { headers: channel.headers });
  assert.equal(tasksResponse.status, 404);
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
    { directory: context.project, mode: "plan", task: "Hang until client abort." },
    controller.signal,
  );
  await waitFor(() => existsSync(pidFile), "delegated child pid file");
  const delegatedPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(delegatedPid), true);

  controller.abort();
  await assert.rejects(() => pending, /aborted/i);
  await waitFor(() => !isAlive(delegatedPid), "delegated child exited after client abort");
  await assert.rejects(
    () => tools.get("deliver").execute("call-lock", { directory: context.project, title: "[FEAT] Lock check" }),
    /no working-tree changes/,
  );
  rmSync(pidFile, { force: true });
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
      mode: "plan",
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
