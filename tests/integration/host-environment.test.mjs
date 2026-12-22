import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { BackupService } from "../../dist/application/backup-service.js";
import { DoctorService } from "../../dist/application/doctor-service.js";
import { ComposeManager } from "../../dist/infrastructure/compose-manager.js";
import { readEnvValues, writeEnvFileAtomic } from "../../dist/infrastructure/env-file.js";
import { PiDelegationRuntime } from "../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import {
  ensureRuntimeConfig,
  loadEngineSettings,
  resolveRuntimePaths,
} from "../../dist/infrastructure/runtime-config.js";
import { SystemdManager } from "../../dist/infrastructure/systemd-manager.js";
import { SystemUpdateReadinessProbe } from "../../dist/infrastructure/update-probe.js";

const REAL_GIT = "/usr/bin/git";
const SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
];
const STALE_SECRETS = {
  PI_KIT_ENGINE_TOKEN: "stale-engine-secret-sentinel",
  PI_KIT_WEB_TOKEN: "stale-web-secret-sentinel",
  SEARXNG_SECRET: "stale-searxng-secret-sentinel",
  CLOUDFLARED_TOKEN: "stale-cloudflare-secret-sentinel",
  PI_KIT_DELEGATION_TOKEN: "stale-delegation-secret-sentinel",
};
const FRESH_FILE_SECRETS = {
  PI_KIT_ENGINE_TOKEN: "fresh-engine-secret-from-env-file",
  PI_KIT_WEB_TOKEN: "fresh-web-secret-from-env-file",
  SEARXNG_SECRET: "fresh-searxng-secret-from-env-file",
  CLOUDFLARED_TOKEN: "fresh-cloudflare-secret-from-env-file",
};
const SCRIPT_PREAMBLE = `
const fs = require("node:fs");
function logCall(name, extra = {}) {
  fs.appendFileSync(
    process.env.FAKE_HOST_ENV_LOG,
    JSON.stringify({ name, args: process.argv.slice(2), env: { ...process.env }, ...extra }) + "\\n",
  );
}
`;

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function writeExecutable(path, body) {
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
}

function writeFakeTools(bin) {
  writeExecutable(join(bin, "node"), `${SCRIPT_PREAMBLE}
logCall("node");
process.stdout.write("v24.0.0-test\\n");
`);
  writeExecutable(join(bin, "pi"), `${SCRIPT_PREAMBLE}
logCall("pi");
process.stdout.write("pi 1.10.0\\n");
`);
  writeExecutable(join(bin, "gh"), `${SCRIPT_PREAMBLE}
logCall("gh");
process.stdout.write("gh version 2.97\\n");
`);
  writeExecutable(join(bin, "git"), `${SCRIPT_PREAMBLE}
const { spawnSync } = require("node:child_process");
logCall("git");
const child = spawnSync(${JSON.stringify(REAL_GIT)}, process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdio: "inherit",
});
process.exit(child.status ?? 1);
`);
  writeExecutable(join(bin, "docker"), `${SCRIPT_PREAMBLE}
function parseEnvFile(path) {
  const values = {};
  for (const line of fs.readFileSync(path, "utf8").split(/\\r?\\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const equals = trimmed.indexOf("=");
    if (equals < 1) continue;
    values[trimmed.slice(0, equals)] = trimmed.slice(equals + 1);
  }
  return values;
}
function composeDetails(args) {
  const index = args.indexOf("--env-file");
  if (index < 0) return null;
  const fileValues = parseEnvFile(args[index + 1]);
  const keys = ${JSON.stringify(SECRET_KEYS)};
  const effective = {};
  for (const key of keys) {
    // Docker Compose shell environment takes precedence over --env-file interpolation.
    effective[key] = Object.prototype.hasOwnProperty.call(process.env, key)
      ? process.env[key]
      : fileValues[key];
  }
  return { file: args[index + 1], fileValues, effective };
}
const args = process.argv.slice(2);
const compose = composeDetails(args);
logCall("docker", compose === null ? {} : { compose });
if (args[0] === "--version") {
  process.stdout.write("Docker 29\\n");
  process.exit(0);
}
if (args[0] === "info") {
  process.stdout.write("29\\n");
  process.exit(0);
}
if (args[0] === "compose" && args[1] === "version") {
  process.stdout.write("Docker Compose v5\\n");
  process.exit(0);
}
if (args.includes("ps")) {
  process.stdout.write("web\\n");
  process.exit(0);
}
process.exit(0);
`);
  writeExecutable(join(bin, "systemctl"), `${SCRIPT_PREAMBLE}
const args = process.argv.slice(2);
const stateFile = process.env.FAKE_SYSTEMCTL_STATE;
const readState = () => {
  try {
    return fs.readFileSync(stateFile, "utf8").trim() || "inactive";
  } catch {
    return "inactive";
  }
};
logCall("systemctl");
if (args[0] === "--user" && args[1] === "is-active") {
  if (readState() === "active") {
    process.stdout.write("active\\n");
    process.exit(0);
  }
  process.stdout.write("inactive\\n");
  process.exit(3);
}
if (args[0] === "--user" && args[1] === "stop") {
  fs.writeFileSync(stateFile, "inactive\\n");
  process.exit(0);
}
if (args[0] === "--user" && ["start", "restart", "enable"].includes(args[1])) {
  fs.writeFileSync(stateFile, "active\\n");
  process.exit(0);
}
process.exit(0);
`);
  writeExecutable(join(bin, "systemd-run"), `${SCRIPT_PREAMBLE}
const args = process.argv.slice(2);
logCall("systemd-run");
if (args[0] === "--version") {
  process.stdout.write("systemd 257\\n");
  process.exit(0);
}
process.exit(0);
`);
  writeExecutable(join(bin, "tar"), `${SCRIPT_PREAMBLE}
const args = process.argv.slice(2);
logCall("tar");
if (args[0] === "-czf" && typeof args[1] === "string") {
  fs.writeFileSync(args[1], "fake-tar");
}
process.exit(0);
`);
}

function setupHostFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-host-env-"));
  const home = join(root, "home");
  const state = join(root, "state");
  const bin = join(root, "bin");
  const log = join(root, "host-env.jsonl");
  const systemctlState = join(root, "systemctl-state");
  mkdirSync(home, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(systemctlState, "active\n");
  writeFakeTools(bin);
  const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const agentDirectory = join(home, ".pi", "agent");
  const functional = {
    PATH: `${bin}:${basePath}`,
    HOME: home,
    PI_KIT_HOME: state,
    PI_CODING_AGENT_DIR: agentDirectory,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "bus")}`,
    DOCKER_HOST: "unix:///sentinel/docker.sock",
    DOCKER_CONTEXT: "sentinel-context",
    HTTP_PROXY: "http://127.0.0.1:18080",
    HTTPS_PROXY: "http://127.0.0.1:18443",
    NO_PROXY: "localhost,127.0.0.1",
    SSL_CERT_FILE: "/sentinel/ca.pem",
    NODE_EXTRA_CA_CERTS: "/sentinel/extra-ca.pem",
    LANG: "es_ES.UTF-8",
    LC_ALL: "es_ES.UTF-8",
    OPENAI_API_KEY: "provider-sentinel",
    OPERATOR_SETTING: "operator-sentinel",
    FAKE_HOST_ENV_LOG: log,
    FAKE_HOST_ENV_SENTINEL: "fake-sentinel",
    FAKE_SYSTEMCTL_STATE: systemctlState,
    ...(options.extraEnv ?? {}),
  };
  for (const [key, value] of Object.entries({ ...functional, ...STALE_SECRETS })) {
    setEnv(t, key, value);
  }
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: state,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDirectory,
  });
  ensureRuntimeConfig(paths);
  if (options.envFileValues !== undefined) {
    const values = readEnvValues(paths.envFile);
    for (const [key, value] of Object.entries(options.envFileValues)) values.set(key, value);
    writeEnvFileAtomic(paths.envFile, values);
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, state, bin, log, paths, expectedEnv: functional };
}

function readLog(path) {
  const content = readFileSync(path, "utf8").trim();
  if (content.length === 0) return [];
  return content.split("\n").map((line) => JSON.parse(line));
}

function assertNoSecrets(env) {
  for (const key of SECRET_KEYS) {
    assert.ok(!(key in env), `${key} must not reach host command subprocesses`);
  }
}

function assertNoSecretValues(value, secrets = STALE_SECRETS) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of Object.values(secrets)) {
    assert.equal(text.includes(secret), false, `secret value ${secret} must not be present`);
  }
}

function assertFunctional(env, fixture) {
  for (const [key, value] of Object.entries(fixture.expectedEnv)) {
    assert.equal(env[key], value, `${key} must pass through to host command subprocesses`);
  }
}

function git(cwd, args) {
  const result = spawnSync(REAL_GIT, args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Pi Kit Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Pi Kit Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function createGitRepo(root) {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({
    name: "host-env-fixture",
    version: "1.0.0",
  }, null, 2)}\n`);
  writeFileSync(join(repo, "package-lock.json"), `${JSON.stringify({
    name: "host-env-fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {},
  }, null, 2)}\n`);
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Pi Kit Test"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "initial"]);
  return repo;
}

test("doctor checks and package-lock git probes strip engine secrets while preserving host environment", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t);
  const repo = createGitRepo(fixture.root);
  const doctor = new DoctorService(repo, fixture.paths, new SystemProcessRunner());
  const checks = await doctor.check();
  const byName = new Map(checks.map((check) => [check.name, check]));
  for (const name of ["node", "pi", "docker", "docker-daemon", "compose", "git", "gh"]) {
    assert.equal(byName.get(name)?.ok, true, `${name} check should pass: ${JSON.stringify(byName.get(name))}`);
  }
  assert.equal(byName.get("package-lock")?.ok, true, byName.get("package-lock")?.detail);
  assert.equal(byName.get("package-lock")?.detail, "package-lock.json has no tracked changes");

  const entries = readLog(fixture.log);
  const names = new Set(entries.map((entry) => entry.name));
  for (const name of ["node", "pi", "docker", "git", "gh"]) {
    assert.ok(names.has(name), `expected a ${name} probe log entry`);
  }
  assert.ok(entries.some((entry) => entry.name === "git" && entry.args.includes("--show-toplevel")));
  assert.ok(entries.some((entry) => entry.name === "git"
    && entry.args.includes("status")
    && entry.args.includes("--porcelain=v1")));
  assert.ok(entries.some((entry) => entry.name === "docker" && entry.args.includes("info")));
  for (const entry of entries) {
    assertNoSecrets(entry.env);
    assertNoSecretValues(entry.env);
    assertFunctional(entry.env, fixture);
  }
});

test("Compose --env-file values are not shadowed by inherited stale engine secrets", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t, { envFileValues: FRESH_FILE_SECRETS });
  const manager = new ComposeManager(process.cwd(), fixture.paths, new SystemProcessRunner());
  assert.deepEqual(await manager.start(false), { started: true, tunnel: false });

  const entries = readLog(fixture.log).filter((entry) => entry.name === "docker" && entry.args.includes("up"));
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry.env);
  assertNoSecretValues(entry.env);
  assertFunctional(entry.env, fixture);
  assert.equal(entry.compose?.file, fixture.paths.envFile);
  for (const [key, value] of Object.entries(FRESH_FILE_SECRETS)) {
    assert.equal(
      entry.compose.effective[key],
      value,
      `${key} must interpolate from the current --env-file instead of stale inherited secrets`,
    );
  }
  assert.equal(entry.compose.effective.PI_KIT_DELEGATION_TOKEN, undefined);
  assertNoSecretValues(entry.args);
});

test("systemd and detached update dispatch subprocesses strip engine secrets", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t);
  mkdirSync(join(fixture.home, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(fixture.paths.serviceFile, "[Unit]\nDescription=host environment fixture\n");
  const runner = new SystemProcessRunner();
  const compose = new ComposeManager(process.cwd(), fixture.paths, runner);
  const manager = new SystemdManager(process.cwd(), fixture.paths, runner, compose);

  assert.equal(await manager.updateDispatchAvailable(), true);
  assert.equal(await manager.engineActive(), true);
  assert.deepEqual(await manager.restartEngineOnly(), { restarted: true });
  await manager.detachUpdateTransaction("123e4567-e89b-42d3-a456-426614174000");
  assert.deepEqual(await manager.stopEngine(), { stopped: true });
  assert.deepEqual(await manager.startEngineOnly(), { started: true });

  const entries = readLog(fixture.log);
  const systemdEntries = entries.filter((entry) => entry.name === "systemctl" || entry.name === "systemd-run");
  assert.ok(systemdEntries.some((entry) => entry.name === "systemd-run" && entry.args[0] === "--version"));
  const dispatch = systemdEntries.find((entry) => entry.name === "systemd-run"
    && entry.args.includes("--unit=pi-kit-update-123e4567e89b42d3a456426614174000"));
  assert.ok(dispatch, "expected detached update dispatch");
  assert.ok(systemdEntries.some((entry) => entry.name === "systemctl" && entry.args.includes("restart")));
  assert.ok(systemdEntries.some((entry) => entry.name === "systemctl" && entry.args.includes("stop")));
  assert.ok(systemdEntries.some((entry) => entry.name === "systemctl" && entry.args.includes("start")));

  const expectedXdg = fixture.expectedEnv.XDG_RUNTIME_DIR;
  const expectedDbus = fixture.expectedEnv.DBUS_SESSION_BUS_ADDRESS;
  const xdgArg = `--setenv=XDG_RUNTIME_DIR=${expectedXdg}`;
  const dbusArg = `--setenv=DBUS_SESSION_BUS_ADDRESS=${expectedDbus}`;
  const entrypointIndex = dispatch.args.indexOf(resolve(process.cwd(), "bin", "pi-kit.mjs"));
  assert.ok(dispatch.args.includes(xdgArg), "dispatched update must explicitly set XDG_RUNTIME_DIR");
  assert.ok(dispatch.args.includes(dbusArg), "dispatched update must explicitly set DBUS_SESSION_BUS_ADDRESS");
  assert.ok(dispatch.args.indexOf(xdgArg) < dispatch.args.indexOf(dbusArg));
  assert.ok(dispatch.args.indexOf(dbusArg) < entrypointIndex);
  for (const entry of systemdEntries) {
    assert.equal(entry.env.XDG_RUNTIME_DIR, expectedXdg, `${entry.name} must preserve XDG_RUNTIME_DIR`);
    assert.equal(entry.env.DBUS_SESSION_BUS_ADDRESS, expectedDbus, `${entry.name} must preserve DBUS_SESSION_BUS_ADDRESS`);
  }
  for (const entry of entries) {
    assertNoSecrets(entry.env);
    assertNoSecretValues(entry.env);
    assertFunctional(entry.env, fixture);
    assertNoSecretValues(entry.args);
  }
});

test("backup tar subprocess strips engine secrets and preserves host environment", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t);
  writeFileSync(join(fixture.state, "marker.txt"), "backup data\n");
  const service = new BackupService(
    fixture.paths,
    new SystemProcessRunner(),
    () => new Date("2026-12-21T12:00:00.000Z"),
  );
  const target = join(fixture.root, "backup.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.ok(result.bytes > 0);
  assert.ok(existsSync(target));

  const entries = readLog(fixture.log).filter((entry) => entry.name === "tar");
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry.env);
  assertNoSecretValues(entry.env);
  assertFunctional(entry.env, fixture);
  assert.equal(entry.args[0], "-czf");
  const temporary = entry.args[1];
  assert.notEqual(temporary, target);
  assert.equal(dirname(temporary), dirname(target));
  assert.ok(basename(temporary).startsWith(`.pi-kit-backup-${process.pid}-`));
  assert.match(basename(temporary), /^\.pi-kit-backup-\d+-[0-9a-f-]+\.tmp$/);
  assert.equal(entry.args[2], "-C");
  assert.equal(
    readdirSync(fixture.root).filter((name) => name.startsWith(".pi-kit-backup-")).length,
    0,
    "archive temp must be removed after commit",
  );
});

test("update readiness probe compose ps strips engine secrets and uses --env-file", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t, { envFileValues: FRESH_FILE_SECRETS });
  const settings = loadEngineSettings(fixture.paths, {});
  const probe = new SystemUpdateReadinessProbe(
    process.cwd(),
    fixture.paths,
    settings,
    new SystemProcessRunner(),
  );
  assert.equal(await probe.webServiceRunning(), true);

  const entries = readLog(fixture.log).filter((entry) => entry.name === "docker" && entry.args.includes("ps"));
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assertNoSecrets(entry.env);
  assertNoSecretValues(entry.env);
  assertFunctional(entry.env, fixture);
  assert.equal(entry.compose?.file, fixture.paths.envFile);
  for (const [key, value] of Object.entries(FRESH_FILE_SECRETS)) {
    assert.equal(entry.compose.effective[key], value);
  }
  assertNoSecretValues(entry.args);
});

test("delegation git probes strip engine secrets while resolving the repository base SHA", { timeout: 30_000 }, async (t) => {
  const fixture = setupHostFixture(t);
  const repo = createGitRepo(fixture.root);
  const initialSha = git(repo, ["rev-parse", "HEAD"]);
  const childRequests = [];
  const runtime = new PiDelegationRuntime(process.cwd(), fixture.paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    childRunner: {
      async run(request) {
        childRequests.push(request);
        return {
          status: "completed",
          output: "# Plan",
          stderr: "",
          exitCode: 0,
          error: null,
          failureReason: null,
          startedAt: "2026-12-21T12:00:00.000Z",
          finishedAt: "2026-12-21T12:00:00.000Z",
          supervision: [],
        };
      },
    },
  });
  const result = await runtime.run(
    "chat-host-env",
    runtime.validate({
      role: "developer",
      mode: "plan",
      directory: repo,
      task: "Plan the delegated host environment fixture.",
    }),
  );
  assert.equal(result.baseSha, initialSha);
  assert.equal(childRequests.length, 1);

  const entries = readLog(fixture.log).filter((entry) => entry.name === "git");
  assert.equal(entries.length, 2);
  assert.ok(entries.some((entry) => entry.args.join(" ") === "rev-parse --is-inside-work-tree"));
  assert.ok(entries.some((entry) => entry.args.join(" ") === "rev-parse HEAD"));
  for (const entry of entries) {
    assertNoSecrets(entry.env);
    assertNoSecretValues(entry.env);
    assertFunctional(entry.env, fixture);
  }
});
