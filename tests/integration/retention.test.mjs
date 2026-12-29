import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

const OLD = new Date("2026-01-01T00:00:00.000Z");

function writeOld(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content);
  utimesSync(path, OLD, OLD);
}

function setTreeOld(path, date = OLD) {
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) setTreeOld(join(path, entry), date);
  }
  utimesSync(path, date, date);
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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("engine startup janitor purges only old delegated sessions and agent runs", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-retention-engine-"));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify({
    delegated_session_retention_days: 1,
    agent_run_retention_days: 1,
  }));
  const oldSession = join(paths.sessionsDirectory, "old-chat.jsonl");
  writeOld(oldSession, "old chat session\n");
  const oldDelegated = join(paths.sessionsDirectory, "delegated", "developer", `${"a".repeat(64)}.jsonl`);
  writeOld(oldDelegated, "old delegated session\n");
  const recentDelegated = join(paths.sessionsDirectory, "delegated", "reviewer", `${"b".repeat(64)}.jsonl`);
  mkdirSync(dirname(recentDelegated), { recursive: true, mode: 0o700 });
  writeFileSync(recentDelegated, "recent delegated session\n");
  writeOld(join(paths.agentRunsDirectory, "11111111-1111-4111-8111-111111111111", "prompt.md"), "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "11111111-1111-4111-8111-111111111111"));
  const recentRun = join(paths.agentRunsDirectory, "22222222-2222-4222-8222-222222222222", "prompt.md");
  mkdirSync(dirname(recentRun), { recursive: true, mode: 0o700 });
  writeFileSync(recentRun, "recent run\n");
  writeOld(join(paths.artifactsDirectory, "chat-old", "report.md"), "old artifact\n");
  writeOld(join(paths.home, "uploads", "chat-old", "file.txt"), "old upload\n");
  writeOld(join(paths.tasksDirectory, "chat-old", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "task.json"), "{}\n");
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  const history = `${JSON.stringify({ timestamp: OLD.toISOString(), chat_id: "chat-old", role: "user", text: "old entry" })}\n`;
  mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
  writeFileSync(historyPath, history);
  const port = 24_000 + Math.floor(Math.random() * 2_000);
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: "f".repeat(64),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "engine health");
  await waitFor(() => !existsSync(oldDelegated) && !existsSync(join(paths.agentRunsDirectory, "11111111-1111-4111-8111-111111111111")), "retention purge");

  assert.equal(existsSync(oldSession), true, "chat sessions stay untouched");
  assert.equal(existsSync(recentDelegated), true, "recent delegated session stays");
  assert.equal(existsSync(recentRun), true, "recent run stays");
  assert.equal(readFileSync(join(paths.artifactsDirectory, "chat-old", "report.md"), "utf8"), "old artifact\n");
  assert.equal(readFileSync(join(paths.home, "uploads", "chat-old", "file.txt"), "utf8"), "old upload\n");
  assert.equal(existsSync(join(paths.tasksDirectory, "chat-old", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "task.json")), true);
  assert.equal(readFileSync(historyPath, "utf8"), history);
  assert.equal(existsSync(paths.archiveDirectory), false);
});

test("engine startup janitor refuses symlinked retention roots", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-retention-symlink-"));
  const home = join(root, "home");
  const outside = join(root, "outside");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify({
    delegated_session_retention_days: 1,
    agent_run_retention_days: 1,
  }));
  const externalDelegated = join(outside, "delegated", "developer", `${"a".repeat(64)}.jsonl`);
  writeOld(externalDelegated, "external delegated session\n");
  const externalRun = join(outside, "agent-runs", "11111111-1111-4111-8111-111111111111");
  const externalRunFile = join(externalRun, "prompt.md");
  writeOld(externalRunFile, "external run\n");
  setTreeOld(externalRun);
  mkdirSync(paths.sessionsDirectory, { recursive: true, mode: 0o700 });
  symlinkSync(join(outside, "delegated"), join(paths.sessionsDirectory, "delegated"), "dir");
  symlinkSync(join(outside, "agent-runs"), paths.agentRunsDirectory, "dir");
  const port = 26_000 + Math.floor(Math.random() * 2_000);
  let stderr = "";
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: "f".repeat(64),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "engine health");
  await waitFor(() => stderr.includes("retention_root_rejected"), "retention symlink warning");

  assert.equal(readFileSync(externalDelegated, "utf8"), "external delegated session\n");
  assert.equal(readFileSync(externalRunFile, "utf8"), "external run\n");
  assert.equal(existsSync(paths.archiveDirectory), false);
});

test("pi-kit prune is no longer a CLI command", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-removed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), "prune", "--dry-run"], {
      env: { ...process.env, PI_KIT_HOME: home, HOME: root },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.code, "invalid_command");
  assert.match(payload.usage, /^pi-kit </);
  assert.doesNotMatch(payload.usage, /prune/);
  assert.equal(existsSync(home), false);
});
