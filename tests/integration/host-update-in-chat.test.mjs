import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { UpdateRepository } from "../../dist/infrastructure/update-repository.js";

const OPERATION_ID_PATTERN = /^[0-9a-f-]{36}$/;

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

const SYSTEMD_RUN_FAKE = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_SYSTEMD_RUN_LOG, JSON.stringify(args) + "\\n");
if (process.env.FAKE_SYSTEMD_RUN_FAIL === "1") {
  process.stderr.write("systemd bus unavailable\\n");
  process.exit(1);
}
if (process.env.FAKE_SYSTEMD_RUN_EXEC === "0") process.exit(0);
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
const command = args[index];
const commandArgs = args.slice(index + 1);
const child = spawn(command, commandArgs, {
  cwd: workdir,
  env: { ...process.env, ...env },
  detached: true,
  stdio: "ignore",
});
appendFileSync(process.env.FAKE_SYSTEMD_RUN_PID_LOG, child.pid + "\\n");
child.unref();
process.exit(0);
`;

const SYSTEMCTL_FAKE = `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "$FAKE_HOST_LOG"
if [ "$1" = "--user" ] && [ "$2" = "is-active" ]; then
  if [ "\${FAKE_ENGINE_ACTIVE:-1}" = "1" ]; then
    echo active
    exit 0
  fi
  echo inactive
  exit 3
fi
if [ "$1" = "--user" ] && [ "$2" = "restart" ]; then
  if [ "\${FAKE_SYSTEMCTL_RESTART_FAIL:-0}" = "1" ]; then
    echo "simulated restart failure" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`;

const DOCKER_FAKE = `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$FAKE_HOST_LOG"
case "$1" in
  --version) echo "Docker 29"; exit 0 ;;
  info) echo "29"; exit 0 ;;
  compose)
    if [ "$2" = "version" ]; then echo "Docker Compose v5"; exit 0; fi
    ;;
esac
case " $* " in
  *" up "*)
    if [ -n "\${FAKE_DOCKER_UP_LAUNCHER_LOG:-}" ]; then
      if [ -f "$HOME/.local/bin/pi-kit" ]; then cat "$HOME/.local/bin/pi-kit" > "$FAKE_DOCKER_UP_LAUNCHER_LOG"; fi
    fi
    if [ "\${FAKE_DOCKER_UP_DELAY_TICKS:-0}" != "0" ]; then
      trap 'exit 143' TERM INT
      n=0
      while [ "$n" -lt "$FAKE_DOCKER_UP_DELAY_TICKS" ]; do
        sleep 0.1
        n=$((n + 1))
      done
    fi
    if [ "\${FAKE_DOCKER_UP_FAIL:-0}" = "1" ]; then
      echo "simulated compose failure" >&2
      exit 1
    fi
    ;;
  *" ps --status running --services "*)
    if [ "\${FAKE_WEB_RUNNING:-1}" = "1" ]; then echo web; fi
    ;;
esac
exit 0
`;

const PI_FAKE = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "pi 1.10.0"
  exit 0
fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(resolve("tests/integration/fake-pi.mjs"))} "$@"
`;

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-host-update-in-chat-"));
  const home = join(root, "state");
  const bin = join(root, "bin");
  const localBin = join(root, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(localBin, { recursive: true });
  const hostLog = join(root, "host.log");
  const systemdRunLog = join(root, "systemd-run.log");
  const systemdPidLog = join(root, "systemd-run-pids.log");
  const launcherLog = join(root, "launcher.log");
  for (const file of [hostLog, systemdRunLog, systemdPidLog, launcherLog]) writeFileSync(file, "");
  for (const directory of [bin, localBin]) {
    writeExecutable(join(directory, "systemctl"), SYSTEMCTL_FAKE);
    writeExecutable(join(directory, "docker"), DOCKER_FAKE);
    writeExecutable(join(directory, "pi"), PI_FAKE);
    writeExecutable(join(directory, "git"), "#!/bin/sh\necho 'git version 2.47'\n");
    writeExecutable(join(directory, "gh"), "#!/bin/sh\necho 'gh version 2.97'\n");
  }
  writeExecutable(join(bin, "systemd-run"), SYSTEMD_RUN_FAKE);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: root });
  ensureRuntimeConfig(paths);
  mkdirSync(join(root, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(paths.serviceFile, "[Unit]\nDescription=test engine\n");
  const env = { ...process.env };
  delete env.PI_KIT_ENGINE_PID;
  delete env.PI_KIT_CHAT_ID;
  delete env.PI_KIT_ENGINE_BIND;
  delete env.PI_KIT_ENGINE_PORT;
  delete env.PI_KIT_WEB_PORT;
  Object.assign(env, {
    HOME: root,
    PI_KIT_HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_HOST_LOG: hostLog,
    FAKE_SYSTEMD_RUN_LOG: systemdRunLog,
    FAKE_SYSTEMD_RUN_PID_LOG: systemdPidLog,
    FAKE_DOCKER_UP_LAUNCHER_LOG: launcherLog,
  });
  const context = {
    root,
    home,
    bin,
    localBin,
    paths,
    hostLog,
    systemdRunLog,
    systemdPidLog,
    launcherLog,
    env,
    children: [],
    servers: [],
  };
  t.after(async () => {
    for (const child of context.children) await stopChild(child);
    for (const server of context.servers) await new Promise((resolvePromise) => server.close(resolvePromise));
    rmSync(root, { recursive: true, force: true });
  });
  return context;
}

function runCli(context, args, extraEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    cwd: process.cwd(),
    env: { ...context.env, ...extraEnv },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function inChatEnv(extraEnv = {}) {
  return {
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "chat-1",
    ...extraEnv,
  };
}

function lines(path) {
  const content = readFileSync(path, "utf8").trim();
  return content.length === 0 ? [] : content.split("\n");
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

function systemdRunCalls(context) {
  return lines(context.systemdRunLog).map((line) => JSON.parse(line));
}

function openRepositories(context) {
  return {
    updates: new UpdateRepository(context.paths.databaseFile),
    chats: new ChatRepository(context.paths.databaseFile),
  };
}

async function waitFor(check, description, timeoutMs = 15_000) {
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

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function startLoopbackServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  t.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));
  return { server, port: address.port };
}

async function startEngine(context, port, extraEnv = {}) {
  const token = "e".repeat(64);
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...context.env,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      ...extraEnv,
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
    headers: { authorization: `Bearer ${token}` },
    getStderr: () => stderr,
  };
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
      // Reader cancelled at the end of the test.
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

function seedScheduledOperation(repository, {
  operationId,
  chatId,
  createdAt,
  tunnel = false,
}) {
  repository.insertScheduled({
    operationId,
    tunnel,
    packageRoot: process.cwd(),
    chatId,
    sessionId: chatId,
    createdAt,
  });
}

test("in-chat restart dispatches a detached systemd-run transaction without synchronous host mutation", async (t) => {
  const context = setup(t);
  const result = runCli(context, ["restart", "--tunnel"], inChatEnv({
    FAKE_SYSTEMD_RUN_EXEC: "0",
  }));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.scheduled, true);
  assert.equal(payload.tunnel, true);
  assert.match(payload.operationId, OPERATION_ID_PATTERN);

  const calls = systemdRunCalls(context);
  assert.equal(calls.length, 1);
  const args = calls[0];
  assert.equal(args[0], "--user");
  assert.ok(args.includes("--collect"));
  assert.ok(args.includes("--quiet"));
  assert.ok(args.includes("--service-type=exec"));
  assert.ok(args.includes(`--unit=pi-kit-update-${payload.operationId.replaceAll("-", "")}`));
  assert.ok(args.includes(`--working-directory=${context.home}`));
  assert.ok(args.includes(`--setenv=PI_KIT_HOME=${context.home}`));
  assert.ok(args.some((arg) => arg.startsWith("--setenv=PATH=")));
  assert.ok(args.includes(resolve("bin/pi-kit.mjs")));
  assert.deepEqual(args.slice(-3), ["internal", "update-run", payload.operationId]);

  const host = lines(context.hostLog);
  assert.ok(host.every((line) => line === "systemctl --user is-active pi-kit-engine.service"), host.join("\n"));
  assert.ok(!host.some((line) => line.startsWith("docker ")));
  assert.ok(!host.some((line) => line.includes("systemctl --user restart")));

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = updates.findById(payload.operationId);
  assert.equal(operation.status, "scheduled");
  assert.equal(operation.activeKey, "update");
  assert.equal(operation.chatId, "chat-1");
  assert.equal(operation.sessionId, "chat-1");
  assert.equal(operation.tunnel, true);
  assert.deepEqual(updates.listSteps(payload.operationId).map((step) => step.status), [
    "pending",
    "pending",
    "pending",
    "pending",
  ]);
});

test("detached update transaction refreshes runtime config and the launcher, starts Compose, restarts the engine, and verifies readiness in order", { timeout: 45_000 }, async (t) => {
  const context = setup(t);
  const engineServer = await startLoopbackServer(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  const webServer = await startLoopbackServer(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ok");
  });
  const stale = join(context.root, "stale-package");
  mkdirSync(stale, { recursive: true });
  writeFileSync(context.paths.launcherFile, "#!/bin/sh\necho stale-launcher\n", { mode: 0o755 });
  symlinkSync(stale, join(context.home, "current"), "dir");

  const result = runCli(context, ["restart"], inChatEnv({
    FAKE_SYSTEMD_RUN_EXEC: "1",
    FAKE_WEB_RUNNING: "1",
    PI_KIT_ENGINE_BIND: "127.0.0.1",
    PI_KIT_ENGINE_PORT: String(engineServer.port),
    PI_KIT_WEB_PORT: String(webServer.port),
  }));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { operationId } = JSON.parse(result.stdout);

  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = await waitFor(() => {
    const record = updates.findById(operationId);
    return record !== null && ["succeeded", "failed", "cancelled", "interrupted"].includes(record.status)
      ? record
      : null;
  }, "transaction completion", 20_000);
  assert.equal(operation.status, "succeeded", JSON.stringify({
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    steps: updates.listSteps(operationId),
  }));
  assert.equal(operation.errorCode, null);
  assert.equal(operation.activeKey, null);
  assert.equal(operation.currentStep, null);
  assert.equal(operation.noticeDelivery, null);

  const steps = updates.listSteps(operationId);
  assert.deepEqual(steps.map((step) => step.name), [
    "refresh-links",
    "compose-up",
    "restart-engine",
    "verify",
  ]);
  assert.ok(steps.every((step) => step.status === "succeeded"));
  assert.ok(steps.every((step) => step.startedAt !== null && step.finishedAt !== null));
  assert.ok(steps.every((step) => step.summary.length > 0 && step.summary.length <= 500));

  const host = lines(context.hostLog);
  const upIndex = host.findIndex((line) => line.startsWith("docker ") && line.includes(" up -d --build"));
  const restartIndex = host.findIndex((line) => line === "systemctl --user restart pi-kit-engine.service");
  assert.ok(upIndex >= 0, host.join("\n"));
  assert.ok(restartIndex >= 0, host.join("\n"));
  assert.ok(upIndex < restartIndex, "Compose must start before the engine restart");
  const launcherAtUp = readFileSync(context.launcherLog, "utf8");
  assert.ok(launcherAtUp.includes(resolve("bin", "pi-kit.mjs")), launcherAtUp);
  assert.ok(!launcherAtUp.includes("stale-launcher"), "refresh-links must regenerate the launcher before compose-up");
  assert.equal(readlinkSync(join(context.home, "current")), stale, "leftover current symlink is ignored");
});

test("compose failure prevents the engine restart and skips verify", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const result = runCli(context, ["restart"], inChatEnv({
    FAKE_SYSTEMD_RUN_EXEC: "1",
    FAKE_DOCKER_UP_FAIL: "1",
    PI_KIT_ENGINE_BIND: "127.0.0.1",
    PI_KIT_ENGINE_PORT: "24999",
    PI_KIT_WEB_PORT: "24998",
  }));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { operationId } = JSON.parse(result.stdout);
  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const operation = await waitFor(() => {
    const record = updates.findById(operationId);
    return record !== null && record.status === "failed" ? record : null;
  }, "failed transaction", 20_000);
  assert.equal(operation.errorCode, "compose_start_failed");
  assert.equal(operation.activeKey, null);
  assert.match(operation.errorMessage, /simulated compose failure/);
  const steps = updates.listSteps(operationId);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "failed", "skipped", "skipped"]);
  const executed = steps.filter((step) => step.status !== "skipped");
  assert.ok(executed.every((step) => step.startedAt !== null && step.finishedAt !== null));
  assert.ok(executed.every((step) => step.summary.length > 0 && step.summary.length <= 500));
  const host = lines(context.hostLog);
  assert.ok(host.some((line) => line.startsWith("docker ") && line.includes(" up -d --build")));
  assert.ok(!host.some((line) => line.includes("systemctl --user restart")));
  assert.ok(!host.some((line) => line.includes("--status running --services")));
});

test("a second in-chat restart is rejected with update_in_progress and creates no second operation", async (t) => {
  const context = setup(t);
  const first = runCli(context, ["restart"], inChatEnv({ FAKE_SYSTEMD_RUN_EXEC: "0" }));
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const second = runCli(context, ["restart"], inChatEnv({ FAKE_SYSTEMD_RUN_EXEC: "0" }));
  assert.equal(second.status, 1);
  const error = parseCliError(second.stderr, "update_in_progress");
  assert.equal(error.code, "update_in_progress");
  assert.match(error.message, new RegExp(JSON.parse(first.stdout).operationId));
  assert.equal(systemdRunCalls(context).length, 1);
  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  assert.equal(updates.listInFlight().length, 1);
});

test("unavailable systemd-run reports update_dispatch_unavailable with no host mutation and releases single-flight", async (t) => {
  const context = setup(t);
  const failed = runCli(context, ["restart"], inChatEnv({
    FAKE_SYSTEMD_RUN_EXEC: "0",
    FAKE_SYSTEMD_RUN_FAIL: "1",
  }));
  assert.equal(failed.status, 1);
  const stderrEntries = parseStderrJsonLines(failed.stderr);
  const dispatchLog = stderrEntries.find((entry) => entry.event === "update_dispatch_failed");
  assert.ok(dispatchLog, failed.stderr);
  assert.equal(dispatchLog.level, "error");
  assert.equal(dispatchLog.code, "update_dispatch_unavailable");
  assert.match(dispatchLog.operationId, OPERATION_ID_PATTERN);
  assert.equal(typeof dispatchLog.message, "string");
  const error = parseCliError(failed.stderr, "update_dispatch_unavailable");
  assert.equal(error.code, "update_dispatch_unavailable");
  assert.match(error.message, /systemd user session/);
  assert.match(error.message, /pi-kit service install/);
  assert.match(error.message, /external terminal/);
  assert.ok(error.message.length <= 500);
  const host = lines(context.hostLog);
  assert.ok(host.every((line) => line === "systemctl --user is-active pi-kit-engine.service"), host.join("\n"));
  assert.equal(existsSync(context.paths.launcherFile), false);
  const { updates } = openRepositories(context);
  t.after(() => updates.close());
  const latest = updates.latestOperation();
  assert.equal(latest.operation.id, dispatchLog.operationId);
  assert.equal(latest.operation.status, "failed");
  assert.equal(latest.operation.errorCode, "update_dispatch_unavailable");
  assert.equal(latest.operation.activeKey, null);
  assert.ok(latest.steps.every((step) => step.status === "skipped"));

  const notifications = new NotificationRepository(context.paths.databaseFile);
  t.after(() => notifications.close());
  const published = notifications.list({ limit: 10 });
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "error");
  assert.equal(published[0].title, "Host update failed");
  assert.equal(published[0].ref, "/operations");
  assert.match(published[0].body, /update_dispatch_unavailable/);

  const retried = runCli(context, ["restart"], inChatEnv({ FAKE_SYSTEMD_RUN_EXEC: "0" }));
  assert.equal(retried.status, 0, retried.stderr || retried.stdout);
  assert.equal(JSON.parse(retried.stdout).scheduled, true);
});

test("inactive engine unit refuses in-chat dispatch before recording an operation or mutating the host", async (t) => {
  const context = setup(t);
  const result = runCli(context, ["restart", "--tunnel"], inChatEnv({
    FAKE_ENGINE_ACTIVE: "0",
    FAKE_SYSTEMD_RUN_EXEC: "0",
  }));
  assert.equal(result.status, 1);
  const error = parseCliError(result.stderr, "update_dispatch_unavailable");
  assert.equal(error.code, "update_dispatch_unavailable");
  assert.match(error.message, /active pi-kit-engine\.service/);
  assert.match(error.message, /pi-kit service install/);
  assert.match(error.message, /external terminal/);
  assert.deepEqual(lines(context.hostLog), ["systemctl --user is-active pi-kit-engine.service"]);
  assert.equal(systemdRunCalls(context).length, 0);
  assert.equal(existsSync(context.paths.databaseFile), false, "refusal must not record an operation");
  assert.equal(existsSync(context.paths.launcherFile), false, "refusal must not install the launcher");
});

test("engine reconciles interrupted work, delivers snapshot/SSE notices once, records chat_missing, and reports doctor", { timeout: 60_000 }, async (t) => {
  const context = setup(t);
  const { updates, chats } = openRepositories(context);
  const existingChatId = "11111111-1111-4111-8111-111111111111";
  const deletedChatId = "22222222-2222-4222-8222-222222222222";
  const deadOperationId = "33333333-3333-4333-8333-333333333333";
  const deliveredOperationId = "44444444-4444-4444-8444-444444444444";
  const missingOperationId = "55555555-5555-4555-8555-555555555555";
  const liveOperationId = "66666666-6666-4666-8666-666666666666";
  const base = Date.parse("2026-12-14T12:00:00.000Z");
  const at = (offset) => new Date(base + offset).toISOString();
  chats.create({
    id: existingChatId,
    title: "Existing",
    createdAt: at(0),
    updatedAt: at(0),
    busy: false,
  });
  chats.create({
    id: deletedChatId,
    title: "Deleted",
    createdAt: at(0),
    updatedAt: at(0),
    busy: false,
  });
  chats.delete(deletedChatId);

  seedScheduledOperation(updates, {
    operationId: deliveredOperationId,
    chatId: existingChatId,
    createdAt: at(2_000),
  });
  updates.markRunning(deliveredOperationId, { pid: 10, starttime: "1", bootId: "boot" }, at(2_000));
  updates.startStep(deliveredOperationId, "refresh-links", at(2_000));
  updates.finishStep(deliveredOperationId, "refresh-links", {
    status: "succeeded",
    finishedAt: at(2_500),
    exitCode: 0,
    summary: "Refreshed runtime config",
  });
  updates.skipPendingSteps(deliveredOperationId, at(2_500), "Skipped after compose failed");
  updates.finishOperation(deliveredOperationId, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt: at(2_500),
  });

  seedScheduledOperation(updates, {
    operationId: missingOperationId,
    chatId: deletedChatId,
    createdAt: at(3_000),
  });
  updates.markRunning(missingOperationId, { pid: 11, starttime: "1", bootId: "boot" }, at(3_000));
  updates.finishOperation(missingOperationId, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt: at(3_500),
  });

  seedScheduledOperation(updates, {
    operationId: deadOperationId,
    chatId: null,
    createdAt: at(1_000),
  });
  updates.markRunning(deadOperationId, { pid: 999999999, starttime: "1", bootId: "old-boot" }, at(1_000));
  updates.startStep(deadOperationId, "refresh-links", at(1_000));
  updates.close();
  chats.close();

  const engine = await startEngine(context, 25_100 + Math.floor(Math.random() * 1_000));
  const { updates: liveUpdates } = openRepositories(context);
  t.after(() => liveUpdates.close());
  await waitFor(() => {
    const dead = liveUpdates.findById(deadOperationId);
    const missing = liveUpdates.findById(missingOperationId);
    const delivered = liveUpdates.findById(deliveredOperationId);
    return dead.status === "interrupted"
      && missing.noticeDelivery === "chat_missing"
      && delivered.noticeDelivery === "delivered";
  }, "startup reconciliation and delivery");

  const dead = liveUpdates.findById(deadOperationId);
  assert.equal(dead.errorCode, "update_interrupted");
  assert.equal(dead.activeKey, null);
  assert.equal(typeof dead.finishedAt, "string");
  assert.ok(liveUpdates.listSteps(deadOperationId).every((step) => step.status === "skipped"));
  assert.equal(liveUpdates.findById(missingOperationId).noticeDelivery, "chat_missing");

  const initialNotificationPage = await waitFor(async () => {
    const page = await (await fetch(`${engine.baseUrl}/v1/notifications`, {
      headers: engine.headers,
    })).json();
    return page.notifications.length === 3 ? page : null;
  }, "initial update notification mirror");
  const deliveredNotification = initialNotificationPage.notifications.find((notification) => (
    notification.body.includes(deliveredOperationId)
  ));
  assert.equal(deliveredNotification.title, "Host update succeeded");
  assert.equal(deliveredNotification.level, "info");
  assert.equal(deliveredNotification.ref, `/?chat=${existingChatId}`);
  const missingNotification = initialNotificationPage.notifications.find((notification) => (
    notification.body.includes(missingOperationId)
  ));
  assert.equal(missingNotification.title, "Host update succeeded");
  assert.equal(missingNotification.ref, "/operations");
  const deadNotification = initialNotificationPage.notifications.find((notification) => (
    notification.body.includes(deadOperationId)
  ));
  assert.equal(deadNotification.title, "Host update interrupted");
  assert.equal(deadNotification.level, "warning");
  assert.equal(deadNotification.ref, "/operations");

  const snapshotResponse = await fetch(`${engine.baseUrl}/v1/sessions/${existingChatId}`, {
    headers: engine.headers,
  });
  assert.equal(snapshotResponse.status, 200);
  const initialSnapshot = await snapshotResponse.json();
  assert.equal(initialSnapshot.notices.length, 1);
  assert.equal(initialSnapshot.notices[0].operationId, deliveredOperationId);
  assert.equal(initialSnapshot.notices[0].title, "Host update succeeded");
  assert.equal(initialSnapshot.notices[0].level, "info");
  assert.match(initialSnapshot.notices[0].body, /refresh-links: succeeded - Refreshed runtime config/);
  assert.equal(initialSnapshot.history, undefined, "legacy snapshots keep the unchanged no-query shape");

  const structuredResponse = await fetch(`${engine.baseUrl}/v1/sessions/${existingChatId}?limit=30`, {
    headers: engine.headers,
  });
  assert.equal(structuredResponse.status, 200);
  const structuredSnapshot = await structuredResponse.json();
  assert.equal(structuredSnapshot.messages, undefined);
  assert.equal(structuredSnapshot.history.noticesMerged, true);
  assert.deepEqual(structuredSnapshot.notices, initialSnapshot.notices);
  assert.deepEqual(structuredSnapshot.history.entries, [{
    type: "notice",
    id: initialSnapshot.notices[0].id,
    createdAt: initialSnapshot.notices[0].createdAt,
    level: initialSnapshot.notices[0].level,
    title: initialSnapshot.notices[0].title,
    body: initialSnapshot.notices[0].body,
    operationId: initialSnapshot.notices[0].operationId,
  }]);

  const events = await openEvents(engine.baseUrl, engine.headers);
  t.after(() => events.close());
  await waitFor(() => events.state.text.includes('"type":"ready"'), "SSE ready");

  const liveAt = "2030-01-01T00:00:00.000Z";
  seedScheduledOperation(liveUpdates, {
    operationId: liveOperationId,
    chatId: existingChatId,
    createdAt: liveAt,
  });
  liveUpdates.markRunning(liveOperationId, { pid: 12, starttime: "1", bootId: "boot" }, liveAt);
  liveUpdates.finishOperation(liveOperationId, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt: liveAt,
  });

  const liveNoticeEvent = await waitFor(() => {
    const event = parseSseEvents(events.state.text).find((record) => (
      record.type === "notice"
      && record.chatId === existingChatId
      && typeof record.noticeId === "string"
      && record.message.startsWith("Host update succeeded")
    ));
    return event ?? null;
  }, "live SSE notice", 10_000);
  assert.equal(liveNoticeEvent.level, "info");
  await waitFor(() => liveUpdates.findById(liveOperationId).noticeDelivery === "delivered", "delivery mark");
  const liveNotificationPage = await waitFor(async () => {
    const page = await (await fetch(`${engine.baseUrl}/v1/notifications`, {
      headers: engine.headers,
    })).json();
    return page.notifications.length === 4 ? page : null;
  }, "live update notification mirror");
  const liveNotifications = liveNotificationPage.notifications.filter((notification) => (
    notification.body.includes(liveOperationId)
  ));
  assert.equal(liveNotifications.length, 1);
  assert.equal(liveNotifications[0].ref, `/?chat=${existingChatId}`);
  const afterResponse = await fetch(`${engine.baseUrl}/v1/sessions/${existingChatId}`, {
    headers: engine.headers,
  });
  const afterSnapshot = await afterResponse.json();
  assert.equal(afterSnapshot.notices.length, 2);
  assert.equal(afterSnapshot.notices.filter((notice) => notice.id === liveNoticeEvent.noticeId).length, 1);
  assert.equal(afterSnapshot.notices.find((notice) => notice.id === liveNoticeEvent.noticeId).operationId, liveOperationId);

  const afterStructured = await (await fetch(`${engine.baseUrl}/v1/sessions/${existingChatId}?limit=30`, {
    headers: engine.headers,
  })).json();
  assert.equal(afterStructured.history.noticesMerged, true);
  assert.deepEqual(afterStructured.notices, afterSnapshot.notices);
  assert.deepEqual(
    afterStructured.history.entries.map((entry) => entry.id),
    afterSnapshot.notices.map((notice) => notice.id),
    "structured history merges durable notices into the timeline in chronological order",
  );
  assert.ok(
    afterStructured.history.entries.every((entry, index) => (
      entry.type === "notice"
      && entry.createdAt === afterSnapshot.notices[index].createdAt
      && entry.operationId === afterSnapshot.notices[index].operationId
    )),
  );

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_400));
  const repeatSnapshot = await (await fetch(`${engine.baseUrl}/v1/sessions/${existingChatId}`, {
    headers: engine.headers,
  })).json();
  assert.equal(repeatSnapshot.notices.length, 2, "repeated delivery ticks must not duplicate notices");
  const repeatNotifications = await (await fetch(`${engine.baseUrl}/v1/notifications`, {
    headers: engine.headers,
  })).json();
  assert.equal(repeatNotifications.notifications.length, 4, "repeated delivery ticks must not duplicate notifications");
  assert.equal(
    repeatNotifications.notifications.filter((notification) => notification.body.includes(liveOperationId)).length,
    1,
  );
  const matchingSse = parseSseEvents(events.state.text).filter((record) => (
    record.type === "notice" && record.noticeId === liveNoticeEvent.noticeId
  ));
  assert.equal(matchingSse.length, 1, "SSE notice must be emitted once");

  const doctorResponse = await fetch(`${engine.baseUrl}/v1/doctor?refresh=1`, { headers: engine.headers });
  const doctor = await doctorResponse.json();
  const updateCheck = doctor.checks.find((check) => check.name === "update-operation");
  assert.ok(updateCheck);
  assert.equal(updateCheck.required, false);
  assert.equal(updateCheck.ok, true);
  assert.match(updateCheck.detail, new RegExp(`status=succeeded id=${liveOperationId}`));

  const cliDoctor = runCli(context, ["doctor"]);
  assert.equal(cliDoctor.status, 0, cliDoctor.stderr || cliDoctor.stdout);
  const checks = JSON.parse(cliDoctor.stdout);
  const cliUpdateCheck = checks.find((check) => check.name === "update-operation");
  assert.match(cliUpdateCheck.detail, new RegExp(`id=${liveOperationId}`));
});

test("deliberate SIGTERM cancels the transaction, skips later steps, and delivers only a cancelled warning notice", { timeout: 45_000 }, async (t) => {
  const context = setup(t);
  const chatId = "11111111-1111-4111-8111-111111111111";
  const operationId = "22222222-2222-4222-8222-222222222222";
  const { updates, chats } = openRepositories(context);
  chats.create({
    id: chatId,
    title: "Cancel chat",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  seedScheduledOperation(updates, {
    operationId,
    chatId,
    createdAt: "2026-12-14T12:00:01.000Z",
  });
  updates.close();
  chats.close();

  const child = spawn(process.execPath, [resolve("dist/cli.js"), "internal", "update-run", operationId], {
    cwd: process.cwd(),
    env: {
      ...context.env,
      FAKE_DOCKER_UP_DELAY_TICKS: "200",
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: "25999",
      PI_KIT_WEB_PORT: "25998",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  const exitPromise = new Promise((resolvePromise) => {
    child.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  await waitFor(
    () => lines(context.hostLog).some((line) => line.startsWith("docker ") && line.includes(" up -d --build")),
    "compose up running",
  );
  child.kill("SIGTERM");
  const exited = await Promise.race([
    exitPromise,
    new Promise((resolvePromise) => setTimeout(() => resolvePromise({ code: null, signal: "timeout" }), 8_000)),
  ]);
  assert.equal(exited.code, 143, JSON.stringify(exited));

  const { updates: after } = openRepositories(context);
  t.after(() => after.close());
  const operation = after.findById(operationId);
  assert.equal(operation.status, "cancelled");
  assert.equal(operation.errorCode, "update_cancelled");
  assert.equal(operation.activeKey, null);
  const steps = after.listSteps(operationId);
  assert.deepEqual(steps.map((step) => step.status), ["succeeded", "cancelled", "skipped", "skipped"]);
  assert.equal(steps[1].summary, "Cancelled by SIGTERM/SIGINT");
  assert.ok(!lines(context.hostLog).some((line) => line.includes("systemctl --user restart")));

  const engine = await startEngine(context, 26_100 + Math.floor(Math.random() * 1_000));
  await waitFor(() => after.findById(operationId).noticeDelivery === "delivered", "cancelled notice delivery");
  const cancelledNotifications = await waitFor(async () => {
    const page = await (await fetch(`${engine.baseUrl}/v1/notifications`, {
      headers: engine.headers,
    })).json();
    return page.notifications.length === 1 ? page : null;
  }, "cancelled update notification mirror");
  assert.equal(cancelledNotifications.notifications[0].source, "update");
  assert.equal(cancelledNotifications.notifications[0].title, "Host update cancelled");
  assert.equal(cancelledNotifications.notifications[0].level, "warning");
  assert.equal(cancelledNotifications.notifications[0].ref, `/?chat=${chatId}`);
  assert.match(cancelledNotifications.notifications[0].body, /update_cancelled/);
  const snapshot = await (await fetch(`${engine.baseUrl}/v1/sessions/${chatId}`, {
    headers: engine.headers,
  })).json();
  assert.equal(snapshot.notices.length, 1);
  assert.equal(snapshot.notices[0].title, "Host update cancelled");
  assert.equal(snapshot.notices[0].level, "warning");
  assert.match(snapshot.notices[0].body, /update_cancelled/);
  assert.ok(!/succeeded/i.test(snapshot.notices[0].title));
  assert.equal(snapshot.history, undefined);

  const structured = await (await fetch(`${engine.baseUrl}/v1/sessions/${chatId}?limit=30`, {
    headers: engine.headers,
  })).json();
  assert.equal(structured.history.noticesMerged, true);
  assert.deepEqual(structured.notices, snapshot.notices);
  assert.deepEqual(structured.history.entries, [{
    type: "notice",
    id: snapshot.notices[0].id,
    createdAt: snapshot.notices[0].createdAt,
    level: snapshot.notices[0].level,
    title: snapshot.notices[0].title,
    body: snapshot.notices[0].body,
    operationId: snapshot.notices[0].operationId,
  }]);
});

test("external terminal restart keeps the synchronous call order and creates no update record", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const result = runCli(context, ["restart", "--tunnel"], { FAKE_WEB_RUNNING: "0" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.started, true);
  assert.equal(payload.tunnel, true);
  assert.deepEqual(payload.engine, { restarted: true });
  assert.equal(payload.warning, null);
  const host = lines(context.hostLog);
  const isActive = host.indexOf("systemctl --user is-active pi-kit-engine.service");
  const restart = host.indexOf("systemctl --user restart pi-kit-engine.service");
  const compose = host.findIndex((line) => line.startsWith("docker ") && line.includes(" up -d --build"));
  assert.ok(isActive >= 0 && restart > isActive && compose > restart, host.join("\n"));
  assert.equal(systemdRunCalls(context).length, 0);
  const updates = new UpdateRepository(context.paths.databaseFile);
  t.after(() => updates.close());
  assert.equal(updates.latestOperation(), null, "external restart must not create update state");
  const notifications = new NotificationRepository(context.paths.databaseFile);
  t.after(() => notifications.close());
  const published = notifications.list({ limit: 10 });
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "info");
  assert.equal(published[0].title, "Host update succeeded");
  assert.equal(published[0].ref, "/operations");
  assert.match(published[0].body, /Engine: restarted/);
});

test("running internal update-run id is rejected before config or host construction with no mutations", async (t) => {
  const context = setup(t);
  const runningId = "99999999-9999-4999-8999-999999999999";
  const startedAt = "2026-12-14T12:00:01.000Z";
  const seeded = new UpdateRepository(context.paths.databaseFile);
  seedScheduledOperation(seeded, {
    operationId: runningId,
    chatId: "chat-1",
    createdAt: "2026-12-14T12:00:00.000Z",
  });
  assert.equal(
    seeded.markRunning(runningId, { pid: 77, starttime: "88", bootId: "boot-a" }, startedAt),
    true,
  );
  seeded.close();

  rmSync(context.paths.configFile, { force: true });
  rmSync(context.paths.envFile, { force: true });
  rmSync(context.paths.memoryDirectory, { recursive: true, force: true });
  rmSync(context.paths.sessionsDirectory, { recursive: true, force: true });
  rmSync(context.paths.agentRunsDirectory, { recursive: true, force: true });
  rmSync(join(context.home, "SOUL.md"), { force: true });
  rmSync(join(context.home, "USER.md"), { force: true });
  rmSync(join(context.home, "AGENTS.md"), { force: true });
  writeFileSync(context.hostLog, "");

  const running = runCli(context, ["internal", "update-run", runningId]);
  assert.equal(running.status, 1);
  assert.equal(parseCliError(running.stderr, "update_operation_running").code, "update_operation_running");
  assert.equal(existsSync(context.paths.configFile), false);
  assert.equal(existsSync(context.paths.envFile), false);
  assert.equal(existsSync(context.paths.memoryDirectory), false);
  assert.equal(existsSync(context.paths.sessionsDirectory), false);
  assert.equal(existsSync(context.paths.agentRunsDirectory), false);
  assert.equal(existsSync(join(context.home, "SOUL.md")), false);
  assert.equal(existsSync(join(context.home, "AGENTS.md")), false);
  assert.equal(existsSync(context.paths.launcherFile), false);
  assert.deepEqual(lines(context.hostLog), []);
  const verified = new UpdateRepository(context.paths.databaseFile);
  t.after(() => verified.close());
  const operation = verified.findById(runningId);
  assert.equal(operation.status, "running");
  assert.equal(operation.startedAt, startedAt);
  assert.equal(operation.activeKey, "update");
  assert.deepEqual(
    verified.listSteps(runningId).map((step) => step.status),
    ["pending", "pending", "pending", "pending"],
  );
});

test("terminal and missing internal update-run ids exit without config, memory, launcher, or host mutations", async (t) => {
  const context = setup(t);
  const terminalId = "77777777-7777-4777-8777-777777777777";
  const missingId = "88888888-8888-4888-8888-888888888888";
  const finishedAt = "2026-12-14T12:00:01.000Z";
  const seeded = new UpdateRepository(context.paths.databaseFile);
  seedScheduledOperation(seeded, {
    operationId: terminalId,
    chatId: "chat-1",
    createdAt: "2026-12-14T12:00:00.000Z",
  });
  seeded.markRunning(terminalId, { pid: 55, starttime: "77", bootId: "boot-a" }, "2026-12-14T12:00:00.000Z");
  seeded.finishOperation(terminalId, {
    status: "succeeded",
    errorCode: null,
    errorMessage: null,
    finishedAt,
  });
  seeded.close();

  rmSync(context.paths.configFile, { force: true });
  rmSync(context.paths.envFile, { force: true });
  rmSync(context.paths.memoryDirectory, { recursive: true, force: true });
  rmSync(context.paths.sessionsDirectory, { recursive: true, force: true });
  rmSync(context.paths.agentRunsDirectory, { recursive: true, force: true });
  rmSync(join(context.home, "SOUL.md"), { force: true });
  rmSync(join(context.home, "USER.md"), { force: true });
  rmSync(join(context.home, "AGENTS.md"), { force: true });
  writeFileSync(context.hostLog, "");

  const terminal = runCli(context, ["internal", "update-run", terminalId]);
  assert.equal(terminal.status, 0, terminal.stderr || terminal.stdout);
  assert.deepEqual(JSON.parse(terminal.stdout), {
    exitCode: 0,
    operationId: terminalId,
    status: "succeeded",
  });
  assert.equal(existsSync(context.paths.configFile), false);
  assert.equal(existsSync(context.paths.envFile), false);
  assert.equal(existsSync(context.paths.memoryDirectory), false);
  assert.equal(existsSync(context.paths.sessionsDirectory), false);
  assert.equal(existsSync(context.paths.agentRunsDirectory), false);
  assert.equal(existsSync(join(context.home, "SOUL.md")), false);
  assert.equal(existsSync(join(context.home, "AGENTS.md")), false);
  assert.equal(existsSync(context.paths.launcherFile), false);
  assert.deepEqual(lines(context.hostLog), []);
  const verified = new UpdateRepository(context.paths.databaseFile);
  t.after(() => verified.close());
  assert.equal(verified.findById(terminalId).finishedAt, finishedAt);

  const missing = runCli(context, ["internal", "update-run", missingId]);
  assert.equal(missing.status, 1);
  assert.equal(parseCliError(missing.stderr, "update_operation_not_found").code, "update_operation_not_found");
  assert.equal(existsSync(context.paths.configFile), false);
  assert.equal(existsSync(context.paths.envFile), false);
  assert.equal(existsSync(context.paths.memoryDirectory), false);
  assert.deepEqual(lines(context.hostLog), []);

  const emptyHome = join(context.root, "empty-home");
  const freshMissing = runCli(
    context,
    ["internal", "update-run", missingId],
    { PI_KIT_HOME: emptyHome },
  );
  assert.equal(freshMissing.status, 1);
  assert.equal(parseCliError(freshMissing.stderr, "update_operation_not_found").code, "update_operation_not_found");
  assert.equal(existsSync(emptyHome), false);
});

test("engine record is written while running and removed on failed start and graceful shutdown", { timeout: 30_000 }, async (t) => {
  const failed = setup(t);
  const busy = await startLoopbackServer(t, (_request, response) => { response.end("busy"); });
  const blocked = spawnSync(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...failed.env,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(busy.port),
      PI_KIT_ENGINE_TOKEN: "f".repeat(64),
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.notEqual(blocked.status, 0, blocked.stdout);
  assert.equal(
    existsSync(join(failed.paths.runDirectory, "engine.json")),
    false,
    "failed start must remove the engine record",
  );

  const context = setup(t);
  const engine = await startEngine(context, 27_200 + Math.floor(Math.random() * 300));
  const recordPath = join(context.paths.runDirectory, "engine.json");
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(record.version, 1);
  assert.equal(record.pid, engine.child.pid);
  assert.equal(typeof record.starttime, "string");
  assert.ok(record.bootId.length > 0);
  assert.equal(statSync(recordPath).mode & 0o777, 0o600);
  await stopChild(engine.child);
  assert.equal(existsSync(recordPath), false, "graceful shutdown must remove the engine record");
});

test("a failed second engine start on a busy port preserves the running engine's marker", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const engine = await startEngine(context, 28_100 + Math.floor(Math.random() * 300));
  const recordPath = join(context.paths.runDirectory, "engine.json");
  const before = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(before.pid, engine.child.pid);

  const blocked = spawnSync(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...context.env,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(new URL(engine.baseUrl).port),
      PI_KIT_ENGINE_TOKEN: "f".repeat(64),
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.notEqual(blocked.status, 0, blocked.stdout);
  assert.match(blocked.stderr, /EADDRINUSE|address already in use/i);
  assert.deepEqual(JSON.parse(readFileSync(recordPath, "utf8")), before);
  assert.equal((await fetch(`${engine.baseUrl}/healthz`)).ok, true);
});

test("a stale recycled engine record does not make an external terminal restart in-tree", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  mkdirSync(context.paths.runDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(context.paths.runDirectory, "engine.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      bootId,
      starttime: "0",
      startedAt: "2026-12-14T12:00:00.000Z",
    }),
  );
  const result = runCli(context, ["restart"], { FAKE_WEB_RUNNING: "0" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.started, true);
  assert.deepEqual(payload.engine, { restarted: true });
  assert.equal(systemdRunCalls(context).length, 0);
  assert.ok(lines(context.hostLog).includes("systemctl --user restart pi-kit-engine.service"));
  const updates = new UpdateRepository(context.paths.databaseFile);
  t.after(() => updates.close());
  assert.equal(updates.latestOperation(), null, "terminal restart must not create update state");
  const notifications = new NotificationRepository(context.paths.databaseFile);
  t.after(() => notifications.close());
  assert.equal(notifications.list({ limit: 10 }).length, 1);
});

test("engine shutdown after an update tick logs no spurious update_tick_failed", { timeout: 30_000 }, async (t) => {
  const context = setup(t);
  const engine = await startEngine(context, 28_600 + Math.floor(Math.random() * 200));
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_200));
  await stopChild(engine.child);
  assert.doesNotMatch(engine.getStderr(), /update_tick_failed/);
  assert.equal(existsSync(join(context.paths.runDirectory, "engine.json")), false);
});
