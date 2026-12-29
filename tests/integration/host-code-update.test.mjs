import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { UpdateTransaction } from "../../dist/application/update-transaction.js";
import { AppError } from "../../dist/domain/errors.js";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { ComposeManager } from "../../dist/infrastructure/compose-manager.js";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { describeActivatedCli } from "../../dist/infrastructure/package-update-runner.js";
import { SystemProcessLiveness } from "../../dist/infrastructure/process-liveness.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import {
  ensureRuntimeConfig,
  loadEngineSettings,
  resolveRuntimePaths,
} from "../../dist/infrastructure/runtime-config.js";
import { SystemdManager } from "../../dist/infrastructure/systemd-manager.js";
import { readEnvValues, writeEnvFileAtomic } from "../../dist/infrastructure/env-file.js";
import { UpdateRepository } from "../../dist/infrastructure/update-repository.js";
import { SystemUpdateReadinessProbe } from "../../dist/infrastructure/update-probe.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";
import {
  CODE_UPDATE_STEPS,
  UPDATE_RUNNER_MARKER,
} from "../../dist/domain/update.js";

const REAL_GIT = "/usr/bin/git";
const OPERATION_ID_PATTERN = /^[0-9a-f-]{36}$/;
const ENGINE_TOKEN = "e".repeat(64);
const WEB_TOKEN = "w".repeat(64);
const SEARXNG_SECRET = "searxng-secret-value";
const CLOUDFLARE_TOKEN = "cloudflare-token-value";
const DELEGATION_TOKEN = "delegation-secret-value";
const NEXT_VERSION = "9.9.9-updated";
const UPDATE_SOURCE = "git:github.com/KrohEsteban/pi-kit";

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function git(cwd, args) {
  return execFileSync(REAL_GIT, args, {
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
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeRepository(context) {
  const packageRoot = context.packageRoot;
  mkdirSync(packageRoot, { recursive: true });
  for (const entry of ["bin", "src", "roles", "service", ".docker"]) {
    cpSync(resolve(entry), join(packageRoot, entry), { recursive: true });
  }
  cpSync(resolve("package.json"), join(packageRoot, "package.json"));
  cpSync(resolve("package-lock.json"), join(packageRoot, "package-lock.json"));
  // Load the built engine directly in the fixture so integration runs do not pay
  // jiti transpilation on every packageRoot CLI invocation.
  writeExecutable(
    join(packageRoot, "bin", "pi-kit.mjs"),
    "#!/usr/bin/env node\nimport \"../dist/cli.js\";\n",
  );
  writeFileSync(join(packageRoot, ".gitignore"), "node_modules\ndist\n");
  git(packageRoot, ["init", "-q"]);
  git(packageRoot, ["config", "user.email", "test@example.com"]);
  git(packageRoot, ["config", "user.name", "Pi Kit Test"]);
  git(packageRoot, ["add", "."]);
  git(packageRoot, ["commit", "-qm", "initial"]);
  cpSync(resolve("dist"), join(packageRoot, "dist"), { recursive: true });
  symlinkSync(resolve("node_modules"), join(packageRoot, "node_modules"), "dir");
}

function systemdRunScript(context) {
  return `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const configPath = ${JSON.stringify(context.configPath)};
const eventLog = ${JSON.stringify(context.eventLog)};
const pidLog = ${JSON.stringify(context.pidLog)};
const localBin = ${JSON.stringify(context.localBin)};
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const args = process.argv.slice(2);
const append = (event) => fs.appendFileSync(eventLog, JSON.stringify(event) + "\\n");
if (args[0] === "--version") {
  append({ kind: "systemd-run", probe: true, args });
  if (config.systemdRunVersionFail) {
    process.stderr.write("systemd-run unavailable TOKEN=version-secret\\n");
    process.exit(1);
  }
  process.stdout.write("systemd 257\\n");
  process.exit(0);
}
append({ kind: "systemd-run", args });
if (config.systemdRunDispatchFail) {
  process.stderr.write("Failed to connect to bus TOKEN=dispatch-secret https://user:pass@host/x\\n");
  process.exit(1);
}
if (config.systemdRunExec === false) process.exit(0);
let workdir = process.cwd();
const env = {};
let index = 0;
for (; index < args.length; index += 1) {
  const arg = args[index];
  if (arg.startsWith("--working-directory=")) {
    workdir = arg.slice(20);
    continue;
  }
  if (arg.startsWith("--setenv=")) {
    const pair = arg.slice(9);
    const equals = pair.indexOf("=");
    if (equals > 0) env[pair.slice(0, equals)] = pair.slice(equals + 1);
    continue;
  }
  if (arg.startsWith("--")) continue;
  break;
}
// Ensure fixture fakes win and never fall back to a host pi in the Node bin directory
// that systemd-run places first in PATH.
env.PATH = localBin + ":/usr/local/bin:/usr/bin:/bin";
const command = args[index];
const commandArgs = args.slice(index + 1);
const child = spawn(command, commandArgs, {
  cwd: workdir,
  env,
  detached: true,
  stdio: "ignore",
});
fs.appendFileSync(pidLog, child.pid + "\\n");
append({ kind: "detached", pid: child.pid });
child.unref();
process.exit(0);
`;
}

function systemctlScript(context) {
  return `#!${process.execPath}
const fs = require("node:fs");
const configPath = ${JSON.stringify(context.configPath)};
const stateFile = ${JSON.stringify(context.stateFile)};
const eventLog = ${JSON.stringify(context.eventLog)};
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const args = process.argv.slice(2);
const append = (event) => fs.appendFileSync(eventLog, JSON.stringify(event) + "\\n");
const readState = () => {
  try {
    const value = fs.readFileSync(stateFile, "utf8").trim();
    return value.length > 0 ? value : "inactive";
  } catch {
    return "inactive";
  }
};
const writeState = (value) => fs.writeFileSync(stateFile, value);
const hasUserBus = () => {
  const xdg = (process.env.XDG_RUNTIME_DIR ?? "").trim();
  const dbus = (process.env.DBUS_SESSION_BUS_ADDRESS ?? "").trim();
  return xdg.length > 0 || dbus.length > 0;
};
const failMissingBus = () => {
  process.stderr.write("Failed to connect to user bus: both XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are missing\\n");
  process.exit(1);
};
append({ kind: "systemctl", args, state: readState(), env: { ...process.env } });
if (args[0] === "--user" && args[1] === "is-active") {
  if (readState() === "active") {
    process.stdout.write("active\\n");
    process.exit(0);
  }
  process.stdout.write("inactive\\n");
  process.exit(3);
}
if (args[0] === "--user" && args[1] === "stop") {
  if (config.stopFail) {
    process.stderr.write("simulated stop failure TOKEN=stop-secret\\n");
    process.exit(1);
  }
  if (!config.stopStuck) writeState("inactive");
  process.exit(0);
}
if (args[0] === "--user" && args[1] === "start") {
  if (!hasUserBus()) failMissingBus();
  if (config.startFail) {
    process.stderr.write("simulated start failure TOKEN=start-secret\\n");
    process.exit(1);
  }
  writeState("active");
  process.exit(0);
}
if (args[0] === "--user" && args[1] === "restart") {
  if (!hasUserBus()) failMissingBus();
  if (config.restartFail) {
    process.stderr.write("simulated restart failure\\n");
    process.exit(1);
  }
  writeState("active");
  process.exit(0);
}
process.exit(0);
`;
}

function dockerScript(context) {
  return `#!${process.execPath}
const fs = require("node:fs");
const configPath = ${JSON.stringify(context.configPath)};
const eventLog = ${JSON.stringify(context.eventLog)};
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const args = process.argv.slice(2);
const append = (event) => fs.appendFileSync(eventLog, JSON.stringify(event) + "\\n");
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
append({ kind: "docker", args });
if (args.includes("ps")) {
  if (config.psFail === true) {
    process.stderr.write("simulated compose ps failure TOKEN=ps-secret https://user:pass@host/x\\n");
    process.exit(1);
  }
  if (config.webRunning !== false) process.stdout.write("web\\n");
  process.exit(0);
}
if (args.includes("up")) {
  const profileIndex = args.indexOf("--profile");
  const tunnel = profileIndex >= 0 && args[profileIndex + 1] === "tunnel";
  append({ kind: "docker-up", args, tunnel });
  if (config.dockerUpFail) {
    process.stderr.write("simulated compose failure TOKEN=compose-secret\\n");
    process.exit(1);
  }
  const ticks = Number(config.dockerUpDelayTicks ?? 0);
  if (ticks <= 0) process.exit(0);
  let elapsed = 0;
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(143));
  const timer = setInterval(() => {
    elapsed += 1;
    if (elapsed >= ticks) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 100);
  return;
}
process.exit(0);
`;
}

function fakePiScript(context) {
  return `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const configPath = ${JSON.stringify(context.configPath)};
const eventLog = ${JSON.stringify(context.eventLog)};
const packageRoot = ${JSON.stringify(context.packageRoot)};
const realGit = ${JSON.stringify(REAL_GIT)};
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const args = process.argv.slice(2);
const append = (event) => fs.appendFileSync(eventLog, JSON.stringify(event) + "\\n");
if (args[0] === "--version") {
  process.stdout.write("pi 1.10.0\\n");
  process.exit(0);
}
append({ kind: "pi", args, cwd: process.cwd(), env: process.env });
function runGit(gitArgs) {
  const result = spawnSync(realGit, gitArgs, {
    cwd: packageRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Pi Kit Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Pi Kit Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || "real git failed");
    process.exit(1);
  }
  return result.stdout;
}
function performUpdate() {
  const mode = config.piUpdateMode ?? "success";
  const manifestPath = packageRoot + "/package.json";
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const nextVersion = config.nextVersion ?? ${JSON.stringify(NEXT_VERSION)};
  if (manifest.version === nextVersion && fs.existsSync(packageRoot + "/updated-marker.txt")) {
    process.exit(0);
  }
  manifest.version = nextVersion;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
  fs.writeFileSync(packageRoot + "/updated-marker.txt", "updated by fake pi\\n");
  const stagedPaths = ["package.json", "updated-marker.txt"];
  if (mode === "remove-entrypoint") {
    fs.rmSync(packageRoot + "/bin/pi-kit.mjs", { force: true });
    stagedPaths.push("bin/pi-kit.mjs");
  }
  runGit(["add", ...stagedPaths]);
  runGit(["commit", "-qm", "fake pi update"]);
  if (mode === "success" || mode === "mixed" || mode === "remove-entrypoint") {
    const lockPath = packageRoot + "/package-lock.json";
    fs.writeFileSync(lockPath, fs.readFileSync(lockPath, "utf8") + "\\n");
  }
  if (mode === "mixed") {
    const dirtyManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    dirtyManifest.dirty = "preserve-me";
    fs.writeFileSync(manifestPath, JSON.stringify(dirtyManifest, null, 2) + "\\n");
    fs.appendFileSync(packageRoot + "/roles/AGENTS.md", "\\nlocal change preserved\\n");
  }
  process.exit(0);
}
if (args[0] !== "update") process.exit(0);
if (config.piFailMode === "nonzero") {
  process.stderr.write("fatal TOKEN=super-secret https://user:pass@host/x\\n");
  process.exit(1);
}
const delayTicks = Number(config.piUpdateDelayTicks ?? 0);
if (delayTicks > 0) {
  let elapsed = 0;
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(143));
  const timer = setInterval(() => {
    elapsed += 1;
    if (elapsed >= delayTicks) {
      clearInterval(timer);
      performUpdate();
    }
  }, 100);
} else {
  performUpdate();
}
`;
}

function fakeGitScript(context) {
  return `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const configPath = ${JSON.stringify(context.configPath)};
const eventLog = ${JSON.stringify(context.eventLog)};
const realGit = ${JSON.stringify(REAL_GIT)};
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const args = process.argv.slice(2);
const append = (event) => fs.appendFileSync(eventLog, JSON.stringify(event) + "\\n");
if (args[0] === "--version") {
  process.stdout.write("git version 2.47\\n");
  process.exit(0);
}
append({ kind: "git", args, envKeys: Object.keys(process.env).sort() });
if (args.includes("status") && args.includes("--untracked-files=no") && config.gitFailStatus) {
  process.stderr.write("simulated status failure TOKEN=status-secret\\n");
  process.exit(1);
}
if (args.includes("restore") && config.gitFailRestore) {
  process.stderr.write("simulated restore failure TOKEN=restore-secret\\n");
  process.exit(1);
}
const result = spawnSync(realGit, args, { encoding: "utf8", env: process.env });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status === null ? 1 : result.status);
`;
}

async function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-host-code-update-"));
  const home = join(root, "state");
  const localBin = join(root, ".local", "bin");
  mkdirSync(localBin, { recursive: true });
  const context = {
    root,
    home,
    localBin,
    packageRoot: join(root, "package"),
    eventLog: join(root, "events.log"),
    eventsLog: join(root, "events.log"),
    pidLog: join(root, "pids.log"),
    configPath: join(root, "fake-config.json"),
    stateFile: join(root, "engine-state.txt"),
    children: [],
    servers: [],
    health: { engine: options.engineHealthy ?? true, web: options.webHealthy ?? true },
  };
  writeFileSync(context.eventsLog, "");
  writeFileSync(context.pidLog, "");
  writeFileSync(context.configPath, JSON.stringify({ webRunning: true }));
  writeFileSync(context.stateFile, options.engineActive === false ? "inactive" : "active");
  writeRepository(context);
  for (const [name, content] of [
    ["systemd-run", systemdRunScript(context)],
    ["systemctl", systemctlScript(context)],
    ["docker", dockerScript(context)],
    ["pi", fakePiScript(context)],
    ["git", fakeGitScript(context)],
    ["gh", "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'gh version 2.97'; exit 0; fi\nexit 1\n"],
  ]) {
    writeExecutable(join(localBin, name), content);
  }
  context.paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: root });
  ensureRuntimeConfig(context.paths);
  mkdirSync(join(root, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(context.paths.serviceFile, "[Unit]\nDescription=test engine\n");
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (
      key.startsWith("PI_KIT_")
      || key === "PI_CODING_AGENT_DIR"
      || key === "XDG_RUNTIME_DIR"
      || key === "DBUS_SESSION_BUS_ADDRESS"
    ) delete baseEnv[key];
  }
  Object.assign(baseEnv, {
    HOME: root,
    PI_KIT_HOME: home,
    PATH: `${localBin}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
  });
  context.busEnv = options.omitBusEnv === true ? {} : {
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "bus")}`,
  };
  Object.assign(baseEnv, context.busEnv);
  context.env = baseEnv;

  const appendEvent = (event) => appendFileSync(context.eventsLog, `${JSON.stringify(event)}\n`);
  const startProbeServer = async (kind, healthy) => {
    const server = createServer((request, response) => {
      appendEvent({ kind: `probe-${kind}`, url: request.url });
      if (!healthy()) {
        response.writeHead(503, { "content-type": "text/plain", connection: "close" });
        response.end("down");
        return;
      }
      if (kind === "engine") {
        response.writeHead(200, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ ok: true }));
      } else {
        response.writeHead(200, { "content-type": "text/plain", connection: "close" });
        response.end("ok");
      }
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    context.servers.push(server);
    return server.address().port;
  };
  const enginePort = await startProbeServer("engine", () => context.health.engine);
  const webPort = await startProbeServer("web", () => context.health.web);
  const envValues = readEnvValues(context.paths.envFile);
  envValues.set("PI_KIT_ENGINE_BIND", "127.0.0.1");
  envValues.set("PI_KIT_ENGINE_PORT", String(enginePort));
  envValues.set("PI_KIT_WEB_PORT", String(webPort));
  envValues.set("PI_KIT_ENGINE_TOKEN", ENGINE_TOKEN);
  envValues.set("PI_KIT_WEB_TOKEN", WEB_TOKEN);
  envValues.set("SEARXNG_SECRET", SEARXNG_SECRET);
  envValues.set("CLOUDFLARED_TOKEN", CLOUDFLARE_TOKEN);
  writeEnvFileAtomic(context.paths.envFile, envValues);
  context.engineProbePort = enginePort;
  context.webProbePort = webPort;

  t.after(async () => {
    for (const server of context.servers) {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolvePromise) => server.close(resolvePromise));
    }
    for (const child of context.children) await stopChild(child);
    const rawPids = readFileSync(context.pidLog, "utf8").trim();
    if (rawPids.length > 0) {
      for (const line of rawPids.split("\n")) {
        const pid = Number(line.trim());
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The detached runner already exited.
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return context;
}

function setConfig(context, patch) {
  const current = JSON.parse(readFileSync(context.configPath, "utf8"));
  writeFileSync(context.configPath, JSON.stringify({ ...current, ...patch }));
}

function setEngineState(context, state) {
  writeFileSync(context.stateFile, state);
}

function readEvents(context) {
  const raw = readFileSync(context.eventsLog, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function lines(path) {
  const content = readFileSync(path, "utf8").trim();
  return content.length === 0 ? [] : content.split("\n");
}

function runPackageCli(context, args, extraEnv = {}) {
  return spawnSync(process.execPath, [join(context.packageRoot, "bin", "pi-kit.mjs"), ...args], {
    cwd: context.root,
    env: { ...context.env, ...extraEnv },
    encoding: "utf8",
    timeout: 40_000,
  });
}

function inEngineServiceCgroup() {
  try {
    return readFileSync("/proc/self/cgroup", "utf8")
      .split(/\r?\n/)
      .some((line) => line.split(":").slice(2).join(":").split("/").includes("pi-kit-engine.service"));
  } catch {
    return false;
  }
}

function runExternalPackageCli(context, args, extraEnv = {}) {
  const hostSystemdRun = ["/usr/bin/systemd-run", "/bin/systemd-run"].find((candidate) => existsSync(candidate));
  if (!inEngineServiceCgroup() || hostSystemdRun === undefined) {
    return runPackageCli(context, args, extraEnv);
  }
  return spawnSync(
    hostSystemdRun,
    [
      "--user",
      "--scope",
      "--quiet",
      "--",
      process.execPath,
      join(context.packageRoot, "bin", "pi-kit.mjs"),
      ...args,
    ],
    {
      cwd: context.root,
      env: { ...context.env, ...extraEnv },
      encoding: "utf8",
      timeout: 40_000,
    },
  );
}

function inChatEnv() {
  return {
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "chat-1",
    PI_KIT_ENGINE_TOKEN: ENGINE_TOKEN,
    PI_KIT_WEB_TOKEN: WEB_TOKEN,
    SEARXNG_SECRET,
    CLOUDFLARED_TOKEN: CLOUDFLARE_TOKEN,
    PI_KIT_DELEGATION_TOKEN: DELEGATION_TOKEN,
  };
}

function openRepositories(context) {
  return {
    updates: new UpdateRepository(context.paths.databaseFile),
    chats: new ChatRepository(context.paths.databaseFile),
  };
}

function notifications(context) {
  const repository = new NotificationRepository(context.paths.databaseFile);
  try {
    return repository.list({ limit: 50 });
  } finally {
    repository.close();
  }
}

function seedChat(context, chatId = "chat-1") {
  const chats = new ChatRepository(context.paths.databaseFile);
  try {
    chats.create({
      id: chatId,
      title: `Chat ${chatId}`,
      createdAt: "2026-12-14T12:00:00.000Z",
      updatedAt: "2026-12-14T12:00:00.000Z",
      busy: false,
    });
  } finally {
    chats.close();
  }
}

function seedOperation(context, {
  operationId,
  kind = "update",
  chatId = "chat-1",
  tunnel = false,
  createdAt = "2026-12-14T12:00:00.000Z",
  status = "scheduled",
  runner = null,
  finishedAt = "2026-12-14T12:00:02.000Z",
  errorCode = null,
  errorMessage = null,
  clearActiveKey = false,
  startFirstStep = false,
}) {
  const updates = new UpdateRepository(context.paths.databaseFile);
  try {
    updates.insertScheduled({
      operationId,
      kind,
      tunnel,
      packageRoot: context.packageRoot,
      chatId,
      sessionId: chatId,
      createdAt,
    });
    if (status === "running" || status === "succeeded" || status === "failed") {
      const startedAt = "2026-12-14T12:00:01.000Z";
      const identity = runner ?? { pid: 777, starttime: "1", bootId: "boot-a" };
      assert.equal(updates.markRunning(operationId, identity, startedAt), true);
      if (startFirstStep) {
        const first = kind === "update" ? "stop-engine" : "refresh-links";
        updates.startStep(operationId, first, startedAt);
      }
    }
    if (status === "succeeded" || status === "failed") {
      updates.finishOperation(operationId, { status, errorCode, errorMessage, finishedAt });
    }
  } finally {
    updates.close();
  }
  if (clearActiveKey) {
    const database = new DatabaseSync(context.paths.databaseFile);
    try {
      database.prepare("UPDATE update_operations SET active_key = NULL WHERE id = ?").run(operationId);
    } finally {
      database.close();
    }
  }
}

async function waitFor(check, description, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function waitForTerminal(updates, operationId, timeoutMs = 25_000) {
  return waitFor(() => {
    const operation = updates.findById(operationId);
    return operation !== null
      && ["succeeded", "failed", "cancelled", "interrupted"].includes(operation.status)
      ? operation
      : null;
  }, `operation ${operationId} completion`, timeoutMs);
}

const TEST_RUNNER_IDENTITY = { pid: 777, starttime: "1", bootId: "boot-a" };

function prepareUpdateActivation(context, operationId) {
  const updates = new UpdateRepository(context.paths.databaseFile);
  try {
    updates.insertScheduled({
      operationId,
      kind: "update",
      tunnel: false,
      packageRoot: context.packageRoot,
      chatId: "chat-1",
      sessionId: "chat-1",
      createdAt: "2026-12-14T12:00:00.000Z",
    });
    const startedAt = "2026-12-14T12:00:01.000Z";
    assert.equal(updates.markRunning(operationId, TEST_RUNNER_IDENTITY, startedAt), true);
    for (const step of ["stop-engine", "package-update", "reconcile-lockfile"]) {
      updates.startStep(operationId, step, startedAt);
      updates.finishStep(operationId, step, {
        status: "succeeded",
        finishedAt: startedAt,
        exitCode: 0,
        summary: `${step} ok`,
      });
    }
    updates.setCurrentStep(operationId, "reload-cli");
    updates.startStep(operationId, "reload-cli", startedAt);
    updates.setRevisions(operationId, {
      previousRevision: "rev-old",
      currentRevision: "rev-new",
    });
  } finally {
    updates.close();
  }
}

function createRealUpdateTransaction(context) {
  const runner = new SystemProcessRunner();
  const packageRoot = context.packageRoot;
  const compose = new ComposeManager(packageRoot, context.paths, runner);
  const systemd = new SystemdManager(packageRoot, context.paths, runner);
  const settings = loadEngineSettings(context.paths, context.env);
  const probe = new SystemUpdateReadinessProbe(packageRoot, context.paths, settings, runner);
  const store = new UpdateRepository(context.paths.databaseFile);
  const transaction = new UpdateTransaction({
    store,
    probe,
    host: {
      refreshLinks: () => systemd.refreshLinks(),
      composeUp: async (tunnel, runSignal) => {
        await compose.start(tunnel, runSignal);
      },
      engineUnitActive: () => systemd.engineActive(),
      restartEngine: async (runSignal) => {
        const result = await systemd.restartEngineOnly(runSignal);
        if (!result.restarted) {
          throw new AppError(
            "systemd_restart_failed",
            "pi-kit-engine.service is not active; start it with pi-kit service install or run pi-kit restart from an external terminal",
            500,
          );
        }
      },
      stopEngine: (runSignal) => systemd.stopEngine(runSignal),
      startEngine: async (runSignal) => {
        await systemd.startEngineOnly(runSignal);
      },
      readRevision: async () => null,
      runPackageUpdate: async () => {},
      reconcileLockfile: async () => "package-lock.json clean",
      validateNewEntrypoint: () => {},
      activateCli: async (operationId) => {
        throw new AppError(
          "update_activate_failed",
          `unexpected CLI activation for ${operationId}`,
          500,
        );
      },
      describeActivatedCli: (operation) => describeActivatedCli(
        packageRoot,
        operation.currentRevision,
      ),
    },
    selfIdentity: () => TEST_RUNNER_IDENTITY,
    verifyTimeoutMs: 400,
    verifyIntervalMs: 25,
    webProbeIntervalMs: 100,
  });
  return { transaction, store };
}

async function withRealHostEnv(context, run) {
  const previousPath = process.env.PATH;
  const previousWebPort = process.env.PI_KIT_WEB_PORT;
  const previousXdg = process.env.XDG_RUNTIME_DIR;
  const previousDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.PATH = `${context.localBin}:${previousPath ?? "/usr/local/bin:/usr/bin:/bin"}`;
  delete process.env.PI_KIT_WEB_PORT;
  if (context.busEnv.XDG_RUNTIME_DIR === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = context.busEnv.XDG_RUNTIME_DIR;
  if (context.busEnv.DBUS_SESSION_BUS_ADDRESS === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
  else process.env.DBUS_SESSION_BUS_ADDRESS = context.busEnv.DBUS_SESSION_BUS_ADDRESS;
  try {
    return await run();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousWebPort === undefined) delete process.env.PI_KIT_WEB_PORT;
    else process.env.PI_KIT_WEB_PORT = previousWebPort;
    if (previousXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousXdg;
    if (previousDbus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = previousDbus;
  }
}

async function assertFailedUpdateDelivery(context, t, store, operationId) {
  const chats = new ChatRepository(context.paths.databaseFile);
  t.after(() => chats.close());
  await startEngine(t, context);
  await waitFor(
    () => store.findById(operationId).noticeDelivery === "delivered",
    "failed update notice delivered",
  );
  const notices = chats.listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].operationId, operationId);
  assert.equal(notices[0].title, "Host update failed");
  assert.equal(notices[0].level, "error");
  assert.match(notices[0].body, /update_verify_failed/);
  assert.ok(!/succeeded/i.test(notices[0].title));
  const published = notifications(context).filter((notification) => notification.source === "update");
  assert.equal(published.length, 1);
  assert.equal(published[0].title, "Host update failed");
  assert.equal(published[0].level, "error");
  assert.equal(published[0].ref, "/?chat=chat-1");
  assert.match(published[0].body, /update_verify_failed/);
  assert.ok(!/succeeded/i.test(published[0].title));
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const port = server.address().port;
  await new Promise((resolvePromise) => server.close(resolvePromise));
  return port;
}

async function startEngine(t, context) {
  const port = await freePort();
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...context.env,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: ENGINE_TOKEN,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  context.children.push(child);
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, `engine health: ${stderr}`);
  return {
    child,
    baseUrl,
    headers: { authorization: `Bearer ${ENGINE_TOKEN}` },
  };
}

function parseStderrJsonLines(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function parseCliError(stderr, code) {
  const error = parseStderrJsonLines(stderr)
    .find((entry) => entry.event === undefined && entry.code === code);
  if (error === undefined) throw new Error(`Missing CLI error ${code} in stderr: ${stderr}`);
  return error;
}

function parseSseEvents(text) {
  return text.split("\n\n").flatMap((block) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (data.length === 0) return [];
    try {
      return [JSON.parse(data)];
    } catch {
      return [];
    }
  });
}

async function openEvents(baseUrl, headers) {
  const response = await fetch(`${baseUrl}/v1/events`, { headers });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = { text: "" };
  const reading = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        state.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // Reader cancelled at teardown.
    }
  })();
  return {
    state,
    async close() {
      await reader.cancel();
      await reading;
    },
  };
}

function findEventIndex(events, predicate) {
  return events.findIndex(predicate);
}

test("detached /pi-kit update --tunnel updates the package, restores only the lockfile, execve's the new CLI, verifies, and delivers one notice/notification", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  seedChat(context);
  const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  const oldLock = readFileSync(join(context.packageRoot, "package-lock.json"), "utf8");

  const result = runPackageCli(context, ["update", "--tunnel"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);
  assert.equal(response.tunnel, true);
  assert.match(response.operationId, OPERATION_ID_PATTERN);

  const { updates, chats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => chats.close());
  const operation = await waitForTerminal(updates, response.operationId);
  const steps = updates.listSteps(response.operationId);
  assert.equal(operation.status, "succeeded", JSON.stringify({
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    steps,
  }));
  assert.equal(operation.kind, "update");
  assert.equal(operation.tunnel, true);
  assert.equal(operation.chatId, "chat-1");
  assert.equal(operation.sessionId, "chat-1");
  assert.equal(operation.errorCode, null);
  assert.equal(operation.activeKey, null);
  assert.equal(operation.currentStep, null);
  const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  assert.notEqual(newRevision, oldRevision);
  assert.equal(operation.previousRevision, oldRevision);
  assert.equal(operation.currentRevision, newRevision);
  assert.deepEqual(steps.map((step) => step.name), [...CODE_UPDATE_STEPS]);
  assert.ok(steps.every((step) => step.status === "succeeded"));
  assert.ok(steps.every((step) => step.exitCode === 0 && step.startedAt !== null && step.finishedAt !== null));
  assert.ok(steps.every((step) => step.summary.length > 0 && step.summary.length <= 500));
  const reload = steps.find((step) => step.name === "reload-cli");
  assert.match(reload.summary, new RegExp(UPDATE_RUNNER_MARKER));
  assert.match(reload.summary, /version=9\.9\.9-updated/);
  assert.ok(reload.summary.includes(`root=${context.packageRoot}`), reload.summary);
  assert.ok(reload.summary.includes(`revision=${newRevision}`), reload.summary);

  const events = readEvents(context);
  const dispatches = events.filter((event) => event.kind === "systemd-run" && event.probe !== true);
  assert.equal(dispatches.length, 1);
  const dispatchArgs = dispatches[0].args;
  assert.ok(dispatchArgs.includes("--user"));
  assert.ok(dispatchArgs.includes("--collect"));
  assert.ok(dispatchArgs.includes("--quiet"));
  assert.ok(dispatchArgs.includes("--service-type=exec"));
  assert.ok(dispatchArgs.includes(`--unit=pi-kit-update-${response.operationId.replaceAll("-", "")}`));
  assert.ok(dispatchArgs.includes(`--working-directory=${context.paths.home}`));
  assert.ok(dispatchArgs.includes(`--setenv=HOME=${context.root}`));
  assert.ok(dispatchArgs.includes(`--setenv=PI_KIT_HOME=${context.paths.home}`));
  assert.ok(dispatchArgs.includes(`--setenv=PI_CODING_AGENT_DIR=${context.paths.agentDirectory}`));
  assert.ok(dispatchArgs.some((arg) => arg.startsWith("--setenv=PATH=")));
  assert.ok(dispatchArgs.includes(`--setenv=XDG_RUNTIME_DIR=${context.busEnv.XDG_RUNTIME_DIR}`));
  assert.ok(dispatchArgs.includes(`--setenv=DBUS_SESSION_BUS_ADDRESS=${context.busEnv.DBUS_SESSION_BUS_ADDRESS}`));
  assert.ok(
    dispatchArgs.indexOf(`--setenv=XDG_RUNTIME_DIR=${context.busEnv.XDG_RUNTIME_DIR}`)
      < dispatchArgs.indexOf(`--setenv=DBUS_SESSION_BUS_ADDRESS=${context.busEnv.DBUS_SESSION_BUS_ADDRESS}`),
  );
  assert.ok(
    dispatchArgs.indexOf(`--setenv=DBUS_SESSION_BUS_ADDRESS=${context.busEnv.DBUS_SESSION_BUS_ADDRESS}`)
      < dispatchArgs.indexOf(join(context.packageRoot, "bin", "pi-kit.mjs")),
  );
  assert.equal(dispatchArgs.at(-4), join(context.packageRoot, "bin", "pi-kit.mjs"));
  assert.deepEqual(dispatchArgs.slice(-3), ["internal", "update-run", response.operationId]);
  assert.ok(events.some((event) => event.kind === "systemd-run" && event.probe === true));

  const stopIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("stop")
  ));
  const piIndex = findEventIndex(events, (event) => (
    event.kind === "pi" && event.args[0] === "update"
  ));
  const restoreIndex = findEventIndex(events, (event) => (
    event.kind === "git" && event.args.includes("restore")
  ));
  const dockerUpIndex = findEventIndex(events, (event) => event.kind === "docker-up");
  const startIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("start")
  ));
  const verifyEngineIndex = findEventIndex(events, (event) => event.kind === "probe-engine");
  const verifyWebIndex = findEventIndex(events, (event) => event.kind === "probe-web");
  assert.ok(stopIndex >= 0 && piIndex > stopIndex && restoreIndex > piIndex, JSON.stringify(events, null, 2));
  assert.ok(dockerUpIndex > restoreIndex, "Compose starts after lockfile reconciliation and new CLI activation");
  assert.ok(startIndex > dockerUpIndex, "engine starts after Compose");
  assert.ok(verifyEngineIndex > startIndex, "engine health is verified after start");
  assert.ok(verifyWebIndex > startIndex, "web health is verified after start");
  const dockerUp = events[dockerUpIndex];
  assert.equal(dockerUp.tunnel, true);
  assert.ok(dockerUp.args.includes("--profile"));
  assert.ok(dockerUp.args.includes("tunnel"));

  const piCalls = events.filter((event) => event.kind === "pi" && event.args[0] === "update");
  assert.equal(piCalls.length, 1);
  const piCall = piCalls[0];
  assert.deepEqual(piCall.args, ["update", UPDATE_SOURCE]);
  assert.ok(!piCall.args.includes("--all") && !piCall.args.includes("--self"));
  assert.equal(piCall.cwd, context.paths.home);
  assert.deepEqual(Object.keys(piCall.env).sort(), [
    "DBUS_SESSION_BUS_ADDRESS",
    "HOME",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "PI_KIT_HOME",
    "XDG_RUNTIME_DIR",
  ]);
  assert.equal(piCall.env.HOME, context.root);
  assert.equal(piCall.env.PI_KIT_HOME, context.paths.home);
  assert.equal(piCall.env.PI_CODING_AGENT_DIR, context.paths.agentDirectory);
  assert.equal(piCall.env.XDG_RUNTIME_DIR, context.busEnv.XDG_RUNTIME_DIR);
  assert.equal(piCall.env.DBUS_SESSION_BUS_ADDRESS, context.busEnv.DBUS_SESSION_BUS_ADDRESS);
  const piEnvText = JSON.stringify(piCall.env);
  for (const secret of [ENGINE_TOKEN, WEB_TOKEN, SEARXNG_SECRET, CLOUDFLARE_TOKEN, DELEGATION_TOKEN]) {
    assert.ok(!piEnvText.includes(secret), "pi update must not receive secrets");
  }
  assert.ok(!piEnvText.includes("PI_KIT_ENGINE_TOKEN"));
  assert.ok(!piEnvText.includes("PI_KIT_WEB_TOKEN"));
  assert.ok(!piEnvText.includes("PI_KIT_DELEGATION_TOKEN"));

  const systemctlCalls = events.filter((event) => event.kind === "systemctl");
  assert.ok(systemctlCalls.some((event) => event.args.includes("start")));
  for (const call of systemctlCalls) {
    const text = JSON.stringify(call.env);
    for (const secret of [ENGINE_TOKEN, WEB_TOKEN, SEARXNG_SECRET, CLOUDFLARE_TOKEN, DELEGATION_TOKEN]) {
      assert.ok(!text.includes(secret), "systemctl must not receive engine secrets");
    }
    for (const key of ["PI_KIT_ENGINE_TOKEN", "PI_KIT_WEB_TOKEN", "SEARXNG_SECRET", "CLOUDFLARED_TOKEN", "PI_KIT_DELEGATION_TOKEN"]) {
      assert.ok(!(key in call.env), `${key} must not be present in systemctl env`);
    }
  }
  const startCall = systemctlCalls.find((event) => event.args.includes("start"));
  assert.deepEqual(Object.keys(startCall.env).sort(), [
    "DBUS_SESSION_BUS_ADDRESS",
    "HOME",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "PI_KIT_HOME",
    "XDG_RUNTIME_DIR",
  ]);
  assert.equal(startCall.env.XDG_RUNTIME_DIR, context.busEnv.XDG_RUNTIME_DIR);
  assert.equal(startCall.env.DBUS_SESSION_BUS_ADDRESS, context.busEnv.DBUS_SESSION_BUS_ADDRESS);

  const restores = events.filter((event) => event.kind === "git" && event.args.includes("restore"));
  assert.equal(restores.length, 1);
  const restoreArgs = restores[0].args;
  assert.ok(restoreArgs.includes("--source=HEAD"));
  assert.ok(restoreArgs.includes("--staged"));
  assert.ok(restoreArgs.includes("--worktree"));
  assert.equal(restoreArgs.at(-1), "package-lock.json");
  assert.ok(!restoreArgs.includes("package.json"));
  assert.equal(git(context.packageRoot, ["status", "--porcelain=v1"]), "");
  assert.equal(readFileSync(join(context.packageRoot, "package-lock.json"), "utf8"), oldLock);
  assert.equal(JSON.parse(readFileSync(join(context.packageRoot, "package.json"), "utf8")).version, NEXT_VERSION);

  const doctorRun = runPackageCli(context, ["doctor"]);
  assert.equal(doctorRun.status, 0, doctorRun.stderr || doctorRun.stdout);
  const doctorChecks = JSON.parse(doctorRun.stdout);
  const updateCheck = doctorChecks.find((check) => check.name === "update-operation");
  assert.ok(updateCheck);
  assert.equal(updateCheck.ok, true);
  assert.match(updateCheck.detail, new RegExp(`status=succeeded id=${response.operationId} kind=update`));
  assert.match(updateCheck.detail, new RegExp(`previous=${oldRevision} current=${newRevision}`));

  const engine = await startEngine(t, context);
  await waitFor(() => updates.findById(response.operationId).noticeDelivery === "delivered", "notice delivery");
  const notices = chats.listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].operationId, response.operationId);
  assert.equal(notices[0].title, "Host update succeeded");
  assert.equal(notices[0].level, "info");
  assert.match(notices[0].body, /Kind: update/);
  assert.match(notices[0].body, /stop-engine: succeeded/);
  assert.match(notices[0].body, /package-update: succeeded/);
  assert.match(notices[0].body, /reconcile-lockfile: succeeded/);
  assert.match(notices[0].body, new RegExp(`reload-cli: succeeded.*${UPDATE_RUNNER_MARKER}`));
  assert.match(notices[0].body, /refresh-links: succeeded - Refreshed runtime config, launcher, and shared instructions/);
  assert.match(notices[0].body, /compose-up: succeeded/);
  assert.match(notices[0].body, /start-engine: succeeded/);
  assert.match(notices[0].body, /verify: succeeded/);

  const published = notifications(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "info");
  assert.equal(published[0].title, "Host update succeeded");
  assert.equal(published[0].ref, "/?chat=chat-1");
  assert.match(published[0].body, /Kind: update/);
  const notificationRepository = new NotificationRepository(context.paths.databaseFile);
  t.after(() => notificationRepository.close());
  assert.ok(notificationRepository.findByDedupeKey(`update:${response.operationId}:outcome`));
  assert.equal(engine.baseUrl.startsWith("http://127.0.0.1:"), true);
});

test("detached restart forwards systemd user-bus variables into the transient unit and succeeds", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  const result = runPackageCli(context, ["restart"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);
  assert.match(response.operationId, OPERATION_ID_PATTERN);

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = await waitForTerminal(updates, response.operationId);
  assert.equal(operation.status, "succeeded", JSON.stringify({
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    steps: updates.listSteps(response.operationId),
  }));
  assert.deepEqual(
    updates.listSteps(response.operationId).map((step) => [step.name, step.status]),
    [
      ["refresh-links", "succeeded"],
      ["compose-up", "succeeded"],
      ["restart-engine", "succeeded"],
      ["verify", "succeeded"],
    ],
  );

  const events = readEvents(context);
  const dispatch = events.find((event) => event.kind === "systemd-run" && event.probe !== true);
  assert.ok(dispatch);
  const xdgArg = `--setenv=XDG_RUNTIME_DIR=${context.busEnv.XDG_RUNTIME_DIR}`;
  const dbusArg = `--setenv=DBUS_SESSION_BUS_ADDRESS=${context.busEnv.DBUS_SESSION_BUS_ADDRESS}`;
  assert.ok(dispatch.args.includes(xdgArg));
  assert.ok(dispatch.args.includes(dbusArg));
  assert.ok(dispatch.args.indexOf(xdgArg) < dispatch.args.indexOf(dbusArg));
  assert.ok(dispatch.args.indexOf(dbusArg) < dispatch.args.indexOf(join(context.packageRoot, "bin", "pi-kit.mjs")));

  const restartCall = events.find((event) => (
    event.kind === "systemctl" && event.args.includes("restart")
  ));
  assert.ok(restartCall);
  assert.equal(restartCall.env.XDG_RUNTIME_DIR, context.busEnv.XDG_RUNTIME_DIR);
  assert.equal(restartCall.env.DBUS_SESSION_BUS_ADDRESS, context.busEnv.DBUS_SESSION_BUS_ADDRESS);
  assert.deepEqual(Object.keys(restartCall.env).sort(), [
    "DBUS_SESSION_BUS_ADDRESS",
    "HOME",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "PI_KIT_HOME",
    "XDG_RUNTIME_DIR",
  ]);
});

test("detached update fails loudly with systemd_start_failed when both systemd user-bus variables are missing", { timeout: 60_000 }, async (t) => {
  const context = await setup(t, { omitBusEnv: true });
  const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  const result = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = await waitForTerminal(updates, response.operationId);
  const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  assert.equal(operation.status, "failed");
  assert.equal(operation.errorCode, "systemd_start_failed");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, oldRevision);
  assert.equal(operation.currentRevision, newRevision);
  assert.match(operation.errorMessage, /Failed to connect to user bus/);
  assert.match(operation.errorMessage, /XDG_RUNTIME_DIR/);
  assert.match(operation.errorMessage, /DBUS_SESSION_BUS_ADDRESS/);
  assert.deepEqual(
    updates.listSteps(response.operationId).map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped"],
  );
  assert.equal(updates.listInFlight().length, 0);
  assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");

  const events = readEvents(context);
  const dispatch = events.find((event) => event.kind === "systemd-run" && event.probe !== true);
  assert.ok(dispatch);
  assert.ok(!dispatch.args.some((arg) => arg.includes("XDG_RUNTIME_DIR") || arg.includes("DBUS_SESSION_BUS_ADDRESS")));
  const startCall = events.find((event) => event.kind === "systemctl" && event.args.includes("start"));
  assert.ok(startCall);
  assert.equal("XDG_RUNTIME_DIR" in startCall.env, false);
  assert.equal("DBUS_SESSION_BUS_ADDRESS" in startCall.env, false);
  assert.ok(!events.some((event) => event.kind === "probe-engine"));
});

test("failed start-engine row stays immutable, releases the lock, retries with the same revision, and replays idempotently", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  setConfig(context, { startFail: true });
  const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  const firstRun = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
  const firstResponse = JSON.parse(firstRun.stdout);

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const firstOperation = await waitForTerminal(updates, firstResponse.operationId);
  const updatedRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  assert.notEqual(updatedRevision, oldRevision);
  assert.equal(firstOperation.status, "failed");
  assert.equal(firstOperation.errorCode, "systemd_start_failed");
  assert.equal(firstOperation.activeKey, null);
  assert.equal(firstOperation.previousRevision, oldRevision);
  assert.equal(firstOperation.currentRevision, updatedRevision);
  const firstSteps = updates.listSteps(firstResponse.operationId);
  assert.deepEqual(
    firstSteps.map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped"],
  );
  assert.equal(firstSteps.find((step) => step.name === "verify").status, "skipped");
  assert.equal(updates.listInFlight().length, 0);
  const failedSnapshot = { ...firstOperation };
  const failedStepsSnapshot = firstSteps.map((step) => ({ ...step }));

  setConfig(context, { startFail: false });
  setEngineState(context, "active");
  const retryRun = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(retryRun.status, 0, retryRun.stderr || retryRun.stdout);
  const retryResponse = JSON.parse(retryRun.stdout);
  assert.notEqual(retryResponse.operationId, firstResponse.operationId);
  const retryOperation = await waitForTerminal(updates, retryResponse.operationId);
  assert.equal(retryOperation.status, "succeeded", JSON.stringify({
    errorCode: retryOperation.errorCode,
    errorMessage: retryOperation.errorMessage,
    steps: updates.listSteps(retryResponse.operationId),
  }));
  assert.equal(retryOperation.errorCode, null);
  assert.equal(retryOperation.activeKey, null);
  assert.equal(retryOperation.previousRevision, updatedRevision);
  assert.equal(retryOperation.currentRevision, updatedRevision);
  assert.ok(updates.listSteps(retryResponse.operationId).every((step) => step.status === "succeeded"));
  assert.equal(git(context.packageRoot, ["rev-parse", "HEAD"]).trim(), updatedRevision);

  assert.deepEqual(updates.findById(firstResponse.operationId), failedSnapshot);
  assert.deepEqual(updates.listSteps(firstResponse.operationId), failedStepsSnapshot);

  const eventsBeforeReplay = readEvents(context).length;
  const lockBeforeReplay = readFileSync(join(context.packageRoot, "package-lock.json"), "utf8");
  for (const command of ["update-run", "update-activate"]) {
    const replay = runPackageCli(context, ["internal", command, firstResponse.operationId]);
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.deepEqual(JSON.parse(replay.stdout), {
      exitCode: 0,
      operationId: firstResponse.operationId,
      status: "failed",
    });
  }
  assert.equal(readEvents(context).length, eventsBeforeReplay, "terminal replay must not touch the host");
  assert.equal(git(context.packageRoot, ["rev-parse", "HEAD"]).trim(), updatedRevision);
  assert.equal(readFileSync(join(context.packageRoot, "package-lock.json"), "utf8"), lockBeforeReplay);
});

test("detached /pi-kit update without --tunnel omits the tunnel profile and reports tunnel false", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  const result = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);
  assert.equal(response.tunnel, false);
  assert.match(response.operationId, OPERATION_ID_PATTERN);

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = await waitForTerminal(updates, response.operationId);
  assert.equal(operation.status, "succeeded");
  assert.equal(operation.kind, "update");
  assert.equal(operation.tunnel, false);
  const steps = updates.listSteps(response.operationId);
  assert.ok(steps.every((step) => step.status === "succeeded"));
  const dockerUp = readEvents(context).filter((event) => event.kind === "docker-up");
  assert.equal(dockerUp.length, 1);
  assert.equal(dockerUp[0].tunnel, false);
  assert.ok(!dockerUp[0].args.includes("--profile"));
  assert.ok(!dockerUp[0].args.includes("tunnel"));
});

test("real readiness verification requires active engine and healthy running web for restart and update activation", { timeout: 120_000 }, async (t) => {
  await t.test("restart fails update_verify_failed when web health is unhealthy and delivers one failed outcome", async (t) => {
    const context = await setup(t, { webHealthy: false });
    seedChat(context);
    const operationId = "88888888-8888-4888-8888-888888888888";
    seedOperation(context, { operationId, kind: "restart", chatId: "chat-1" });
    const { transaction, store } = createRealUpdateTransaction(context);
    t.after(() => store.close());

    const result = await withRealHostEnv(context, () => transaction.run(operationId));
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, "failed");
    const operation = store.findById(operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_verify_failed");
    assert.equal(operation.activeKey, null);
    assert.ok(operation.errorMessage.length <= 500);
    assert.match(operation.errorMessage, /web service=running/);
    assert.match(operation.errorMessage, /web health=failed/);
    const steps = store.listSteps(operationId);
    assert.deepEqual(
      steps.map((step) => step.name),
      ["refresh-links", "compose-up", "restart-engine", "verify"],
    );
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "failed"],
    );
    assert.equal(steps[3].exitCode, 1);

    await assertFailedUpdateDelivery(context, t, store, operationId);
  });

  await t.test("restart fails update_verify_failed when Compose does not list web and delivers one failed outcome", async (t) => {
    const context = await setup(t);
    seedChat(context);
    setConfig(context, { webRunning: false });
    const operationId = "99999999-9999-4999-8999-999999999999";
    seedOperation(context, { operationId, kind: "restart", chatId: "chat-1" });
    const { transaction, store } = createRealUpdateTransaction(context);
    t.after(() => store.close());

    const result = await withRealHostEnv(context, () => transaction.run(operationId));
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, "failed");
    const operation = store.findById(operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_verify_failed");
    assert.equal(operation.activeKey, null);
    assert.ok(operation.errorMessage.length <= 500);
    assert.match(operation.errorMessage, /web service=not running or not listed/);
    assert.match(operation.errorMessage, /web health=not checked/);
    const steps = store.listSteps(operationId);
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "failed"],
    );
    assert.equal(steps[3].exitCode, 1);

    await assertFailedUpdateDelivery(context, t, store, operationId);
  });

  await t.test("update activation fails update_verify_failed when compose ps fails without a success notice", async (t) => {
    const context = await setup(t);
    seedChat(context);
    setConfig(context, { psFail: true });
    const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    prepareUpdateActivation(context, operationId);
    const { transaction, store } = createRealUpdateTransaction(context);
    t.after(() => store.close());

    const result = await withRealHostEnv(context, () => transaction.activate(operationId));
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, "failed");
    const operation = store.findById(operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_verify_failed");
    assert.equal(operation.activeKey, null);
    assert.ok(operation.errorMessage.length <= 500);
    assert.match(operation.errorMessage, /web service=probe error: docker compose ps exited with code 1/);
    assert.match(operation.errorMessage, /web health=not checked/);
    assert.ok(!operation.errorMessage.includes("ps-secret"));
    assert.ok(!operation.errorMessage.includes("user:pass"));
    const steps = store.listSteps(operationId);
    assert.deepEqual(
      steps.map((step) => step.name),
      [...CODE_UPDATE_STEPS],
    );
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed"],
    );
    assert.equal(steps.at(-1).exitCode, 1);

    await assertFailedUpdateDelivery(context, t, store, operationId);
  });

  await t.test("update activation fails update_verify_failed when web health is unhealthy without a success notice", async (t) => {
    const context = await setup(t, { webHealthy: false });
    seedChat(context);
    const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    prepareUpdateActivation(context, operationId);
    const { transaction, store } = createRealUpdateTransaction(context);
    t.after(() => store.close());

    const result = await withRealHostEnv(context, () => transaction.activate(operationId));
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, "failed");
    const operation = store.findById(operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_verify_failed");
    assert.equal(operation.activeKey, null);
    assert.ok(operation.errorMessage.length <= 500);
    assert.match(operation.errorMessage, /web service=running/);
    assert.match(operation.errorMessage, /web health=failed/);
    const steps = store.listSteps(operationId);
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed"],
    );
    assert.equal(steps.at(-1).exitCode, 1);

    await assertFailedUpdateDelivery(context, t, store, operationId);
  });

  await t.test("restart reports unreachable engine and web health endpoints as probe errors", async (t) => {
    const context = await setup(t);
    const unusedPort = await freePort();
    const envValues = readEnvValues(context.paths.envFile);
    envValues.set("PI_KIT_ENGINE_PORT", String(unusedPort));
    envValues.set("PI_KIT_WEB_PORT", String(unusedPort));
    writeEnvFileAtomic(context.paths.envFile, envValues);
    seedChat(context);
    const operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    seedOperation(context, { operationId, kind: "restart", chatId: "chat-1" });
    const { transaction, store } = createRealUpdateTransaction(context);
    t.after(() => store.close());

    const result = await withRealHostEnv(context, () => transaction.run(operationId));
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, "failed");
    const operation = store.findById(operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_verify_failed");
    assert.equal(operation.activeKey, null);
    assert.ok(operation.errorMessage.length <= 500);
    assert.match(operation.errorMessage, /engine unit=active/);
    assert.match(operation.errorMessage, /engine health=probe error: Health probe request to http:\/\/127\.0\.0\.1:/);
    assert.match(operation.errorMessage, /web service=running/);
    assert.match(operation.errorMessage, /web health=probe error: Health probe request to http:\/\/127\.0\.0\.1:/);
    assert.ok(!/engine health=failed/.test(operation.errorMessage));
    assert.ok(!/web health=failed/.test(operation.errorMessage));
    const steps = store.listSteps(operationId);
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "failed"],
    );
    assert.equal(steps.at(-1).exitCode, 1);

    await assertFailedUpdateDelivery(context, t, store, operationId);
  });
});

test("update failure boundaries preserve step state, release the lock, record revisions, and never report success", { timeout: 300_000 }, async (t) => {
  await t.test("systemd_stop_failed leaves the engine running and mutates no package", async (t) => {
    const context = await setup(t);
    setConfig(context, { stopFail: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "systemd_stop_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, null);
    assert.equal(operation.currentRevision, null);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "active");
    const events = readEvents(context);
    assert.ok(events.some((event) => event.kind === "systemctl" && event.args.includes("stop")));
    assert.ok(!events.some((event) => event.kind === "pi"));
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.equal(git(context.packageRoot, ["rev-parse", "HEAD"]).trim(), oldRevision);
  });

  await t.test("package_update_failed on nonzero exit redacts diagnostics and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { piFailMode: "nonzero" });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "package_update_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, null);
    assert.match(operation.errorMessage, /pi update/);
    assert.ok(!operation.errorMessage.includes("super-secret"));
    assert.ok(!operation.errorMessage.includes("user:pass"));
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
    const events = readEvents(context);
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.ok(!events.some((event) => event.kind === "git" && event.args.includes("restore")));
  });

  await t.test("package_update_failed on missing pi leaves the engine stopped", async (t) => {
    const context = await setup(t);
    rmSync(join(context.localBin, "pi"), { force: true });
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "package_update_failed");
    assert.equal(operation.activeKey, null);
    assert.match(operation.errorMessage, /pi update/);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("package_lock_dirty mixed changes preserve package.json and other files without restoring", async (t) => {
    const context = await setup(t);
    setConfig(context, { piUpdateMode: "mixed" });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "package_lock_dirty");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    const manifest = JSON.parse(readFileSync(join(context.packageRoot, "package.json"), "utf8"));
    assert.equal(manifest.dirty, "preserve-me");
    assert.match(readFileSync(join(context.packageRoot, "roles", "AGENTS.md"), "utf8"), /local change preserved/);
    assert.ok(git(context.packageRoot, ["status", "--porcelain=v1"]).includes("package-lock.json"));
    assert.ok(git(context.packageRoot, ["status", "--porcelain=v1"]).includes("package.json"));
    const events = readEvents(context);
    assert.ok(!events.some((event) => event.kind === "git" && event.args.includes("restore")));
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("package_lock_check_failed fails before restore and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { gitFailStatus: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "package_lock_check_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.ok(!operation.errorMessage.includes("status-secret"));
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    const events = readEvents(context);
    assert.ok(!events.some((event) => event.kind === "git" && event.args.includes("restore")));
    assert.ok(events.some((event) => event.kind === "docker-up") === false);
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("package_lock_restore_failed fails after restore and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { gitFailRestore: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "package_lock_restore_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.ok(!operation.errorMessage.includes("restore-secret"));
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped"],
    );
    const events = readEvents(context);
    assert.ok(events.some((event) => event.kind === "git" && event.args.includes("restore")));
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("update_activate_failed on a missing new entrypoint skips remaining steps and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { piUpdateMode: "remove-entrypoint" });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_activate_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "failed", "skipped", "skipped", "skipped", "skipped"],
    );
    assert.equal(existsSync(join(context.packageRoot, "bin", "pi-kit.mjs")), false);
    const events = readEvents(context);
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("update_refresh_failed in the new CLI skips Compose/start and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    mkdirSync(context.paths.launcherFile, { recursive: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "update_refresh_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    const steps = updates.listSteps(response.operationId);
    assert.deepEqual(
      steps.map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped", "skipped", "skipped"],
    );
    assert.match(steps.find((step) => step.name === "reload-cli").summary, new RegExp(UPDATE_RUNNER_MARKER));
    const events = readEvents(context);
    assert.ok(!events.some((event) => event.kind === "docker-up"));
    assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("compose_start_failed skips start/verify and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { dockerUpFail: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "compose_start_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped", "skipped"],
    );
    const events = readEvents(context);
    assert.ok(events.some((event) => event.kind === "docker-up"));
    assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.ok(!events.some((event) => event.kind === "probe-engine"));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });

  await t.test("systemd_start_failed skips verify and leaves the engine stopped", async (t) => {
    const context = await setup(t);
    setConfig(context, { startFail: true });
    const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    const result = runPackageCli(context, ["update"], inChatEnv());
    const response = JSON.parse(result.stdout);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    const operation = await waitForTerminal(updates, response.operationId);
    const newRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
    assert.equal(operation.status, "failed");
    assert.equal(operation.errorCode, "systemd_start_failed");
    assert.equal(operation.activeKey, null);
    assert.equal(operation.previousRevision, oldRevision);
    assert.equal(operation.currentRevision, newRevision);
    assert.deepEqual(
      updates.listSteps(response.operationId).map((step) => step.status),
      ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped"],
    );
    const events = readEvents(context);
    assert.ok(events.some((event) => event.kind === "docker-up"));
    assert.ok(events.some((event) => event.kind === "systemctl" && event.args.includes("start")));
    assert.ok(!events.some((event) => event.kind === "probe-engine"));
    assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  });
});

test("update preflight refuses inactive units or a missing systemd-run before recording anything", { timeout: 60_000 }, async (t) => {
  await t.test("inactive engine unit", async (t) => {
    const context = await setup(t, { engineActive: false });
    const result = runPackageCli(context, ["update"], inChatEnv());
    assert.equal(result.status, 1);
    const error = parseCliError(result.stderr, "update_dispatch_unavailable");
    assert.equal(error.code, "update_dispatch_unavailable");
    assert.match(error.message, /active pi-kit-engine\.service/);
    assert.match(error.message, /pi-kit service install/);
    assert.match(error.message, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
    assert.match(error.message, /pi-kit restart \[--tunnel\]/);
    const events = readEvents(context);
    assert.deepEqual(events.map((event) => event.kind), ["systemctl"]);
    assert.ok(events[0].args.includes("is-active"));
    assert.ok(!events.some((event) => event.kind === "systemd-run"));
    assert.equal(existsSync(context.paths.databaseFile), false);
    assert.equal(existsSync(context.paths.launcherFile), false);
  });

  await t.test("missing systemd-run dispatcher", async (t) => {
    const context = await setup(t);
    rmSync(join(context.localBin, "systemd-run"), { force: true });
    context.env = { ...context.env, PATH: context.localBin };
    const result = runPackageCli(context, ["update"], inChatEnv());
    assert.equal(result.status, 1);
    const error = parseCliError(result.stderr, "update_dispatch_unavailable");
    assert.equal(error.code, "update_dispatch_unavailable");
    assert.match(error.message, /systemd-run/);
    assert.match(error.message, /external terminal/);
    const events = readEvents(context);
    assert.deepEqual(events.map((event) => event.kind), ["systemctl"]);
    assert.equal(existsSync(context.paths.databaseFile), false);
    assert.equal(existsSync(context.paths.launcherFile), false);
  });
});

test("update dispatch failure after recording leaves the notice pending, then the engine delivers one failed notice over SSE exactly once", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  seedChat(context);
  const engine = await startEngine(t, context);
  const events = await openEvents(engine.baseUrl, engine.headers);
  t.after(() => events.close());
  await waitFor(() => events.state.text.includes('"type":"ready"'), "SSE ready");
  setConfig(context, { systemdRunDispatchFail: true });
  const result = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(result.status, 1);
  const stderrEntries = parseStderrJsonLines(result.stderr);
  const dispatchLog = stderrEntries.find((entry) => entry.event === "update_dispatch_failed");
  assert.ok(dispatchLog, result.stderr);
  assert.equal(dispatchLog.level, "error");
  assert.equal(dispatchLog.code, "update_dispatch_unavailable");
  assert.match(dispatchLog.operationId, OPERATION_ID_PATTERN);
  assert.ok(!JSON.stringify(dispatchLog).includes("dispatch-secret"));
  const error = parseCliError(result.stderr, "update_dispatch_unavailable");
  assert.equal(error.code, "update_dispatch_unavailable");
  assert.match(error.message, /systemd user session/);
  assert.ok(!error.message.includes("dispatch-secret"));
  assert.ok(!error.message.includes("user:pass"));

  const { updates, chats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => chats.close());
  const latest = updates.latestOperation();
  const operationId = latest.operation.id;
  assert.equal(operationId, dispatchLog.operationId);
  assert.equal(latest.operation.kind, "update");
  assert.equal(latest.operation.status, "failed");
  assert.equal(latest.operation.errorCode, "update_dispatch_unavailable");
  assert.equal(latest.operation.activeKey, null);
  assert.equal(latest.operation.noticeDelivery, null, "dispatch failure leaves chat notice pending for the engine");
  assert.equal(latest.steps.length, 8);
  assert.ok(latest.steps.every((step) => step.status === "skipped"));
  assert.equal(updates.listInFlight().length, 0);
  assert.equal(chats.listNotices("chat-1", 10).length, 0);
  const published = notifications(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "error");
  assert.equal(published[0].title, "Host update failed");
  assert.equal(published[0].ref, "/?chat=chat-1");
  assert.match(published[0].body, /Kind: update/);
  assert.match(published[0].body, /update_dispatch_unavailable/);
  assert.ok(!published[0].body.includes("dispatch-secret"));
  const hostEvents = readEvents(context);
  assert.ok(!hostEvents.some((event) => event.kind === "systemctl" && event.args.includes("stop")));
  assert.ok(!hostEvents.some((event) => event.kind === "pi"));
  assert.ok(!hostEvents.some((event) => event.kind === "docker-up"));

  const noticeEvent = await waitFor(() => {
    const event = parseSseEvents(events.state.text).find((record) => (
      record.type === "notice"
      && record.chatId === "chat-1"
      && typeof record.noticeId === "string"
      && record.message.startsWith("Host update failed")
    ));
    return event ?? null;
  }, "update dispatch failure SSE notice", 10_000);
  assert.equal(noticeEvent.level, "error");
  assert.equal(typeof noticeEvent.noticeId, "string");
  assert.ok(noticeEvent.message.startsWith("Host update failed\n"));
  assert.match(noticeEvent.message, /Kind: update/);
  assert.match(noticeEvent.message, /update_dispatch_unavailable/);
  await waitFor(() => updates.findById(operationId).noticeDelivery === "delivered", "failed notice delivered");
  const deliveredNotices = chats.listNotices("chat-1", 10);
  assert.equal(deliveredNotices.length, 1);
  assert.equal(deliveredNotices[0].id, noticeEvent.noticeId);
  assert.equal(deliveredNotices[0].title, "Host update failed");
  assert.equal(deliveredNotices[0].level, "error");
  assert.match(deliveredNotices[0].body, /Kind: update/);
  assert.match(deliveredNotices[0].body, /update_dispatch_unavailable/);

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_400));
  assert.equal(chats.listNotices("chat-1", 10).length, 1, "repeated delivery ticks must not duplicate chat notices");
  const matchingSse = parseSseEvents(events.state.text).filter((record) => (
    record.type === "notice" && record.noticeId === noticeEvent.noticeId
  ));
  assert.equal(matchingSse.length, 1, "repeated delivery ticks must not duplicate SSE notices");
  assert.equal(notifications(context).length, 1, "repeated delivery ticks must not duplicate notifications");
  const notificationRepository = new NotificationRepository(context.paths.databaseFile);
  t.after(() => notificationRepository.close());
  assert.ok(notificationRepository.findByDedupeKey(`update:${operationId}:outcome`));
});

test("restart and update share single-flight with 409 update_in_progress and no second row or dispatch", { timeout: 60_000 }, async (t) => {
  await t.test("update conflicts restart", async (t) => {
    const context = await setup(t);
    setConfig(context, { systemdRunExec: false });
    const first = runPackageCli(context, ["update"], inChatEnv());
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstPayload = JSON.parse(first.stdout);
    const second = runPackageCli(context, ["restart"], inChatEnv());
    assert.equal(second.status, 1);
    const error = parseCliError(second.stderr, "update_in_progress");
    assert.equal(error.code, "update_in_progress");
    assert.ok(error.message.includes(firstPayload.operationId));
    const events = readEvents(context);
    assert.equal(events.filter((event) => event.kind === "systemd-run" && event.probe !== true).length, 1);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    assert.equal(updates.listInFlight().length, 1);
    assert.equal(updates.latestOperation().operation.id, firstPayload.operationId);
    assert.equal(updates.latestOperation().operation.kind, "update");
  });

  await t.test("restart conflicts update", async (t) => {
    const context = await setup(t);
    setConfig(context, { systemdRunExec: false });
    const first = runPackageCli(context, ["restart"], inChatEnv());
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstPayload = JSON.parse(first.stdout);
    const second = runPackageCli(context, ["update"], inChatEnv());
    assert.equal(second.status, 1);
    const error = parseCliError(second.stderr, "update_in_progress");
    assert.equal(error.code, "update_in_progress");
    assert.ok(error.message.includes(firstPayload.operationId));
    const events = readEvents(context);
    assert.equal(events.filter((event) => event.kind === "systemd-run" && event.probe !== true).length, 1);
    const { updates } = openRepositories(context);
    t.after(() => updates.close());
    assert.equal(updates.listInFlight().length, 1);
    assert.equal(updates.latestOperation().operation.id, firstPayload.operationId);
    assert.equal(updates.latestOperation().operation.kind, "restart");
  });
});

test("deliberate SIGTERM cancels an update transaction, leaves the engine stopped, and delivers one warning notice", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  seedChat(context);
  const operationId = "22222222-2222-4222-8222-222222222222";
  seedOperation(context, { operationId, chatId: "chat-1" });
  setConfig(context, { piUpdateDelayTicks: 200 });
  const oldRevision = git(context.packageRoot, ["rev-parse", "HEAD"]).trim();
  const child = spawn(
    process.execPath,
    [join(context.packageRoot, "bin", "pi-kit.mjs"), "internal", "update-run", operationId],
    { cwd: context.root, env: context.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  context.children.push(child);
  const exitPromise = new Promise((resolvePromise) => {
    child.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  await waitFor(() => readEvents(context).some((event) => event.kind === "pi" && event.args[0] === "update"), "package update running");
  child.kill("SIGTERM");
  const exited = await Promise.race([
    exitPromise,
    new Promise((resolvePromise) => setTimeout(() => resolvePromise({ code: null, signal: "timeout" }), 8_000)),
  ]);
  assert.equal(exited.code, 143, JSON.stringify(exited));

  const { updates, chats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => chats.close());
  const operation = updates.findById(operationId);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  assert.equal(operation.previousRevision, oldRevision);
  assert.equal(operation.currentRevision, null);
  const steps = updates.listSteps(operationId);
  assert.deepEqual(
    steps.map((step) => step.status),
    ["succeeded", "cancelled", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"],
  );
  assert.equal(steps[1].summary, "Cancelled by SIGTERM/SIGINT");
  assert.equal(readFileSync(context.stateFile, "utf8").trim(), "inactive");
  const events = readEvents(context);
  assert.ok(!events.some((event) => event.kind === "docker-up"));
  assert.ok(!events.some((event) => event.kind === "systemctl" && event.args.includes("start")));

  await startEngine(t, context);
  await waitFor(() => updates.findById(operationId).noticeDelivery === "delivered", "cancelled notice delivered");
  const notices = chats.listNotices("chat-1", 10);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "Host update cancelled");
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].body, /Kind: update/);
  assert.match(notices[0].body, /update_cancelled/);
  assert.ok(!/succeeded/i.test(notices[0].title));
  const published = notifications(context).filter((notification) => notification.source === "update");
  assert.equal(published.length, 1);
  assert.equal(published[0].title, "Host update cancelled");
  assert.equal(published[0].level, "warning");
  assert.equal(published[0].ref, "/?chat=chat-1");
  assert.match(published[0].body, /update_cancelled/);
});

test("engine reconciliation preserves live update runners, interrupts dead/stale ones, and delivers terminal updates idempotently", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  const existingChatId = "11111111-1111-4111-8111-111111111111";
  const deletedChatId = "22222222-2222-4222-8222-222222222222";
  const liveId = "33333333-3333-4333-8333-333333333333";
  const deadId = "44444444-4444-4444-8444-444444444444";
  const staleId = "55555555-5555-4555-8555-555555555555";
  const deletedId = "66666666-6666-4666-8666-666666666666";
  const liveDeliveredId = "77777777-7777-4777-8777-777777777777";
  seedChat(context, existingChatId);
  const chatsSeed = new ChatRepository(context.paths.databaseFile);
  chatsSeed.create({
    id: deletedChatId,
    title: "Deleted chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chatsSeed.delete(deletedChatId);
  chatsSeed.close();

  const liveness = new SystemProcessLiveness();
  const liveIdentity = {
    pid: process.pid,
    starttime: liveness.selfStarttime(),
    bootId: liveness.currentBootId(),
  };
  seedOperation(context, {
    operationId: liveId,
    chatId: existingChatId,
    status: "running",
    runner: liveIdentity,
    clearActiveKey: true,
    startFirstStep: true,
  });
  seedOperation(context, {
    operationId: deadId,
    chatId: null,
    status: "running",
    runner: { pid: 999999999, starttime: "1", bootId: "old-boot" },
    clearActiveKey: true,
  });
  seedOperation(context, {
    operationId: staleId,
    chatId: existingChatId,
    createdAt: new Date(Date.now() - 31_000).toISOString(),
    clearActiveKey: true,
  });
  seedOperation(context, {
    operationId: deletedId,
    chatId: deletedChatId,
    status: "failed",
    errorCode: "package_update_failed",
    errorMessage: "simulated failure",
  });

  const engine = await startEngine(t, context);
  const { updates, chats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => chats.close());
  await waitFor(() => {
    const dead = updates.findById(deadId);
    const stale = updates.findById(staleId);
    const deleted = updates.findById(deletedId);
    return dead?.status === "interrupted"
      && stale?.status === "interrupted"
      && deleted?.noticeDelivery === "chat_missing"
      && updates.findById(liveId)?.status === "running";
  }, "startup reconciliation and deleted-chat delivery");

  assert.equal(updates.findById(liveId).status, "running", "live runner is preserved");
  assert.equal(updates.findById(deadId).errorCode, "update_interrupted");
  assert.equal(updates.findById(deadId).activeKey, null);
  assert.ok(updates.listSteps(deadId).every((step) => step.status === "skipped"));
  assert.equal(updates.findById(staleId).errorCode, "update_interrupted");
  assert.equal(updates.findById(staleId).activeKey, null);
  assert.ok(updates.listSteps(staleId).every((step) => step.status === "skipped"));
  assert.equal(updates.findById(deletedId).noticeDelivery, "chat_missing");

  await waitFor(() => updates.findById(staleId).noticeDelivery === "delivered", "stale interrupted delivery");
  const initialNotifications = notifications(context);
  const deletedNotification = initialNotifications.find((notification) => notification.body.includes(deletedId));
  assert.ok(deletedNotification);
  assert.equal(deletedNotification.ref, "/operations");
  assert.equal(deletedNotification.title, "Host update failed");
  assert.match(deletedNotification.body, /Kind: update/);
  const staleNotification = initialNotifications.find((notification) => notification.body.includes(staleId));
  assert.ok(staleNotification);
  assert.equal(staleNotification.ref, `/?chat=${existingChatId}`);
  assert.equal(staleNotification.title, "Host update interrupted");
  assert.equal(chats.listNotices(deletedChatId, 10).length, 0);
  assert.equal(chats.listNotices(existingChatId, 10).filter((notice) => notice.operationId === staleId).length, 1);

  const events = await openEvents(engine.baseUrl, engine.headers);
  t.after(() => events.close());
  await waitFor(() => events.state.text.includes('"type":"ready"'), "SSE ready");

  seedOperation(context, {
    operationId: liveDeliveredId,
    chatId: existingChatId,
    status: "succeeded",
    startFirstStep: true,
  });
  const liveNoticeEvent = await waitFor(() => {
    const event = parseSseEvents(events.state.text).find((record) => (
      record.type === "notice"
      && record.chatId === existingChatId
      && typeof record.noticeId === "string"
      && record.message.startsWith("Host update succeeded")
    ));
    return event ?? null;
  }, "live terminal update SSE notice", 10_000);
  assert.equal(liveNoticeEvent.level, "info");
  await waitFor(() => updates.findById(liveDeliveredId).noticeDelivery === "delivered", "live delivery mark");
  const liveNotice = chats.listNotices(existingChatId, 10).find((notice) => notice.operationId === liveDeliveredId);
  assert.ok(liveNotice);
  assert.match(liveNotice.body, /Kind: update/);

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_400));
  const existingNotices = chats.listNotices(existingChatId, 10);
  assert.equal(existingNotices.filter((notice) => notice.operationId === liveDeliveredId).length, 1);
  assert.equal(existingNotices.filter((notice) => notice.operationId === staleId).length, 1);
  const repeatedNotifications = notifications(context);
  const liveNotifications = repeatedNotifications.filter((notification) => notification.body.includes(liveDeliveredId));
  assert.equal(liveNotifications.length, 1);
  assert.equal(liveNotifications[0].ref, `/?chat=${existingChatId}`);
  assert.equal(liveNotifications[0].title, "Host update succeeded");
  const matchingSse = parseSseEvents(events.state.text).filter((record) => (
    record.type === "notice" && record.noticeId === liveNoticeEvent.noticeId
  ));
  assert.equal(matchingSse.length, 1, "repeated delivery ticks must not duplicate SSE notices");
  assert.equal(
    repeatedNotifications.filter((notification) => notification.body.includes(staleId)).length,
    1,
    "repeated delivery ticks must not duplicate notifications",
  );

  const beforeReplayEvents = readEvents(context).length;
  for (const command of ["update-run", "update-activate"]) {
    const replay = runPackageCli(context, ["internal", command, liveDeliveredId]);
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.deepEqual(JSON.parse(replay.stdout), {
      exitCode: 0,
      operationId: liveDeliveredId,
      status: "succeeded",
    });
  }
  assert.equal(readEvents(context).length, beforeReplayEvents, "terminal replay must not touch the host");
});

test("external terminal pi-kit update is refused without mutation while external restart stays synchronous", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  const refused = runExternalPackageCli(context, ["update"]);
  assert.equal(refused.status, 1);
  const error = parseCliError(refused.stderr, "update_requires_host_pi_cli");
  assert.equal(error.code, "update_requires_host_pi_cli");
  assert.match(error.message, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(error.message, /pi-kit restart \[--tunnel\]/);
  assert.deepEqual(readEvents(context), []);
  assert.equal(existsSync(context.paths.databaseFile), false);
  assert.equal(existsSync(context.paths.launcherFile), false);
  assert.equal(readFileSync(context.stateFile, "utf8").trim(), "active");

  const restarted = runExternalPackageCli(context, ["restart", "--tunnel"]);
  assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout);
  const payload = JSON.parse(restarted.stdout);
  assert.equal(payload.started, true);
  assert.equal(payload.tunnel, true);
  assert.deepEqual(payload.engine, { restarted: true });
  const events = readEvents(context);
  const isActiveIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("is-active")
  ));
  const restartIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("restart")
  ));
  const composeIndex = findEventIndex(events, (event) => event.kind === "docker-up");
  assert.ok(isActiveIndex >= 0 && restartIndex > isActiveIndex && composeIndex > restartIndex);
  assert.ok(!events.some((event) => event.kind === "systemd-run"));
  assert.equal(events[composeIndex].tunnel, true);
  const updates = new UpdateRepository(context.paths.databaseFile);
  t.after(() => updates.close());
  assert.equal(updates.latestOperation(), null, "external restart must not create update state");
  const published = notifications(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "info");
  assert.equal(published[0].title, "Host update succeeded");
  assert.equal(published[0].ref, "/operations");
  assert.match(published[0].body, /Engine: restarted/);
  assert.match(published[0].body, /Compose: started with tunnel/);
  const launcher = readFileSync(context.paths.launcherFile, "utf8");
  assert.ok(launcher.includes(join(context.packageRoot, "bin", "pi-kit.mjs")));
  assert.equal(existsSync(join(context.home, "current")), false);
});

test("full update transaction with a legacy tasks database preserves the in-flight operation row", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  const legacyPath = join(context.home, "tasks", "pi-kit.sqlite");
  mkdirSync(join(context.home, "tasks"), { recursive: true, mode: 0o700 });
  const operationId = "33333333-3333-4333-8333-333333333333";
  const chats = new ChatRepository(legacyPath);
  chats.create({
    id: "chat-1",
    title: "Legacy chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();
  const legacyUpdates = new UpdateRepository(legacyPath);
  legacyUpdates.insertScheduled({
    operationId,
    kind: "update",
    tunnel: false,
    packageRoot: context.packageRoot,
    chatId: "chat-1",
    sessionId: "chat-1",
    createdAt: "2026-12-14T12:00:00.000Z",
  });
  legacyUpdates.close();
  setEngineState(context, "inactive");

  const child = spawn(
    process.execPath,
    [join(context.packageRoot, "bin", "pi-kit.mjs"), "internal", "update-run", operationId],
    {
      cwd: context.root,
      env: { ...context.env, ...inChatEnv() },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  context.children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const status = await new Promise((resolvePromise) => {
    child.once("close", (code) => resolvePromise(code ?? 1));
  });
  assert.equal(status, 0, stderr || stdout);
  assert.deepEqual(JSON.parse(stdout), {
    exitCode: 0,
    operationId,
    status: "succeeded",
  });
  assert.equal(existsSync(legacyPath), false);
  assert.equal(existsSync(context.paths.databaseFile), true);
  const { updates, chats: restoredChats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => restoredChats.close());
  const operation = updates.findById(operationId);
  assert.equal(operation.status, "succeeded");
  assert.equal(operation.kind, "update");
  assert.equal(operation.activeKey, null);
  assert.equal(restoredChats.find("chat-1")?.title, "Legacy chat");
});

test("detached in-chat update on a legacy database stops the active engine before migrating and preserves the scheduled operation", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  const legacyPath = join(context.home, "tasks", "pi-kit.sqlite");
  mkdirSync(join(context.home, "tasks"), { recursive: true, mode: 0o700 });
  const chats = new ChatRepository(legacyPath);
  chats.create({
    id: "chat-legacy",
    title: "Legacy chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();
  setEngineState(context, "active");

  const result = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);

  await waitFor(
    () => existsSync(context.paths.databaseFile) && !existsSync(legacyPath),
    "legacy database migration during detached update",
  );
  const { updates, chats: restoredChats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => restoredChats.close());
  const operation = await waitForTerminal(updates, response.operationId);
  assert.equal(operation.status, "succeeded", JSON.stringify({
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    steps: updates.listSteps(response.operationId),
  }));
  assert.equal(operation.kind, "update");
  assert.equal(operation.activeKey, null);
  assert.equal(restoredChats.find("chat-legacy")?.title, "Legacy chat");
  const events = readEvents(context);
  const stopIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("stop")
  ));
  const piIndex = findEventIndex(events, (event) => (
    event.kind === "pi" && event.args[0] === "update"
  ));
  assert.ok(stopIndex >= 0 && piIndex > stopIndex, JSON.stringify(events, null, 2));
});

test("detached update migrates a schema v7 legacy database after scheduling and stopping the active engine", { timeout: 90_000 }, async (t) => {
  const context = await setup(t);
  const legacyPath = join(context.home, "tasks", "pi-kit.sqlite");
  mkdirSync(join(context.home, "tasks"), { recursive: true, mode: 0o700 });
  const legacy = openSqliteDatabase(legacyPath, { maxSchemaVersion: 7 });
  legacy.close();
  const seed = new DatabaseSync(legacyPath);
  seed.exec("PRAGMA journal_mode = WAL");
  seed.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)");
  seed.prepare("INSERT INTO tasks (id, title, status) VALUES (?, ?, ?)").run(
    "task-v7",
    "Legacy v7 task",
    "open",
  );
  seed.prepare(
    "INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run(
    "chat-v7",
    "Legacy v7 chat",
    "2026-12-14T12:00:00.000Z",
    "2026-12-14T12:00:00.000Z",
  );
  assert.equal(seed.prepare("PRAGMA user_version").get().user_version, 7);
  const columns = seed.prepare("PRAGMA table_info(update_operations)").all().map((row) => row.name);
  assert.ok(!columns.includes("kind"), "schema v7 update_operations must not have v8 columns");
  seed.close();
  setEngineState(context, "active");

  const result = runPackageCli(context, ["update"], inChatEnv());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const response = JSON.parse(result.stdout);
  assert.equal(response.scheduled, true);

  await waitFor(
    () => existsSync(context.paths.databaseFile) && !existsSync(legacyPath),
    "schema v7 legacy migration during detached update",
  );
  const { updates, chats } = openRepositories(context);
  t.after(() => updates.close());
  t.after(() => chats.close());
  const operation = await waitForTerminal(updates, response.operationId);
  assert.equal(operation.status, "succeeded", JSON.stringify({
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    steps: updates.listSteps(response.operationId),
  }));
  assert.equal(operation.kind, "update");
  assert.equal(operation.activeKey, null);
  assert.equal(chats.find("chat-v7")?.title, "Legacy v7 chat");
  const archive = join(context.home, "archive", "legacy-tasks", "tasks-table.json");
  assert.deepEqual(JSON.parse(readFileSync(archive, "utf8")), [{
    id: "task-v7",
    title: "Legacy v7 task",
    status: "open",
  }]);
  const migrated = new DatabaseSync(context.paths.databaseFile);
  try {
    assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
    assert.equal(
      migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get(),
      undefined,
    );
  } finally {
    migrated.close();
  }
});

test("external restart stops the active engine, migrates a legacy database, and restarts", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  const legacyPath = join(context.home, "tasks", "pi-kit.sqlite");
  mkdirSync(join(context.home, "tasks"), { recursive: true, mode: 0o700 });
  const chats = new ChatRepository(legacyPath);
  chats.create({
    id: "chat-legacy",
    title: "Legacy chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();
  setEngineState(context, "active");

  const restarted = runExternalPackageCli(context, ["restart", "--tunnel"]);
  assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout);
  const payload = JSON.parse(restarted.stdout);
  assert.equal(payload.started, true);
  assert.equal(payload.tunnel, true);
  assert.deepEqual(payload.engine, { restarted: true });
  assert.equal(existsSync(legacyPath), false);
  assert.equal(existsSync(context.paths.databaseFile), true);
  const events = readEvents(context);
  const stopIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("stop")
  ));
  const startIndex = findEventIndex(events, (event) => (
    event.kind === "systemctl" && event.args.includes("start")
  ));
  const composeIndex = findEventIndex(events, (event) => event.kind === "docker-up");
  assert.ok(stopIndex >= 0 && startIndex > stopIndex && composeIndex > startIndex, JSON.stringify(events, null, 2));
  const restoredChats = new ChatRepository(context.paths.databaseFile);
  t.after(() => restoredChats.close());
  assert.equal(restoredChats.find("chat-legacy")?.title, "Legacy chat");
  const published = notifications(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].title, "Host update succeeded");
});

test("direct CLI commands keep refusing a legacy migration while the engine is active", { timeout: 60_000 }, async (t) => {
  const context = await setup(t);
  const legacyPath = join(context.home, "tasks", "pi-kit.sqlite");
  mkdirSync(join(context.home, "tasks"), { recursive: true, mode: 0o700 });
  const chats = new ChatRepository(legacyPath);
  chats.create({
    id: "chat-legacy",
    title: "Legacy chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();
  setEngineState(context, "active");

  for (const args of [["status"], ["doctor"], ["start"]]) {
    const refused = runPackageCli(context, args);
    assert.equal(refused.status, 1, `${args.join(" ")} must fail`);
    const error = parseCliError(refused.stderr, "database_migration_requires_engine_stopped");
    assert.equal(error.code, "database_migration_requires_engine_stopped", args.join(" "));
    assert.match(error.message, /Stop pi-kit-engine\.service and restart it \(or restart the host\) to migrate/);
    assert.equal(existsSync(legacyPath), true);
    assert.equal(existsSync(context.paths.databaseFile), false);
  }

  const externalUpdate = runExternalPackageCli(context, ["update"]);
  assert.equal(externalUpdate.status, 1);
  const externalError = parseCliError(externalUpdate.stderr, "update_requires_host_pi_cli");
  assert.equal(externalError.code, "update_requires_host_pi_cli");
  assert.equal(existsSync(legacyPath), true);
  assert.equal(existsSync(context.paths.databaseFile), false);
});
