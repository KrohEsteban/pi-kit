import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";
import { SystemProcessLiveness } from "../../dist/infrastructure/process-liveness.js";

const ENTRY = (role, text) => ({
  timestamp: "2026-12-14T12:00:00.000Z",
  chat_id: "chat-1",
  role,
  text,
});

const liveness = new SystemProcessLiveness();

async function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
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
    await delay(25);
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function isAlive(pid) {
  return liveness.isAlive(pid, null, null);
}

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function writeHistory(home, entries) {
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(
    join(home, "memory", "history.jsonl"),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

function createContext(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-dream-lock-int-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  writeExecutable(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n");
  const cleanups = [];
  const context = {
    root,
    home,
    bin,
    cleanups,
    trackChild(child) {
      cleanups.push(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGKILL");
        await Promise.race([
          new Promise((resolvePromise) => child.once("close", resolvePromise)),
          delay(3_000),
        ]);
      });
    },
    trackPid(pid) {
      cleanups.push(async () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          return;
        }
        await Promise.race([
          waitFor(() => !isAlive(pid), `process ${pid} exit`, 3_000).catch(() => undefined),
        ]);
      });
    },
  };
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // Best-effort cleanup of test processes.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return context;
}

function cliEnv(context, extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("PI_KIT_") || key.startsWith("FAKE_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: context.root,
    PI_KIT_HOME: context.home,
    PATH: `${context.bin}:${env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    ...extraEnv,
  };
}

function runCli(context, args, extraEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    cwd: process.cwd(),
    env: cliEnv(context, extraEnv),
    encoding: "utf8",
    timeout: 15_000,
  });
}

function spawnCli(context, args, extraEnv = {}) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], {
    cwd: process.cwd(),
    env: cliEnv(context, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdoutText = "";
  child.stderrText = "";
  child.stdout.on("data", (chunk) => { child.stdoutText += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { child.stderrText += chunk.toString("utf8"); });
  context.trackChild(child);
  return child;
}

function readLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

function databasePath(home) {
  return join(home, "state", "pi-kit.sqlite");
}

function readLock(home) {
  const path = databasePath(home);
  if (!existsSync(path)) return null;
  const database = openSqliteDatabase(path);
  try {
    const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
    return row === undefined ? null : { ...row };
  } finally {
    database.close();
  }
}

function seedLock(home, record) {
  const database = openSqliteDatabase(databasePath(home));
  try {
    database.prepare("DELETE FROM dream_locks WHERE id = 1").run();
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.runId,
      record.ownerHost,
      record.ownerPid,
      record.ownerStarttime,
      record.ownerBootId,
      record.childPid,
      record.childStarttime,
      record.childBootId,
      record.acquiredAt,
      record.expiresAt,
    );
  } finally {
    database.close();
  }
}

function updateLockExpiry(home, expiresAt) {
  const database = openSqliteDatabase(databasePath(home));
  try {
    database.prepare("UPDATE dream_locks SET expires_at = ? WHERE id = 1").run(expiresAt);
  } finally {
    database.close();
  }
}

function listFilesRecursive(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(relative(root, full).split(sep).join("/"));
    }
  };
  visit(root);
  return files;
}

function snapshotDreamFiles(home) {
  const memoryRoot = join(home, "memory");
  const files = {};
  for (const relativePath of listFilesRecursive(memoryRoot)) {
    files[relativePath] = readFileSync(join(memoryRoot, relativePath), "utf8");
  }
  const runsRoot = join(home, "agent-runs");
  const runs = existsSync(runsRoot) ? readdirSync(runsRoot).sort() : [];
  return { files, runs };
}

async function waitForHangingDream(context, pidFile, readyFile) {
  const childPid = await waitFor(() => {
    if (!existsSync(pidFile)) return null;
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!/^[1-9][0-9]*$/.test(raw)) return null;
    return Number.parseInt(raw, 10);
  }, "fake Pi pid file");
  context.trackPid(childPid);
  await waitFor(
    () => existsSync(readyFile) && readFileSync(readyFile, "utf8").trim() === String(childPid),
    "fake Pi hang barrier",
  );
  const lock = await waitFor(() => {
    const row = readLock(context.home);
    return row !== null && row.child_pid === childPid ? row : null;
  }, "Dream lock child identity");
  return { childPid, lock };
}

async function killPidAndWait(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  await waitFor(() => !isAlive(pid), `process ${pid} exit`, 5_000);
}

async function waitForChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolvePromise) => child.once("close", resolvePromise));
}

async function startEngine(context, { port, token, env = {} }) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: cliEnv(context, {
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      ...env,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const baseUrl = `http://127.0.0.1:${port}`;
  context.cleanups.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolvePromise) => child.once("close", resolvePromise)),
      delay(7_000),
    ]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await waitFor(async () => {
    if (child.exitCode !== null) {
      throw new Error(`Engine exited early with code ${child.exitCode}: ${stderr}`);
    }
    const response = await fetch(`${baseUrl}/healthz`).catch(() => null);
    return response?.ok === true;
  }, "engine health");
  return { child, baseUrl };
}

test("cross-process Dream contention rejects writer B with bounded typed dream_running and no additional mutation or child", { timeout: 40_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "first"), ENTRY("assistant", "second")]);
  mkdirSync(join(context.home, "memory", "staging"), { recursive: true });
  writeFileSync(join(context.home, "memory", "staging", "pending.md"), "pending idea\n");
  const pidFile = join(context.root, "dream.pid");
  const readyFile = join(context.root, "dream.ready");
  const argsLog = join(context.root, "args.jsonl");

  const owner = spawnCli(context, ["dream"], {
    FAKE_ROLE_HANG: "1",
    FAKE_ROLE_HANG_KEEPALIVE: "1",
    FAKE_ROLE_PID_FILE: pidFile,
    FAKE_ROLE_HANG_READY_FILE: readyFile,
    FAKE_PI_ARGS_APPEND: argsLog,
  });
  const { lock } = await waitForHangingDream(context, pidFile, readyFile);
  assert.equal(lock.owner_pid, owner.pid);
  assert.equal(readLines(argsLog).length, 1, "owner spawned exactly one child");

  const before = snapshotDreamFiles(context.home);
  const startedAt = Date.now();
  const contender = runCli(context, ["dream"]);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(contender.status, 1, contender.stderr || contender.stdout);
  assert.ok(elapsedMs < 5_000, `contender must fail fast, took ${elapsedMs}ms`);
  const error = JSON.parse(contender.stderr);
  assert.equal(error.code, "dream_running");
  assert.match(error.message, /^A Dream run is already active/);
  assert.doesNotMatch(error.message, /--recover-lock/);
  assert.equal(contender.stdout.trim(), "", "failed contender emits no success JSON");

  const activeRecover = runCli(context, ["dream", "--recover-lock"]);
  assert.equal(activeRecover.status, 1, activeRecover.stderr || activeRecover.stdout);
  const recoverError = JSON.parse(activeRecover.stderr);
  assert.equal(recoverError.code, "dream_running");
  assert.match(recoverError.message, /^A Dream run is already active/);

  assert.deepEqual(snapshotDreamFiles(context.home), before, "contention must not mutate memory, cursor, staging, archive, or runs");
  assert.equal(readLines(argsLog).length, 1, "contention must not spawn another child");
  assert.equal(readLock(context.home).run_id, lock.run_id, "contending writer must not replace the lease");
});

test("SIGKILL owner leaves a stale lease that the next CLI Dream reclaims automatically", { timeout: 40_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "remember this")]);
  const pidFile = join(context.root, "dream.pid");
  const readyFile = join(context.root, "dream.ready");
  const argsLog = join(context.root, "args.jsonl");

  const owner = spawnCli(context, ["dream"], {
    FAKE_ROLE_HANG: "1",
    FAKE_ROLE_HANG_KEEPALIVE: "1",
    FAKE_ROLE_PID_FILE: pidFile,
    FAKE_ROLE_HANG_READY_FILE: readyFile,
    FAKE_PI_ARGS_APPEND: argsLog,
  });
  const { childPid, lock } = await waitForHangingDream(context, pidFile, readyFile);
  assert.equal(lock.owner_pid, owner.pid);

  owner.kill("SIGKILL");
  await waitForChildExit(owner);
  await killPidAndWait(childPid);

  const stale = readLock(context.home);
  assert.equal(stale.run_id, lock.run_id, "SIGKILL leaves the durable lease row for recovery");

  const next = runCli(context, ["dream"], {
    FAKE_ROLE_OUTPUT: "recovered after stale owner",
    FAKE_PI_ARGS_APPEND: argsLog,
  });
  assert.equal(next.status, 0, next.stderr || next.stdout);
  const result = JSON.parse(next.stdout);
  assert.equal(result.ran, true);
  assert.equal(result.processed, 1);
  assert.equal(result.output, "recovered after stale owner");
  assert.equal(readLock(context.home), null, "lease is released after the recovering run");
  assert.equal(readFileSync(join(context.home, "memory", ".dream_cursor"), "utf8"), "1\n");
  assert.equal(readLines(argsLog).length, 2, "recovery spawned its own child after the stale takeover");
});

test("an orphan Dream child keeps the lease active until the bounded expiry window passes", { timeout: 40_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "orphan guard")]);
  const pidFile = join(context.root, "dream.pid");
  const readyFile = join(context.root, "dream.ready");
  const argsLog = join(context.root, "args.jsonl");

  const owner = spawnCli(context, ["dream"], {
    FAKE_ROLE_HANG: "1",
    FAKE_ROLE_HANG_KEEPALIVE: "1",
    FAKE_ROLE_PID_FILE: pidFile,
    FAKE_ROLE_HANG_READY_FILE: readyFile,
    FAKE_PI_ARGS_APPEND: argsLog,
  });
  const { childPid, lock } = await waitForHangingDream(context, pidFile, readyFile);

  owner.kill("SIGKILL");
  await waitForChildExit(owner);
  await waitFor(() => isAlive(childPid), "orphan Dream child survival");
  assert.equal(liveness.isAlive(childPid, lock.child_starttime, lock.child_boot_id), true);

  const before = snapshotDreamFiles(context.home);
  const blocked = runCli(context, ["dream"]);
  assert.equal(blocked.status, 1, blocked.stderr || blocked.stdout);
  const blockedError = JSON.parse(blocked.stderr);
  assert.equal(blockedError.code, "dream_running");
  assert.match(blockedError.message, /^A Dream run is already active/);
  assert.match(blockedError.message, new RegExp(`Dream child ${childPid} is still alive within the lease window`));
  assert.deepEqual(snapshotDreamFiles(context.home), before);
  assert.equal(readLock(context.home).run_id, lock.run_id);

  updateLockExpiry(context.home, new Date(Date.now() - 1_000).toISOString());
  const takeover = runCli(context, ["dream"], { FAKE_ROLE_OUTPUT: "reclaimed expired orphan" });
  assert.equal(takeover.status, 0, takeover.stderr || takeover.stdout);
  const result = JSON.parse(takeover.stdout);
  assert.equal(result.ran, true);
  assert.equal(result.output, "reclaimed expired orphan");
  assert.equal(readLock(context.home), null, "expired orphan lease is reclaimed and released");
});

test("unreadable leases fail closed with the recovery hint and --recover-lock clears unreadable and stale rows", { timeout: 40_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "foreign owner")]);
  const now = Date.now();
  const base = {
    ownerPid: 999_999,
    ownerStarttime: "foreign-start",
    ownerBootId: liveness.currentBootId() ?? "foreign-boot",
    childPid: null,
    childStarttime: null,
    childBootId: null,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const foreignHost = `${hostname()}-foreign`;
  seedLock(context.home, {
    ...base,
    runId: "foreign-run",
    ownerHost: foreignHost,
  });

  const before = snapshotDreamFiles(context.home);
  const refused = runCli(context, ["dream"]);
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  const error = JSON.parse(refused.stderr);
  assert.equal(error.code, "dream_running");
  assert.match(error.message, /cannot be verified/i);
  assert.match(error.message, /--recover-lock/);
  assert.equal(readLock(context.home).run_id, "foreign-run", "refused writer must not clear the lease");
  assert.deepEqual(snapshotDreamFiles(context.home), before);

  const recovered = runCli(context, ["dream", "--recover-lock"]);
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  const recoveredPayload = JSON.parse(recovered.stdout);
  assert.equal(recoveredPayload.recovered, true);
  assert.equal(recoveredPayload.owner.runId, "foreign-run");
  assert.equal(recoveredPayload.owner.ownerHost, foreignHost);
  assert.equal(readLock(context.home), null);

  const empty = runCli(context, ["dream", "--recover-lock"]);
  assert.equal(empty.status, 0, empty.stderr || empty.stdout);
  assert.deepEqual(JSON.parse(empty.stdout), { recovered: false, owner: null });

  seedLock(context.home, {
    ...base,
    runId: "stale-run",
    ownerHost: hostname(),
    ownerStarttime: "gone-start",
  });
  const stale = runCli(context, ["dream", "--recover-lock"]);
  assert.equal(stale.status, 0, stale.stderr || stale.stdout);
  assert.equal(JSON.parse(stale.stdout).recovered, true);
  assert.equal(readLock(context.home), null);
});

test("malformed persisted lock rows fail closed as unknown and --recover-lock clears them for the next Dream", { timeout: 40_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "malformed lock recovery")]);
  const now = Date.now();
  seedLock(context.home, {
    runId: "",
    ownerHost: hostname(),
    ownerPid: 999_999,
    ownerStarttime: "gone-start",
    ownerBootId: liveness.currentBootId() ?? "foreign-boot",
    childPid: null,
    childStarttime: null,
    childBootId: null,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  });

  const before = snapshotDreamFiles(context.home);
  const refused = runCli(context, ["dream"]);
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  const error = JSON.parse(refused.stderr);
  assert.equal(error.code, "dream_running");
  assert.match(error.message, /cannot be verified/i);
  assert.match(error.message, /--recover-lock/);
  assert.equal(readLock(context.home).run_id, "", "malformed row must not be auto-stolen");
  assert.deepEqual(snapshotDreamFiles(context.home), before);

  const recovered = runCli(context, ["dream", "--recover-lock"]);
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  assert.deepEqual(JSON.parse(recovered.stdout), { recovered: true, owner: null });
  assert.equal(readLock(context.home), null, "explicit recovery clears the malformed row by id");

  const next = runCli(context, ["dream"], { FAKE_ROLE_OUTPUT: "after malformed lock" });
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.equal(JSON.parse(next.stdout).ran, true);
  assert.equal(readLock(context.home), null);
});

test("engine Dream trigger returns HTTP 409 dream_running while a CLI Dream owns the lease and records no operation or notification", { timeout: 60_000 }, async (t) => {
  const context = createContext(t);
  writeHistory(context.home, [ENTRY("user", "engine contention")]);
  const pidFile = join(context.root, "dream.pid");
  const readyFile = join(context.root, "dream.ready");
  const argsLog = join(context.root, "args.jsonl");

  const owner = spawnCli(context, ["dream"], {
    FAKE_ROLE_HANG: "1",
    FAKE_ROLE_HANG_KEEPALIVE: "1",
    FAKE_ROLE_PID_FILE: pidFile,
    FAKE_ROLE_HANG_READY_FILE: readyFile,
    FAKE_PI_ARGS_APPEND: argsLog,
  });
  const { lock } = await waitForHangingDream(context, pidFile, readyFile);
  assert.equal(lock.owner_pid, owner.pid);

  const port = 21_000 + Math.floor(Math.random() * 3_000);
  const token = "d".repeat(64);
  const { baseUrl } = await startEngine(context, { port, token, env: { FAKE_PI_ARGS_APPEND: argsLog } });
  const headers = { authorization: `Bearer ${token}` };

  const response = await fetch(`${baseUrl}/v1/memory/dream`, { method: "POST", headers });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("retry-after"), null, "active contention is not a transient busy response");
  const error = await response.json();
  assert.equal(error.code, "dream_running");
  assert.equal(typeof error.request_id, "string");
  assert.match(error.message, /^A Dream run is already active/);

  const operations = await (await fetch(`${baseUrl}/v1/operations`, { headers })).json();
  assert.deepEqual(operations, { operations: [] });
  const notifications = await (await fetch(`${baseUrl}/v1/notifications`, { headers })).json();
  assert.deepEqual(notifications.notifications, []);
  assert.equal(readLines(argsLog).length, 1, "engine 409 must not spawn a second Dream child");
  assert.equal(readLock(context.home).run_id, lock.run_id);

  const status = await (await fetch(`${baseUrl}/v1/memory/status`, { headers })).json();
  assert.equal(status.dreamCursor, 0);
  assert.equal(status.pendingCount, 1);
});

test("Dream timer installation keeps the shared launcher and two-hour cadence unchanged", { timeout: 40_000 }, (t) => {
  const templateService = readFileSync(resolve("service/pi-kit-dream.service"), "utf8");
  const templateTimer = readFileSync(resolve("service/pi-kit-dream.timer"), "utf8");
  assert.match(templateService, /^Type=oneshot$/m);
  assert.match(templateService, /^ExecStart=\{\{PI_KIT_LAUNCHER\}\} dream$/m);
  assert.doesNotMatch(templateService, /--recover-lock|--tunnel/);
  assert.match(templateService, /^TimeoutStartSec=1800$/m);
  assert.match(templateTimer, /^OnCalendar=\*-\*-\* 00\/2:00:00$/m);
  assert.match(templateTimer, /^Persistent=true$/m);
  assert.match(templateTimer, /^RandomizedDelaySec=300$/m);
  assert.match(templateTimer, /^WantedBy=timers\.target$/m);

  const context = createContext(t);
  const installed = runCli(context, ["service", "install"]);
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  const unitDirectory = join(context.root, ".config", "systemd", "user");
  const launcher = join(context.root, ".local", "bin", "pi-kit");
  const engineUnit = readFileSync(join(unitDirectory, "pi-kit-engine.service"), "utf8");
  const dreamUnit = readFileSync(join(unitDirectory, "pi-kit-dream.service"), "utf8");
  const timerUnit = readFileSync(join(unitDirectory, "pi-kit-dream.timer"), "utf8");
  assert.ok(engineUnit.includes(`ExecStart=${launcher} serve`), engineUnit);
  assert.match(engineUnit, /^StartLimitIntervalSec=60$/m);
  assert.match(engineUnit, /^StartLimitBurst=5$/m);
  assert.ok(dreamUnit.includes(`ExecStart=${launcher} dream`), dreamUnit);
  assert.equal(timerUnit, templateTimer);
  assert.ok((statSync(launcher).mode & 0o111) !== 0);
});
