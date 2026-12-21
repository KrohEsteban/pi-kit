import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SystemProcessRunner } from "../../../dist/infrastructure/process-runner.js";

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

function envProbeCode(logPath) {
  return `const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.env));
const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: process.env, encoding: "utf8" });
if (child.status !== 0) throw new Error(child.stderr || "grandchild failed");
fs.writeFileSync(${JSON.stringify(`${logPath}.grandchild`)}, child.stdout);`;
}

function parseLoggedEnv(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function assertNoSecrets(env) {
  for (const key of SECRET_KEYS) {
    assert.ok(!(key in env), `${key} must not reach the child`);
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test("SystemProcessRunner strips engine secrets from inherited env while preserving functional variables and descendants", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-process-env-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logPath = join(directory, "env.json");
  const functional = {
    PATH: process.env.PATH,
    HOME: "/sentinel/home",
    TMPDIR: "/sentinel/tmp",
    XDG_CONFIG_HOME: "/sentinel/xdg",
    DOCKER_HOST: "unix:///sentinel/docker.sock",
    DOCKER_CONTEXT: "sentinel-context",
    HTTP_PROXY: "http://127.0.0.1:18080",
    SSL_CERT_FILE: "/sentinel/ca.pem",
    LANG: "es_ES.UTF-8",
    LC_ALL: "es_ES.UTF-8",
    PI_KIT_HOME: "/sentinel/state",
    OPENAI_API_KEY: "provider-sentinel",
    OPERATOR_SETTING: "operator-sentinel",
    FAKE_PROCESS_ENV_LOG: logPath,
  };
  for (const [key, value] of Object.entries(functional)) setEnv(t, key, value);
  for (const key of SECRET_KEYS) setEnv(t, key, `inherited-${key}`);

  const runner = new SystemProcessRunner();
  const result = await runner.run(process.execPath, ["-e", envProbeCode(logPath)]);
  assert.equal(result.code, 0, result.stderr);

  const childEnv = parseLoggedEnv(logPath);
  assertNoSecrets(childEnv);
  for (const [key, value] of Object.entries(functional)) {
    assert.equal(childEnv[key], value, `${key} must pass through`);
  }
  assert.equal(childEnv.OPENAI_API_KEY, "provider-sentinel");

  const grandchildEnv = parseLoggedEnv(`${logPath}.grandchild`);
  assertNoSecrets(grandchildEnv);
  for (const [key, value] of Object.entries(functional)) {
    assert.equal(grandchildEnv[key], value, `${key} must pass through to descendants`);
  }
});

test("SystemProcessRunner applies explicit overrides but still drops explicitly injected secrets", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-process-env-override-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logPath = join(directory, "env.json");
  setEnv(t, "FAKE_PROCESS_ENV_LOG", logPath);
  setEnv(t, "PI_KIT_ENGINE_TOKEN", "inherited-engine-secret");
  setEnv(t, "PI_KIT_WEB_TOKEN", "inherited-web-secret");
  setEnv(t, "INHERITED_ONLY", "inherited-value");
  setEnv(t, "OVERRIDDEN", "inherited-override");

  const runner = new SystemProcessRunner();
  const result = await runner.run(process.execPath, ["-e", envProbeCode(logPath)], 30_000, {
    env: {
      OVERRIDDEN: "explicit-override",
      EXPLICIT_ONLY: "explicit-value",
      PI_KIT_DELEGATION_TOKEN: "explicit-delegation-secret",
      CLOUDFLARED_TOKEN: "explicit-cloudflare-secret",
      SEARXNG_SECRET: "explicit-search-secret",
    },
  });
  assert.equal(result.code, 0, result.stderr);
  const childEnv = parseLoggedEnv(logPath);
  assertNoSecrets(childEnv);
  assert.equal(childEnv.OVERRIDDEN, "explicit-override");
  assert.equal(childEnv.EXPLICIT_ONLY, "explicit-value");
  assert.equal(childEnv.INHERITED_ONLY, "inherited-value");
  assert.equal(childEnv.FAKE_PROCESS_ENV_LOG, logPath);

  const grandchildEnv = parseLoggedEnv(`${logPath}.grandchild`);
  assertNoSecrets(grandchildEnv);
  assert.equal(grandchildEnv.OVERRIDDEN, "explicit-override");
  assert.equal(grandchildEnv.EXPLICIT_ONLY, "explicit-value");
});

test("SystemProcessRunner inheritEnv false passes only explicit non-secret env", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-process-env-minimal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logPath = join(directory, "env.json");
  setEnv(t, "INHERITED_ONLY", "inherited-value");
  setEnv(t, "PI_KIT_ENGINE_TOKEN", "inherited-engine-secret");
  setEnv(t, "PI_KIT_HOME", "/inherited/state");

  const runner = new SystemProcessRunner();
  const result = await runner.run(process.execPath, ["-e", envProbeCode(logPath)], 30_000, {
    inheritEnv: false,
    env: {
      EXPLICIT_ONLY: "explicit-value",
      PI_KIT_WEB_TOKEN: "explicit-web-secret",
      SEARXNG_SECRET: "explicit-search-secret",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    },
  });
  assert.equal(result.code, 0, result.stderr);
  const childEnv = parseLoggedEnv(logPath);
  assertNoSecrets(childEnv);
  assert.equal(childEnv.EXPLICIT_ONLY, "explicit-value");
  assert.equal(childEnv.PATH, process.env.PATH ?? "/usr/bin:/bin");
  assert.ok(!("INHERITED_ONLY" in childEnv));
  assert.ok(!("PI_KIT_HOME" in childEnv));

  const grandchildEnv = parseLoggedEnv(`${logPath}.grandchild`);
  assertNoSecrets(grandchildEnv);
  assert.ok(!("INHERITED_ONLY" in grandchildEnv));
});

test("SystemProcessRunner normal completion is unchanged", async () => {
  const runner = new SystemProcessRunner();
  const result = await runner.run(process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "ok");
  assert.equal(result.stderr, "");
});

test("SystemProcessRunner abort kills the child and rejects with Command aborted", { timeout: 15_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-process-runner-abort-"));
  const pidFile = join(directory, "pid");
  const previous = process.env.FAKE_ABORT_PID_FILE;
  process.env.FAKE_ABORT_PID_FILE = pidFile;
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_ABORT_PID_FILE;
    else process.env.FAKE_ABORT_PID_FILE = previous;
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The child already exited.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const runner = new SystemProcessRunner();
  const controller = new AbortController();
  const pending = runner.run(
    process.execPath,
    [
      "-e",
      "const fs=require('node:fs');fs.writeFileSync(process.env.FAKE_ABORT_PID_FILE,String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);",
    ],
    30_000,
    { signal: controller.signal },
  );
  await waitFor(() => existsSync(pidFile), "child pid file");
  const started = Date.now();
  controller.abort();
  await assert.rejects(() => pending, /Command aborted/);
  assert.ok(Date.now() - started >= 1_500, "the ignored SIGTERM waits for kill escalation");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isProcessAlive(pid), "child exit");
});

test("SystemProcessRunner rejects an already aborted signal before spawning", async () => {
  const runner = new SystemProcessRunner();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runner.run(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], 1_000, { signal: controller.signal }),
    /Command aborted/,
  );
});
