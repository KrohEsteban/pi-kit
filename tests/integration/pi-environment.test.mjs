import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DreamService } from "../../dist/application/dream-service.js";
import { MemoryService } from "../../dist/application/memory-service.js";
import { MemoryStore } from "../../dist/infrastructure/memory-store.js";
import { RpcPiChildRunner } from "../../dist/infrastructure/pi-child-runner.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const SECRETS = {
  PI_KIT_ENGINE_TOKEN: "engine-secret-token",
  PI_KIT_WEB_TOKEN: "web-secret-token",
  SEARXNG_SECRET: "search-secret-token",
  CLOUDFLARED_TOKEN: "cloudflare-secret-token",
};
const INHERITED_DELEGATION_TOKEN = "inherited-delegation-secret";

const PROVIDER_KEY = "provider-key";

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-pi-env-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const envLog = join(root, "pi-env.jsonl");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  writeFileSync(envLog, "");

  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "FAKE_PI_ENV_LOG", envLog);
  setEnv(t, "OPENAI_API_KEY", PROVIDER_KEY);
  setEnv(t, "GH_TOKEN", "host-gh-token");
  setEnv(t, "GITHUB_TOKEN", "host-github-token");
  setEnv(t, "PI_KIT_SEARXNG_PORT", "8899");
  setEnv(t, "PI_KIT_DEVELOPER_MODE", "1");
  setEnv(t, "PI_KIT_DELEGATION_CWD", "/inherited/workspace");
  setEnv(t, "PI_KIT_REVIEWER_MODE", "1");
  setEnv(t, "PI_KIT_DREAM_MODE", "1");
  setEnv(t, "PI_KIT_ENGINE_PID", "424242");
  setEnv(t, "PI_KIT_CHAT_ID", "inherited-chat");
  setEnv(t, "PI_KIT_DELEGATION_URL", "http://127.0.0.1:1/inherited");
  for (const [key, value] of Object.entries(SECRETS)) setEnv(t, key, value);
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", INHERITED_DELEGATION_TOKEN);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, bin, home, envLog };
}

function envEntries(path) {
  const lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function assertNoSecrets(entry, options = {}) {
  for (const key of Object.keys(SECRETS)) {
    assert.ok(!(key in entry), `${key} must not be inherited by Pi children`);
  }
  if (options.allowDelegationToken !== true) {
    assert.ok(!("PI_KIT_DELEGATION_TOKEN" in entry), "PI_KIT_DELEGATION_TOKEN must not be inherited by Pi children");
  }
}

function assertKept(entry, context) {
  assert.ok(entry.PATH.includes(context.bin), "PATH must reach the fake Pi binary");
  assert.equal(typeof entry.HOME, "string");
  assert.equal(entry.OPENAI_API_KEY, PROVIDER_KEY);
  assert.equal(entry.PI_KIT_SEARXNG_PORT, "8899");
  assert.equal(entry.PI_KIT_HOME, context.home);
  assert.equal(entry.FAKE_PI_ENV_LOG, context.envLog);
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

test("chat RPC strips engine secrets from its environment", { timeout: 45_000 }, async (t) => {
  const context = setup(t);
  const history = join(context.root, "history.json");
  const port = 19_800 + Math.floor(Math.random() * 150);
  const token = "d".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_HISTORY: history,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolvePromise(); }, 4_000);
        child.once("close", () => { clearTimeout(timer); resolvePromise(); });
      });
    }
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const created = await (await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" })).json();
  const chatId = created.session.id;
  const promptResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(promptResponse.status, 202);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers });
    const snapshot = await response.json();
    return snapshot.messages.some((message) => message.role === "assistant");
  }, "assistant message");

  const entries = envEntries(context.envLog);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry, { allowDelegationToken: true });
  assertKept(entry, context);
  assert.equal(typeof entry.PI_KIT_DELEGATION_TOKEN, "string");
  assert.match(entry.PI_KIT_DELEGATION_TOKEN, /^[a-f0-9]{64}$/);
  assert.notEqual(entry.PI_KIT_DELEGATION_TOKEN, INHERITED_DELEGATION_TOKEN);
  assert.equal(entry.PI_KIT_DELEGATION_URL, `${baseUrl}`);
  assert.equal(entry.PI_KIT_CHAT_ID, chatId);
  assert.ok(!("PI_KIT_ENGINE_PID" in entry));
  assert.ok(!("PI_KIT_DELEGATION_CWD" in entry));
  assert.ok(!("PI_KIT_DREAM_MODE" in entry));
  assert.ok(!("PI_KIT_DEVELOPER_MODE" in entry));
  assert.ok(!("PI_KIT_REVIEWER_MODE" in entry));
});

test("developer delegation strips engine secrets and sets developer mode flags", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const runtime = new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
  });
  const request = runtime.validate({
    role: "developer",
    directory: project,
    task: "Create the delegated feature file and verify it exists.",
  });
  const result = await runtime.run("chat-env", request);
  assert.match(result.output, /implemented delegated feature/);
  assert.ok(existsSync(join(project, "delegated-feature.txt")));
  const entries = envEntries(context.envLog);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry);
  assertKept(entry, context);
  assert.equal(entry.PI_KIT_DEVELOPER_MODE, "1");
  assert.equal(entry.PI_KIT_DELEGATION_CWD, project);
  assert.equal(entry.GIT_SSH_COMMAND, "/bin/false");
  assert.equal(entry.GIT_TERMINAL_PROMPT, "0");
  assert.equal(entry.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(entry.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(typeof entry.GH_CONFIG_DIR, "string");
  assert.equal(existsSync(entry.GH_CONFIG_DIR), true, "GH_CONFIG_DIR must exist for the developer child");
  assert.deepEqual(readdirSync(entry.GH_CONFIG_DIR), [], "GH_CONFIG_DIR must be an empty directory");
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"]) {
    assert.ok(!(key in entry), `${key} must not reach the developer child`);
  }
  const repo = join(context.root, "push-repo");
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo, env: gitEnv }).status, 0);
  assert.equal(spawnSync("git", ["remote", "add", "origin", "ssh://git@example.invalid/repo.git"], { cwd: repo, env: gitEnv }).status, 0);
  assert.equal(spawnSync("git", ["commit", "--allow-empty", "-qm", "init"], { cwd: repo, env: gitEnv }).status, 0);
  const fakeBin = join(context.root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeGh = join(fakeBin, "gh");
  writeFileSync(fakeGh, "#!/bin/sh\nif [ -n \"$GH_TOKEN\" ] || [ -f \"$GH_CONFIG_DIR/hosts.yml\" ]; then exit 0; fi\nexit 1\n");
  chmodSync(fakeGh, 0o755);
  const authScript = join(context.root, "auth-check.sh");
  writeFileSync(authScript, "#!/bin/sh\ncd \"$1\"\ngit push origin HEAD >/dev/null 2>&1\necho git=$?\ngh auth status >/dev/null 2>&1\necho gh=$?\n");
  const scripted = spawnSync("/bin/sh", [authScript, repo], {
    env: { ...entry, PATH: `${fakeBin}:${entry.PATH}` },
    encoding: "utf8",
  });
  assert.equal(scripted.status, 0, scripted.stderr);
  assert.match(scripted.stdout, /git=(?!0\b)\d+/);
  assert.match(scripted.stdout, /gh=1\b/);
  assert.ok(!("PI_KIT_ENGINE_PID" in entry));
  assert.ok(!("PI_KIT_CHAT_ID" in entry));
  assert.ok(!("PI_KIT_DELEGATION_URL" in entry));
  assert.ok(!("PI_KIT_DREAM_MODE" in entry));
  assert.ok(!("PI_KIT_REVIEWER_MODE" in entry));
});

test("Dream strips engine secrets and keeps its mode flag", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: context.home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000 });
  memory.appendHistory("chat-1", "user", "remember this");
  const dream = new DreamService(
    memory,
    store,
    paths,
    new RpcPiChildRunner(new SystemProcessRunner()),
    process.cwd(),
  );
  const result = await dream.run();
  assert.equal(result.ran, true);
  const entries = envEntries(context.envLog);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry);
  assertKept(entry, context);
  assert.equal(entry.PI_KIT_DREAM_MODE, "1");
  assert.ok(!("PI_KIT_ENGINE_PID" in entry));
  assert.ok(!("PI_KIT_CHAT_ID" in entry));
  assert.ok(!("PI_KIT_DELEGATION_URL" in entry));
  assert.ok(!("PI_KIT_DEVELOPER_MODE" in entry));
  assert.ok(!("PI_KIT_REVIEWER_MODE" in entry));
});
