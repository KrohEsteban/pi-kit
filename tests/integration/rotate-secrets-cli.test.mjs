import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createJiti } from "jiti";
import { readEnvValues, writeEnvFileAtomic } from "../../dist/infrastructure/env-file.js";
import { SystemProcessLiveness, writeEngineRecord } from "../../dist/infrastructure/process-liveness.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { WebSessionRepository } from "../../dist/infrastructure/web-session-repository.js";

const OLD_SECRETS = {
  PI_KIT_ENGINE_TOKEN: "old-engine-secret-sentinel",
  PI_KIT_WEB_TOKEN: "old-web-secret-sentinel",
  SEARXNG_SECRET: "old-searxng-secret-sentinel",
};
const UNRELATED_SECRET = "cloudflare-token-sentinel";
const CUSTOM_VALUE = "custom-preserved-value";

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-rotate-cli-"));
  const state = join(root, "state");
  const bin = join(root, "bin");
  const log = join(root, "commands.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeExecutable(join(bin, "docker"), [
    "#!/bin/sh",
    "echo \"docker $*\" >> \"$FAKE_ROTATE_LOG\"",
    "if [ -n \"$FAKE_DOCKER_FAIL_PATTERN\" ]; then",
    "  case \"$*\" in *\"$FAKE_DOCKER_FAIL_PATTERN\"*) echo \"docker simulated failure\" >&2; exit 1 ;; esac",
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  writeExecutable(join(bin, "systemctl"), [
    "#!/bin/sh",
    "echo \"systemctl $*\" >> \"$FAKE_ROTATE_LOG\"",
    "if [ -n \"$FAKE_SYSTEMCTL_FAIL_PATTERN\" ]; then",
    "  case \"$*\" in *\"$FAKE_SYSTEMCTL_FAIL_PATTERN\"*) echo \"systemctl simulated failure\" >&2; exit 1 ;; esac",
    "fi",
    "case \"$*\" in",
    "  *\"is-active\"*) if [ \"${FAKE_ENGINE_ACTIVE:-1}\" = \"1\" ]; then echo \"active\"; exit 0; else echo \"inactive\"; exit 3; fi ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n"));

  const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: root });
  ensureRuntimeConfig(paths);
  mkdirSync(join(root, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(paths.serviceFile, "[Unit]\n");
  const values = readEnvValues(paths.envFile);
  for (const [key, value] of Object.entries(OLD_SECRETS)) values.set(key, value);
  values.set("CLOUDFLARED_TOKEN", UNRELATED_SECRET);
  values.set("CUSTOM_KEY", CUSTOM_VALUE);
  writeEnvFileAtomic(paths.envFile, values);

  const repository = new WebSessionRepository(paths.databaseFile);
  try {
    repository.insertSession("a".repeat(64), Date.now(), Date.now() + 60_000);
    repository.insertSession("b".repeat(64), Date.now(), Date.now() + 60_000);
    repository.recordLoginAttempt("c".repeat(64), Date.now());
  } finally {
    repository.close();
  }

  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, state, bin, log, paths };
}

function runCli(context, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: context.root,
    PI_KIT_HOME: context.state,
    PATH: `${context.bin}:${process.env.PATH}`,
    FAKE_ROTATE_LOG: context.log,
  };
  delete env.PI_KIT_ENGINE_TOKEN;
  delete env.PI_KIT_WEB_TOKEN;
  delete env.SEARXNG_SECRET;
  delete env.PI_KIT_ENGINE_PID;
  delete env.PI_KIT_CHAT_ID;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [resolve("dist/cli.js"), "rotate-secrets"], {
    env,
    encoding: "utf8",
  });
}

function logLines(context) {
  return readFileSync(context.log, "utf8").trim().split("\n").filter(Boolean);
}

function assertNoSecrets(text, extraSecrets = []) {
  for (const secret of [...Object.values(OLD_SECRETS), UNRELATED_SECRET, ...extraSecrets]) {
    assert.equal(text.includes(secret), false, `output must not leak ${secret}`);
  }
}

function counts(paths) {
  const database = new DatabaseSync(paths.databaseFile, { readOnly: true });
  try {
    return {
      sessions: Number(database.prepare("SELECT COUNT(*) AS count FROM web_sessions").get().count),
      attempts: Number(database.prepare("SELECT COUNT(*) AS count FROM login_attempts").get().count),
    };
  } finally {
    database.close();
  }
}

test("rotate-secrets rotates three keys atomically, revokes sessions, and restarts services", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.rotated, Object.keys(OLD_SECRETS));
  assert.equal(payload.envFile, context.paths.envFile);
  assert.equal(payload.sessionsRevoked, 2);
  assert.deepEqual(payload.restarted, {
    engine: { restarted: true },
    services: ["web", "searxng"],
  });
  assert.equal(payload.warning, null);

  const envPath = context.paths.envFile;
  assert.equal(statSync(envPath).mode & 0o777, 0o600);
  const next = readEnvValues(envPath);
  const newSecrets = Object.keys(OLD_SECRETS).map((key) => next.get(key));
  for (const [index, key] of Object.keys(OLD_SECRETS).entries()) {
    assert.notEqual(next.get(key), OLD_SECRETS[key], key);
    assert.match(next.get(key), /^[a-f0-9]{64}$/, key);
    assert.ok(newSecrets[index]);
  }
  assert.equal(new Set(newSecrets).size, 3);
  assert.equal(next.get("CLOUDFLARED_TOKEN"), UNRELATED_SECRET);
  assert.equal(next.get("CUSTOM_KEY"), CUSTOM_VALUE);
  assert.deepEqual(counts(context.paths), { sessions: 0, attempts: 0 });
  for (const directory of [context.state, join(context.state, "tasks")]) {
    assert.equal(
      readdirSync(directory).some((entry) => entry.endsWith(".tmp")),
      false,
      `no temporary files should remain in ${directory}`,
    );
  }

  const lines = logLines(context);
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.equal(lines[0], "systemctl --user is-active pi-kit-engine.service");
  assert.equal(lines[1], "systemctl --user restart pi-kit-engine.service");
  assert.match(lines[2], /^docker compose --project-name pi-kit /);
  assert.match(lines[2], /--env-file /);
  assert.match(lines[2], /up -d --force-recreate --no-deps web searxng$/);

  assertNoSecrets(`${result.stdout}\n${result.stderr}`, newSecrets);
});

test("rotate-secrets preserves comments, blank lines, and non-standard keys while rotating secrets", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const original = [
    "# operator note",
    "",
    `PI_KIT_ENGINE_TOKEN=${OLD_SECRETS.PI_KIT_ENGINE_TOKEN}`,
    "lowercase_key=preserved",
    `PI_KIT_WEB_TOKEN=${OLD_SECRETS.PI_KIT_WEB_TOKEN}`,
    `CUSTOM_KEY=${CUSTOM_VALUE}`,
    "not a valid line",
    `SEARXNG_SECRET=${OLD_SECRETS.SEARXNG_SECRET}`,
    `CLOUDFLARED_TOKEN=${UNRELATED_SECRET}`,
    "",
  ].join("\n");
  writeFileSync(context.paths.envFile, original, { mode: 0o600 });

  const result = runCli(context);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const content = readFileSync(context.paths.envFile, "utf8");
  const lines = content.split("\n");
  assert.equal(lines[0], "# operator note");
  assert.equal(lines[1], "");
  assert.equal(lines[3], "lowercase_key=preserved");
  assert.equal(lines[5], `CUSTOM_KEY=${CUSTOM_VALUE}`);
  assert.equal(lines[6], "not a valid line");
  assert.equal(lines[8], `CLOUDFLARED_TOKEN=${UNRELATED_SECRET}`);
  const next = readEnvValues(context.paths.envFile);
  const newSecrets = Object.keys(OLD_SECRETS).map((key) => next.get(key));
  for (const [index, key] of Object.keys(OLD_SECRETS).entries()) {
    assert.notEqual(next.get(key), OLD_SECRETS[key], key);
    assert.match(next.get(key), /^[a-f0-9]{64}$/, key);
    assert.ok(newSecrets[index]);
  }
  assert.equal(lines[2], `PI_KIT_ENGINE_TOKEN=${next.get("PI_KIT_ENGINE_TOKEN")}`);
  assert.equal(lines[4], `PI_KIT_WEB_TOKEN=${next.get("PI_KIT_WEB_TOKEN")}`);
  assert.equal(lines[7], `SEARXNG_SECRET=${next.get("SEARXNG_SECRET")}`);
  assert.equal(next.get("CUSTOM_KEY"), CUSTOM_VALUE);
  assert.equal(next.get("CLOUDFLARED_TOKEN"), UNRELATED_SECRET);
  assert.equal(statSync(context.paths.envFile).mode & 0o777, 0o600);
  assert.equal(content.endsWith("\n"), true);
  assertNoSecrets(`${result.stdout}\n${result.stderr}`, newSecrets);
});

test("rotate-secrets reports an inactive engine with a manual restart warning", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context, { FAKE_ENGINE_ACTIVE: "0" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.restarted.engine, { restarted: false });
  assert.match(payload.warning, /not active/);
  assert.match(payload.warning, /pi-kit serve|pi-kit restart/);
  const lines = logLines(context);
  assert.equal(lines[0], "systemctl --user is-active pi-kit-engine.service");
  assert.ok(!lines.some((line) => line.includes("systemctl --user restart")));
  assert.match(lines[1], /up -d --force-recreate --no-deps web searxng$/);
  assert.deepEqual(counts(context.paths), { sessions: 0, attempts: 0 });
});

test("rotate-secrets fails loudly after engine restart failure without leaking rotated values", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context, { FAKE_SYSTEMCTL_FAIL_PATTERN: "restart" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.code, "secret_rotation_restart_failed");
  assert.match(payload.message, /rotated/);
  assert.match(payload.message, /\.env/);
  assert.match(payload.message, /systemctl simulated failure/);
  assert.match(payload.message, /Retry with pi-kit restart/);

  const next = readEnvValues(context.paths.envFile);
  const newSecrets = Object.keys(OLD_SECRETS).map((key) => next.get(key));
  for (const key of Object.keys(OLD_SECRETS)) {
    assert.notEqual(next.get(key), OLD_SECRETS[key]);
  }
  assert.equal(next.get("CLOUDFLARED_TOKEN"), UNRELATED_SECRET);
  assert.equal(next.get("CUSTOM_KEY"), CUSTOM_VALUE);
  assert.equal(statSync(context.paths.envFile).mode & 0o777, 0o600);
  assert.deepEqual(counts(context.paths), { sessions: 0, attempts: 0 });
  const lines = logLines(context);
  assert.ok(lines.some((line) => line.includes("systemctl --user restart")));
  assert.ok(!lines.some((line) => line.startsWith("docker ")));
  assertNoSecrets(`${result.stdout}\n${result.stderr}`, newSecrets);
});

test("rotate-secrets fails loudly after Compose recreation failure without leaking rotated values", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context, { FAKE_DOCKER_FAIL_PATTERN: "--force-recreate" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.code, "secret_rotation_restart_failed");
  assert.match(payload.message, /rotated/);
  assert.match(payload.message, /web, searxng/);
  assert.match(payload.message, /docker simulated failure/);
  assert.match(payload.message, /Retry with pi-kit restart/);
  const next = readEnvValues(context.paths.envFile);
  const newSecrets = Object.keys(OLD_SECRETS).map((key) => next.get(key));
  assert.deepEqual(counts(context.paths), { sessions: 0, attempts: 0 });
  assert.ok(logLines(context).some((line) => line.includes("up -d --force-recreate --no-deps web searxng")));
  assertNoSecrets(`${result.stdout}\n${result.stderr}`, newSecrets);
});

test("rotate-secrets refuses an in-engine caller before reading .env or mutating sessions and services", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const beforeBytes = readFileSync(context.paths.envFile);
  const beforeMode = statSync(context.paths.envFile).mode & 0o777;
  const beforeCounts = counts(context.paths);
  assert.deepEqual(beforeCounts, { sessions: 2, attempts: 1 });

  const result = runCli(context, {
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "chat-1",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.code, "secret_rotation_requires_host_terminal");
  assert.match(payload.message, /inside pi-kit-engine\.service/);
  assert.match(payload.message, /No secrets were changed and no sessions were revoked/);
  assert.match(payload.message, /external host terminal/);
  assert.match(payload.message, /terminal Pi session outside the engine cgroup/);
  assert.match(payload.message, /revokes all web sessions/);
  assert.match(payload.message, /current web session becomes invalid and redirects to \/login/);
  assert.match(payload.message, /grep '\^PI_KIT_WEB_TOKEN=' ~\/\.pi-kit\/\.env/);
  assert.match(payload.message, /never printed or returned/);

  assert.equal(readFileSync(context.paths.envFile).equals(beforeBytes), true, ".env bytes must be unchanged");
  assert.equal(statSync(context.paths.envFile).mode & 0o777, beforeMode, ".env mode must be unchanged");
  assert.deepEqual(counts(context.paths), beforeCounts, "sessions and attempts must be unchanged");
  assert.deepEqual(logLines(context), [], "no systemctl or docker commands may run");
  assertNoSecrets(`${result.stdout}\n${result.stderr}`);
});

test("rotate-secrets refuses env-scrubbed callers with engine-record ancestry before mutation", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const liveness = new SystemProcessLiveness();
  const bootId = liveness.currentBootId();
  const starttime = liveness.selfStarttime();
  assert.ok(bootId, "current boot id");
  assert.ok(starttime, "current process starttime");
  writeEngineRecord(context.paths, {
    version: 1,
    pid: process.pid,
    bootId,
    starttime,
    startedAt: new Date().toISOString(),
  });
  const beforeBytes = readFileSync(context.paths.envFile);
  const beforeMode = statSync(context.paths.envFile).mode & 0o777;
  const beforeCounts = counts(context.paths);

  const result = runCli(context);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.code, "secret_rotation_requires_host_terminal");
  assert.match(payload.message, /No secrets were changed and no sessions were revoked/);
  assert.match(payload.message, /external host terminal/);
  assert.equal(readFileSync(context.paths.envFile).equals(beforeBytes), true);
  assert.equal(statSync(context.paths.envFile).mode & 0o777, beforeMode);
  assert.deepEqual(counts(context.paths), beforeCounts);
  assert.deepEqual(logLines(context), []);
  assertNoSecrets(`${result.stdout}\n${result.stderr}`);
});

test("/pi-kit rotate-secrets command rotates through the extension and reports metadata", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const keys = [
    "PI_KIT_DEVELOPER_MODE",
    "PI_KIT_DELEGATION_CWD",
    "PI_KIT_REVIEWER_MODE",
    "PI_KIT_DREAM_MODE",
    "PI_KIT_HOME",
    "PI_KIT_ENGINE_PID",
    "PI_KIT_CHAT_ID",
    "HOME",
    "PATH",
    "FAKE_ROTATE_LOG",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = context.root;
  process.env.PI_KIT_HOME = context.state;
  process.env.PATH = `${context.bin}:${process.env.PATH}`;
  process.env.FAKE_ROTATE_LOG = context.log;
  delete process.env.PI_KIT_DEVELOPER_MODE;
  delete process.env.PI_KIT_DELEGATION_CWD;
  delete process.env.PI_KIT_REVIEWER_MODE;
  delete process.env.PI_KIT_DREAM_MODE;
  delete process.env.PI_KIT_ENGINE_PID;
  delete process.env.PI_KIT_CHAT_ID;
  t.after(() => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  let notice = null;
  await commands.get("pi-kit").handler("rotate-secrets", {
    ui: { notify: (message, level) => { notice = { message, level }; } },
  });
  assert.ok(notice);
  assert.equal(notice.level, "info");
  const payload = JSON.parse(notice.message);
  assert.deepEqual(payload.rotated, Object.keys(OLD_SECRETS));
  assert.equal(payload.sessionsRevoked, 2);
  assert.deepEqual(payload.restarted.services, ["web", "searxng"]);
  const next = readEnvValues(context.paths.envFile);
  const newSecrets = Object.keys(OLD_SECRETS).map((key) => next.get(key));
  assertNoSecrets(`${notice.message}\n${resultText(notice)}`, newSecrets);
  assert.ok(logLines(context).some((line) => line.includes("up -d --force-recreate --no-deps web searxng")));
});

test("/pi-kit rotate-secrets command surfaces the typed refusal in-engine without mutating state", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const keys = [
    "PI_KIT_DEVELOPER_MODE",
    "PI_KIT_DELEGATION_CWD",
    "PI_KIT_REVIEWER_MODE",
    "PI_KIT_DREAM_MODE",
    "PI_KIT_HOME",
    "PI_KIT_ENGINE_PID",
    "PI_KIT_CHAT_ID",
    "HOME",
    "PATH",
    "FAKE_ROTATE_LOG",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = context.root;
  process.env.PI_KIT_HOME = context.state;
  process.env.PATH = `${context.bin}:${process.env.PATH}`;
  process.env.FAKE_ROTATE_LOG = context.log;
  process.env.PI_KIT_ENGINE_PID = "424242";
  process.env.PI_KIT_CHAT_ID = "chat-1";
  delete process.env.PI_KIT_DEVELOPER_MODE;
  delete process.env.PI_KIT_DELEGATION_CWD;
  delete process.env.PI_KIT_REVIEWER_MODE;
  delete process.env.PI_KIT_DREAM_MODE;
  t.after(() => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const beforeBytes = readFileSync(context.paths.envFile);
  const beforeMode = statSync(context.paths.envFile).mode & 0o777;
  const beforeCounts = counts(context.paths);
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  let notice = null;
  await commands.get("pi-kit").handler("rotate-secrets", {
    ui: { notify: (message, level) => { notice = { message, level }; } },
  });
  assert.ok(notice);
  assert.equal(notice.level, "error");
  const payload = JSON.parse(notice.message);
  assert.equal(payload.code, "secret_rotation_requires_host_terminal");
  assert.match(payload.message, /external host terminal/);
  assert.match(payload.message, /No secrets were changed and no sessions were revoked/);
  assert.equal(readFileSync(context.paths.envFile).equals(beforeBytes), true);
  assert.equal(statSync(context.paths.envFile).mode & 0o777, beforeMode);
  assert.deepEqual(counts(context.paths), beforeCounts);
  assert.deepEqual(logLines(context), []);
  assertNoSecrets(notice.message);
});

function resultText(notice) {
  return notice.message;
}
