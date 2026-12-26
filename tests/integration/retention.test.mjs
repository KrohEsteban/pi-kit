import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { gunzipSync } from "node:zlib";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";
import { SystemProcessLiveness } from "../../dist/infrastructure/process-liveness.js";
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

function runCli(home, args) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: { ...process.env, PI_KIT_HOME: home, HOME: dirname(home) },
    encoding: "utf8",
  });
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

test("CLI prune validates flags with typed usage errors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  for (const args of [
    ["prune", "--bogus"],
    ["prune", "extra"],
    ["prune", "--older-than", "30"],
    ["prune", "--older-than", "0d"],
    ["prune", "--sessions", "--sessions"],
  ]) {
    const result = runCli(home, args);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.equal(result.stderr, "");
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.code, "invalid_prune_usage");
    assert.match(payload.usage, /pi-kit prune/);
  }
  assert.equal(existsSync(home), false, "usage errors must not initialize runtime state");
});

test("CLI prune --dry-run lists candidates without changing files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-dry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const session = join(paths.sessionsDirectory, "old-chat.jsonl");
  writeOld(session, "old session\n");
  const runFile = join(paths.agentRunsDirectory, "run-old", "prompt.md");
  writeOld(runFile, "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"));
  const artifactFile = join(paths.artifactsDirectory, "chat-old", "report.md");
  writeOld(artifactFile, "old artifact\n");

  const result = runCli(home, ["prune", "--older-than", "30d", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.dryRun, true);
  assert.deepEqual(payload.sessions.items, ["sessions/old-chat.jsonl"]);
  assert.deepEqual(payload.agentRuns.items, ["agent-runs/run-old"]);
  assert.deepEqual(payload.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(payload.memoryHistory.records, 0);
  assert.ok(existsSync(session));
  assert.ok(existsSync(runFile));
  assert.ok(existsSync(artifactFile));
  assert.equal(existsSync(paths.archiveDirectory), false);

  const artifactsOnly = runCli(home, ["prune", "--artifacts", "--older-than", "30d", "--dry-run"]);
  assert.equal(artifactsOnly.status, 0, artifactsOnly.stderr);
  const artifactsPayload = JSON.parse(artifactsOnly.stdout);
  assert.deepEqual(artifactsPayload.sessions.items, []);
  assert.deepEqual(artifactsPayload.agentRuns.items, []);
  assert.deepEqual(artifactsPayload.artifacts.items, ["artifacts/chat-old/report.md"]);
});

test("CLI prune archives selected old artifacts and emits one retention notification", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  writeOld(join(paths.sessionsDirectory, "old-chat.jsonl"), "old session\n");
  writeOld(join(paths.agentRunsDirectory, "run-old", "prompt.md"), "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"));
  writeOld(join(paths.artifactsDirectory, "chat-old", "report.md"), "old artifact\n");

  const result = runCli(home, ["prune", "--older-than", "30d"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.dryRun, false);
  assert.equal(payload.sessions.files, 1);
  assert.equal(payload.agentRuns.runs, 1);
  assert.equal(payload.artifacts.files, 1);
  assert.equal(existsSync(join(paths.sessionsDirectory, "old-chat.jsonl")), false);
  assert.equal(existsSync(join(paths.agentRunsDirectory, "run-old")), false);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-old", "report.md")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-old", "report.md.gz"))).toString("utf8"),
    "old artifact\n",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "sessions", "old-chat.jsonl.gz"))).toString("utf8"),
    "old session\n",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "agent-runs", "run-old", "prompt.md.gz"))).toString("utf8"),
    "old run\n",
  );

  const repository = new NotificationRepository(paths.databaseFile);
  try {
    const notifications = repository.list({ limit: 10 });
    const retention = notifications.filter((record) => record.source === "retention");
    assert.equal(retention.length, 1);
    assert.equal(retention[0].level, "info");
    assert.equal(retention[0].title, "Retention archived artifacts");
  } finally {
    repository.close();
  }
});

test("CLI prune --sessions archives artifacts with deleted chats and keeps chats with recent artifacts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-session-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const repository = new ChatRepository(paths.databaseFile);
  for (const id of ["chat-old", "chat-recent-artifact"]) {
    repository.create({
      id,
      title: id,
      createdAt: OLD.toISOString(),
      updatedAt: OLD.toISOString(),
      busy: false,
    });
  }
  repository.close();
  const oldSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeOld(oldSession, "old session\n");
  writeOld(join(paths.home, "uploads", "chat-old", "file.txt"), "old upload");
  setTreeOld(join(paths.home, "uploads", "chat-old"));
  const oldArtifact = join(paths.artifactsDirectory, "chat-old", "report.md");
  writeOld(oldArtifact, "old artifact\n");
  setTreeOld(join(paths.artifactsDirectory, "chat-old"));
  const recentSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-recent-artifact.jsonl");
  writeOld(recentSession, "recent chat old session\n");
  const recentArtifact = join(paths.artifactsDirectory, "chat-recent-artifact", "recent.md");
  mkdirSync(dirname(recentArtifact), { recursive: true, mode: 0o700 });
  writeFileSync(recentArtifact, "recent artifact\n");

  const result = runCli(home, ["prune", "--sessions", "--older-than", "30d"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.sessions.chats, 1);
  assert.equal(payload.sessions.files, 1);
  assert.equal(payload.artifacts.files, 1);
  assert.equal(payload.artifacts.directories, 1);
  assert.deepEqual(payload.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(payload.totals.items, 3);

  const check = new ChatRepository(paths.databaseFile);
  try {
    assert.equal(check.find("chat-old"), null);
    assert.notEqual(check.find("chat-recent-artifact"), null);
  } finally {
    check.close();
  }
  assert.equal(existsSync(oldSession), false);
  assert.equal(existsSync(join(paths.home, "uploads", "chat-old")), false);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-old")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-old", "report.md.gz"))).toString("utf8"),
    "old artifact\n",
  );
  assert.ok(existsSync(recentSession));
  assert.ok(existsSync(recentArtifact));

  const notifications = new NotificationRepository(paths.databaseFile);
  try {
    const retention = notifications.list({ limit: 10 }).filter((record) => record.source === "retention");
    assert.equal(retention.length, 1);
    assert.match(retention[0].body, /Artifacts: 1 files in 1 directories, 13 bytes \(0 busy skipped\)/);
  } finally {
    notifications.close();
  }
});

test("engine startup runs the configured retention janitor once and notifies", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-retention-engine-"));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify({
    session_retention_days: 1,
    agent_run_retention_days: 1,
    memory_history_retention_days: 1,
    artifact_retention_days: 1,
  }));
  const chatRepository = new ChatRepository(paths.databaseFile);
  chatRepository.create({
    id: "old-chat",
    title: "Old chat",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  chatRepository.close();
  writeOld(join(paths.sessionsDirectory, "old-chat.jsonl"), "old session\n");
  writeOld(join(paths.agentRunsDirectory, "run-old", "prompt.md"), "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"));
  writeOld(join(paths.home, "uploads", "orphan-upload", "data.bin"), "old upload");
  setTreeOld(join(paths.home, "uploads", "orphan-upload"));
  writeOld(join(paths.artifactsDirectory, "old-chat", "report.md"), "old artifact\n");
  const port = 24_000 + Math.floor(Math.random() * 2_000);
  const token = "f".repeat(64);
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "engine health");
  await waitFor(
    () => stdout.includes('"event":"chat_process_stop"')
      && stdout.includes('"chat_id":"old-chat"')
      && stdout.includes('"reason":"deleted"'),
    "retention janitor backend.removeChat log",
  );

  const chats = new ChatRepository(paths.databaseFile);
  try {
    assert.equal(chats.find("old-chat"), null, "retention deleted the inactive chat row");
  } finally {
    chats.close();
  }
  assert.equal(existsSync(join(paths.sessionsDirectory, "old-chat.jsonl")), false);
  assert.equal(existsSync(join(paths.agentRunsDirectory, "run-old")), false);
  assert.equal(existsSync(join(paths.home, "uploads", "orphan-upload")), false);
  assert.equal(existsSync(join(paths.artifactsDirectory, "old-chat", "report.md")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "old-chat", "report.md.gz"))).toString("utf8"),
    "old artifact\n",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "sessions", "old-chat.jsonl.gz"))).toString("utf8"),
    "old session\n",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "uploads", "orphan-upload", "data.bin.gz"))).toString("utf8"),
    "old upload",
  );
  const repository = new NotificationRepository(paths.databaseFile);
  try {
    const retention = repository.list({ limit: 10 }).filter((record) => record.source === "retention");
    assert.equal(retention.length, 1);
    assert.equal(retention[0].title, "Retention archived artifacts");
    assert.match(retention[0].body, /Agent runs: 1 runs/);
  } finally {
    repository.close();
  }
});

test("CLI mutating prune refuses while an engine is running and dry-run stays read-only", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-engine-active-"));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = 26_000 + Math.floor(Math.random() * 2_000);
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: "a".repeat(64),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "engine health");

  const session = join(paths.sessionsDirectory, "old-chat.jsonl");
  writeOld(session, "old session\n");
  const runFile = join(paths.agentRunsDirectory, "run-old", "prompt.md");
  writeOld(runFile, "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"));

  const refused = runCli(home, ["prune", "--older-than", "30d"]);
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  const error = JSON.parse(refused.stderr);
  assert.equal(error.code, "prune_requires_engine_stopped");
  assert.match(error.message, /engine janitor/);
  assert.ok(existsSync(session));
  assert.ok(existsSync(runFile));

  const dryRun = runCli(home, ["prune", "--older-than", "30d", "--dry-run"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const plan = JSON.parse(dryRun.stdout);
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.sessions.items, ["sessions/old-chat.jsonl"]);
  assert.deepEqual(plan.agentRuns.items, ["agent-runs/run-old"]);
  assert.ok(existsSync(session));
  assert.ok(existsSync(runFile));

  await stopEngine(child);
  const stopped = runCli(home, ["prune", "--older-than", "30d"]);
  assert.equal(stopped.status, 0, stopped.stderr);
  const payload = JSON.parse(stopped.stdout);
  assert.equal(payload.sessions.files, 1);
  assert.equal(payload.agentRuns.runs, 1);
  assert.equal(existsSync(session), false);
  assert.equal(existsSync(runFile), false);
});

test("CLI mutating prune skips live-state pruning while a Dream lease is active", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-prune-dream-active-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const oldRun = join(paths.agentRunsDirectory, "run-old", "prompt.md");
  writeOld(oldRun, "old run\n");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"));
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  const history = `${JSON.stringify({
    timestamp: OLD.toISOString(),
    chat_id: "chat-1",
    role: "user",
    text: "old entry",
  })}\n`;
  mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
  writeFileSync(historyPath, history);

  const liveness = new SystemProcessLiveness();
  const now = Date.now();
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "dream-active",
      hostname(),
      process.pid,
      liveness.selfStarttime(),
      liveness.currentBootId(),
      null,
      null,
      null,
      new Date(now).toISOString(),
      new Date(now + 60_000).toISOString(),
    );
  } finally {
    database.close();
  }

  const result = runCli(home, ["prune", "--older-than", "30d"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.agentRuns.runs, 0);
  assert.deepEqual(payload.agentRuns.items, []);
  assert.equal(payload.agentRuns.skippedActiveDream, true);
  assert.equal(payload.memoryHistory.records, 0);
  assert.deepEqual(payload.memoryHistory.items, []);
  assert.equal(payload.memoryHistory.skippedActiveDream, true);
  assert.ok(existsSync(oldRun));
  assert.equal(readFileSync(historyPath, "utf8"), history);
  assert.equal(existsSync(paths.archiveDirectory), false);
});
