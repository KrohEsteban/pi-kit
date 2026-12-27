import assert from "node:assert/strict";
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
import { dirname, join } from "node:path";
import test from "node:test";
import { DreamService } from "../../../dist/application/dream-service.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import { RETENTION_LOCK_FILE, RetentionService } from "../../../dist/application/retention-service.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { SystemProcessLiveness } from "../../../dist/infrastructure/process-liveness.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const OLD = new Date("2026-01-01T00:00:00.000Z");
const RECENT = new Date("2026-12-20T00:00:00.000Z");
const RETENTION_DAYS = 30;

function fixture(t, config = {
  session_retention_days: RETENTION_DAYS,
  agent_run_retention_days: RETENTION_DAYS,
  memory_history_retention_days: RETENTION_DAYS,
}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-retention-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state") });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.configFile, JSON.stringify(config));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, paths };
}

function setOld(path, date) {
  utimesSync(path, date, date);
}

function setTreeOld(path, date) {
  const stats = statSync(path);
  if (stats.isDirectory()) {
    for (const entry of readdirSync(path)) setTreeOld(join(path, entry), date);
  }
  utimesSync(path, date, date);
}

function writeArtifact(path, content, mtime = OLD) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content);
  setOld(path, mtime);
}

function fakePublisher() {
  const published = [];
  return {
    published,
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `id-${published.length}`,
        createdAt: NOW.toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
}

function seedArtifacts(paths, chatRows) {
  const repository = new ChatRepository(paths.databaseFile);
  for (const chat of chatRows) {
    repository.create({
      id: chat.id,
      title: chat.title ?? chat.id,
      createdAt: chat.updatedAt,
      updatedAt: chat.updatedAt,
      busy: false,
    });
  }
  const oldSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeArtifact(oldSession, "old session\n");
  const activeSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-active.jsonl");
  writeArtifact(activeSession, "active session\n");
  const busySession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-busy.jsonl");
  writeArtifact(busySession, "busy session\n");
  const orphanSession = join(paths.sessionsDirectory, "orphan-chat.jsonl");
  writeArtifact(orphanSession, "orphan session\n");
  const recentOrphanSession = join(paths.sessionsDirectory, "recent-orphan.jsonl");
  writeArtifact(recentOrphanSession, "recent orphan\n", RECENT);

  const oldUpload = join(paths.home, "uploads", "chat-old", "file.txt");
  writeArtifact(oldUpload, "upload body");
  const orphanUpload = join(paths.home, "uploads", "orphan-upload", "nested", "data.bin");
  writeArtifact(orphanUpload, "orphan bytes");
  setTreeOld(join(paths.home, "uploads", "chat-old"), OLD);
  setTreeOld(join(paths.home, "uploads", "orphan-upload"), OLD);
  const recentOrphanUpload = join(paths.home, "uploads", "recent-upload", "keep.txt");
  writeArtifact(recentOrphanUpload, "keep", RECENT);
  setTreeOld(join(paths.home, "uploads", "recent-upload"), RECENT);

  const oldRun = join(paths.agentRunsDirectory, "run-old", "nested");
  writeArtifact(join(oldRun, "prompt.md"), "prompt old");
  writeArtifact(join(oldRun, "output.md"), "output old");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"), OLD);
  const newRun = join(paths.agentRunsDirectory, "run-new");
  writeArtifact(join(newRun, "prompt.md"), "prompt new", RECENT);
  setTreeOld(newRun, RECENT);

  writeFileSync(
    join(paths.memoryDirectory, "history.jsonl"),
    [
      JSON.stringify({ timestamp: OLD.toISOString(), chat_id: "chat-old", role: "user", text: "old" }),
      JSON.stringify({ timestamp: RECENT.toISOString(), chat_id: "chat-active", role: "assistant", text: "recent" }),
      "not json line",
      "",
    ].join("\n"),
  );
  const store = new MemoryStore();
  store.writeDreamCursor(paths, 1);
  repository.close();
  return { oldSession, activeSession, busySession, orphanSession, recentOrphanSession, oldRun, newRun };
}


class DeferredChildRunner {
  calls = [];
  #resolve = null;
  #reject = null;

  run(request) {
    this.calls.push(request);
    return new Promise((resolvePromise, rejectPromise) => {
      this.#resolve = resolvePromise;
      this.#reject = rejectPromise;
    });
  }

  async complete(output = "dream summary") {
    const request = this.calls.at(-1);
    if (request === undefined) throw new Error("no Dream child request");
    if (request.postRun !== undefined) {
      await request.postRun({ output, meta: request.meta, request });
    }
    request.meta.status = "completed";
    request.meta.exitCode = 0;
    request.meta.error = null;
    request.meta.supervision = request.meta.supervision ?? [];
    request.meta.finishedAt = NOW.toISOString();
    this.#resolve({
      status: "completed",
      output,
      stderr: "",
      exitCode: 0,
      error: null,
      failureReason: null,
      startedAt: request.meta.startedAt,
      finishedAt: request.meta.finishedAt,
      supervision: [],
    });
  }
}

function createDream(paths, runner, t) {
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000, now: () => NOW });
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: () => NOW,
  });
  t.after(() => dream.close());
  return dream;
}

test("retention disabled by default reports stats and changes nothing", (t) => {
  const { paths } = fixture(t, {});
  const session = join(paths.sessionsDirectory, "chat-1.jsonl");
  writeArtifact(session, "session bytes");
  const runFile = join(paths.agentRunsDirectory, "run-1", "prompt.md");
  writeArtifact(runFile, "run bytes");
  const upload = join(paths.home, "uploads", "chat-1", "pic.png");
  writeArtifact(upload, "upload bytes");
  const artifact = join(paths.artifactsDirectory, "chat-1", "report.md");
  writeArtifact(artifact, "artifact bytes");
  writeFileSync(
    join(paths.memoryDirectory, "history.jsonl"),
    `${JSON.stringify({ timestamp: OLD.toISOString(), chat_id: "chat-1", role: "user", text: "hi" })}\n`,
  );

  const service = new RetentionService(paths, { now: () => NOW });
  const stats = service.stats();
  assert.deepEqual(stats.sessions, { files: 1, bytes: Buffer.byteLength("session bytes") });
  assert.deepEqual(stats.agentRuns, { directories: 1, files: 1, bytes: Buffer.byteLength("run bytes") });
  assert.deepEqual(stats.artifacts, { directories: 1, files: 1, bytes: Buffer.byteLength("artifact bytes") });
  assert.deepEqual(stats.uploads, { directories: 1, files: 1, bytes: Buffer.byteLength("upload bytes") });
  assert.equal(stats.memoryHistory.records, 1);
  assert.ok(stats.memoryHistory.bytes > 0);

  const publisher = fakePublisher();
  const serviceWithPublisher = new RetentionService(paths, { now: () => NOW, notifications: publisher });
  const result = serviceWithPublisher.run();
  assert.equal(result.dryRun, false);
  assert.equal(result.totals.items, 0);
  assert.equal(result.totals.bytes, 0);
  assert.equal(result.notification, null);
  assert.equal(publisher.published.length, 0);
  assert.ok(existsSync(session));
  assert.ok(existsSync(runFile));
  assert.ok(existsSync(upload));
  assert.ok(existsSync(artifact));
  assert.equal(existsSync(join(paths.home, "archive")), false);
  assert.equal(service.stats().sessions.files, 1);
});

test("retention archives and prunes old chat artifacts while skipping busy chats and removing emptied dirs", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: 0,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: RETENTION_DAYS,
  });
  const oldArtifact = join(paths.artifactsDirectory, "chat-old", "old.md");
  writeArtifact(oldArtifact, "old artifact", OLD);
  const recentArtifact = join(paths.artifactsDirectory, "chat-old", "recent.png");
  writeArtifact(recentArtifact, "recent artifact", RECENT);
  const busyArtifact = join(paths.artifactsDirectory, "chat-busy", "old.txt");
  writeArtifact(busyArtifact, "busy artifact", OLD);
  const allOldArtifact = join(paths.artifactsDirectory, "chat-all-old", "old.txt");
  writeArtifact(allOldArtifact, "all old artifact", OLD);
  const expectedBytes = Buffer.byteLength("old artifact") + Buffer.byteLength("all old artifact");

  const service = new RetentionService(paths, {
    now: () => NOW,
    isBusy: (chatId) => chatId === "chat-busy",
  });
  const stats = service.stats();
  assert.equal(stats.artifacts.directories, 3);
  assert.equal(stats.artifacts.files, 4);
  assert.equal(
    stats.artifacts.bytes,
    expectedBytes
      + Buffer.byteLength("recent artifact")
      + Buffer.byteLength("busy artifact"),
  );

  const dryRun = service.run({ artifacts: true, dryRun: true });
  assert.equal(dryRun.artifacts.files, 2);
  assert.equal(dryRun.artifacts.bytes, expectedBytes);
  assert.equal(dryRun.artifacts.directories, 2);
  assert.equal(dryRun.artifacts.skippedBusy, 1);
  assert.deepEqual(dryRun.artifacts.items.sort(), [
    "artifacts/chat-all-old/old.txt",
    "artifacts/chat-old/old.md",
  ]);
  assert.equal(dryRun.totals.items, 2);
  assert.equal(dryRun.totals.bytes, expectedBytes);
  assert.ok(existsSync(oldArtifact));
  assert.ok(existsSync(allOldArtifact));
  assert.equal(existsSync(paths.archiveDirectory), false);

  const publisher = fakePublisher();
  const serviceWithPublisher = new RetentionService(paths, {
    now: () => NOW,
    isBusy: (chatId) => chatId === "chat-busy",
    notifications: publisher,
  });
  const result = serviceWithPublisher.run({ artifacts: true });
  assert.equal(result.artifacts.files, 2);
  assert.equal(result.artifacts.bytes, expectedBytes);
  assert.equal(result.artifacts.directories, 2);
  assert.equal(result.artifacts.skippedBusy, 1);
  assert.deepEqual(result.artifacts.items.sort(), [
    "artifacts/chat-all-old/old.txt",
    "artifacts/chat-old/old.md",
  ]);
  assert.equal(result.totals.items, 2);
  assert.equal(result.totals.bytes, expectedBytes);
  assert.equal(existsSync(oldArtifact), false);
  assert.equal(existsSync(recentArtifact), true);
  assert.equal(existsSync(busyArtifact), true);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-all-old")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-old", "old.md.gz"))).toString("utf8"),
    "old artifact",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-all-old", "old.txt.gz"))).toString("utf8"),
    "all old artifact",
  );
  assert.equal(publisher.published.length, 1);
  assert.match(publisher.published[0].body, /Artifacts: 2 files in 2 directories, \d+ bytes \(1 busy skipped\)/);
  assert.match(publisher.published[0].body, /artifacts 30d/);
  const after = service.stats();
  assert.equal(after.artifacts.directories, 2);
  assert.equal(after.artifacts.files, 2);
});

test("session retention archives and removes inactive chat artifacts even when artifact retention is disabled", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: 0,
  });
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-old",
    title: "Old",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  t.after(() => repository.close());
  const oldSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeArtifact(oldSession, "old session\n");
  const oldUpload = join(paths.home, "uploads", "chat-old", "file.txt");
  writeArtifact(oldUpload, "upload body");
  setTreeOld(join(paths.home, "uploads", "chat-old"), OLD);
  const oldArtifact = join(paths.artifactsDirectory, "chat-old", "report.md");
  writeArtifact(oldArtifact, "old artifact");
  setTreeOld(join(paths.artifactsDirectory, "chat-old"), OLD);
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    chats: repository,
    notifications: publisher,
    now: () => NOW,
  });

  const result = service.run({ sessions: true });
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.files, 1);
  assert.equal(result.uploads.directories, 1);
  assert.equal(result.uploads.files, 1);
  assert.deepEqual(result.uploads.items, ["uploads/chat-old"]);
  assert.equal(result.artifacts.enabled, false);
  assert.equal(result.artifacts.days, 0);
  assert.equal(result.artifacts.directories, 1);
  assert.equal(result.artifacts.files, 1);
  assert.equal(result.artifacts.bytes, Buffer.byteLength("old artifact"));
  assert.deepEqual(result.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(result.totals.items, 3);
  assert.equal(
    result.totals.bytes,
    Buffer.byteLength("old session\n")
      + Buffer.byteLength("upload body")
      + Buffer.byteLength("old artifact"),
  );
  assert.equal(repository.find("chat-old"), null);
  assert.equal(existsSync(oldSession), false);
  assert.equal(existsSync(join(paths.home, "uploads", "chat-old")), false);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-old")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-old", "report.md.gz"))).toString("utf8"),
    "old artifact",
  );
  assert.equal(publisher.published.length, 1);
  assert.match(publisher.published[0].body, /Artifacts: 1 files in 1 directories, 12 bytes \(0 busy skipped\)/);
});

test("session retention treats artifact-only chats as a unit and keeps chats with recent artifacts", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: 0,
  });
  const repository = new ChatRepository(paths.databaseFile);
  for (const id of ["chat-artifact-only", "chat-recent-artifact"]) {
    repository.create({
      id,
      title: id,
      createdAt: OLD.toISOString(),
      updatedAt: OLD.toISOString(),
      busy: false,
    });
  }
  t.after(() => repository.close());
  const onlyArtifact = join(paths.artifactsDirectory, "chat-artifact-only", "report.md");
  writeArtifact(onlyArtifact, "only artifact");
  setTreeOld(join(paths.artifactsDirectory, "chat-artifact-only"), OLD);
  const recentSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-recent-artifact.jsonl");
  writeArtifact(recentSession, "old session\n");
  const recentArtifact = join(paths.artifactsDirectory, "chat-recent-artifact", "recent.md");
  writeArtifact(recentArtifact, "recent artifact", RECENT);
  setTreeOld(join(paths.artifactsDirectory, "chat-recent-artifact"), RECENT);
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    chats: repository,
    notifications: publisher,
    now: () => NOW,
  });

  const result = service.run({ sessions: true });
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.files, 0);
  assert.deepEqual(result.sessions.items, []);
  assert.equal(result.sessions.skippedActive, 1);
  assert.equal(result.artifacts.files, 1);
  assert.equal(result.artifacts.directories, 1);
  assert.deepEqual(result.artifacts.items, ["artifacts/chat-artifact-only"]);
  assert.equal(result.totals.items, 1);
  assert.equal(repository.find("chat-artifact-only"), null);
  assert.notEqual(repository.find("chat-recent-artifact"), null);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-artifact-only")), false);
  assert.ok(existsSync(recentArtifact));
  assert.ok(existsSync(recentSession));
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-artifact-only", "report.md.gz"))).toString("utf8"),
    "only artifact",
  );
  assert.equal(existsSync(join(paths.archiveDirectory, "artifacts", "chat-recent-artifact")), false);
  assert.equal(publisher.published.length, 1);
  assert.match(publisher.published[0].body, /Sessions: 0 files, 1 inactive chats/);
  assert.match(publisher.published[0].body, /Artifacts: 1 files in 1 directories, 13 bytes \(0 busy skipped\)/);
});

test("retention archives old artifacts, removes inactive chats as a unit, and skips active or busy chats", (t) => {
  const { paths } = fixture(t);
  const files = seedArtifacts(paths, [
    { id: "chat-old", title: "Old", updatedAt: OLD.toISOString() },
    { id: "chat-active", title: "Active", updatedAt: OLD.toISOString() },
    { id: "chat-busy", title: "Busy", updatedAt: OLD.toISOString() },
  ]);
  // chat-active has an old row timestamp but a newer session file, so it must stay.
  setOld(files.activeSession, RECENT);
  const repository = new ChatRepository(paths.databaseFile);
  repository.insertNoticeIfAbsent({
    id: "notice-old",
    chatId: "chat-old",
    createdAt: OLD.toISOString(),
    level: "info",
    title: "Old notice",
    body: "body",
    operationId: "op-old",
  });
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    chats: repository,
    notifications: publisher,
    now: () => NOW,
    isBusy: (chatId) => chatId === "chat-busy",
  });
  t.after(() => repository.close());

  const result = service.run();
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.orphanFiles, 1);
  assert.equal(result.sessions.files, 2);
  assert.equal(result.sessions.skippedActive, 1);
  assert.equal(result.sessions.skippedBusy, 1);
  assert.deepEqual(result.sessions.items.sort(), [
    "sessions/2026-01-01T00-00-00-000Z_chat-old.jsonl",
    "sessions/orphan-chat.jsonl",
  ]);
  assert.equal(result.uploads.directories, 2);
  assert.equal(result.uploads.files, 2);
  assert.deepEqual(result.uploads.items.sort(), ["uploads/chat-old", "uploads/orphan-upload"]);
  assert.equal(result.agentRuns.runs, 1);
  assert.deepEqual(result.agentRuns.items, ["agent-runs/run-old"]);
  assert.equal(result.memoryHistory.records, 1);
  assert.equal(result.memoryHistory.keptRecords, 2);
  assert.ok(result.totals.items > 0);
  assert.ok(result.totals.bytes > 0);

  assert.equal(repository.find("chat-old"), null);
  assert.deepEqual(repository.listNotices("chat-old", 10), []);
  assert.ok(repository.find("chat-active") !== null);
  assert.ok(repository.find("chat-busy") !== null);

  assert.equal(existsSync(files.oldSession), false);
  assert.equal(existsSync(files.orphanSession), false);
  assert.ok(existsSync(files.activeSession));
  assert.ok(existsSync(files.busySession));
  assert.ok(existsSync(files.recentOrphanSession));
  assert.equal(existsSync(join(paths.home, "uploads", "chat-old")), false);
  assert.equal(existsSync(join(paths.home, "uploads", "orphan-upload")), false);
  assert.ok(existsSync(join(paths.home, "uploads", "recent-upload", "keep.txt")));
  assert.equal(existsSync(files.oldRun), false);
  assert.ok(existsSync(join(files.newRun, "prompt.md")));

  const archivedSession = join(paths.archiveDirectory, "sessions", "2026-01-01T00-00-00-000Z_chat-old.jsonl.gz");
  assert.equal(gunzipSync(readFileSync(archivedSession)).toString("utf8"), "old session\n");
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "uploads", "chat-old", "file.txt.gz"))).toString("utf8"),
    "upload body",
  );
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "agent-runs", "run-old", "nested", "prompt.md.gz"))).toString("utf8"),
    "prompt old",
  );
  const memoryArchiveDir = join(paths.archiveDirectory, "memory");
  const historyArchive = readdirSync(memoryArchiveDir).find((name) => name.startsWith("history-"));
  assert.ok(historyArchive);
  assert.match(
    gunzipSync(readFileSync(join(memoryArchiveDir, historyArchive))).toString("utf8"),
    /"text":"old"/,
  );

  const historyLines = readFileSync(join(paths.memoryDirectory, "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(historyLines.length, 2);
  assert.ok(historyLines.some((line) => line.includes('"text":"recent"')));
  assert.ok(historyLines.includes("not json line"));
  const cursor = readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8").trim();
  assert.equal(cursor, "0");

  assert.equal(publisher.published.length, 1);
  const notification = publisher.published[0];
  assert.equal(notification.source, "retention");
  assert.equal(notification.level, "info");
  assert.equal(notification.title, "Retention archived artifacts");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /Sessions: 2 files, 1 inactive chats, 1 orphan files/);
  assert.match(notification.body, /Agent runs: 1 runs/);
  assert.match(notification.body, /Skipped active chats: 1, active delegated sessions: 0, busy chats: 1/);
  assert.ok(notification.body.length <= 4000);
});

test("dry-run lists candidates without mutating artifacts, rows, archive, cursor, or notifications", (t) => {
  const { paths } = fixture(t);
  const files = seedArtifacts(paths, [
    { id: "chat-old", updatedAt: OLD.toISOString() },
    { id: "chat-active", updatedAt: OLD.toISOString() },
    { id: "chat-busy", updatedAt: OLD.toISOString() },
  ]);
  setOld(files.activeSession, RECENT);
  const repository = new ChatRepository(paths.databaseFile);
  t.after(() => repository.close());
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    now: () => NOW,
    notifications: publisher,
    isBusy: (chatId) => chatId === "chat-busy",
  });

  const result = service.run({ dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.orphanFiles, 1);
  assert.deepEqual(result.sessions.items.sort(), [
    "sessions/2026-01-01T00-00-00-000Z_chat-old.jsonl",
    "sessions/orphan-chat.jsonl",
  ]);
  assert.deepEqual(result.agentRuns.items, ["agent-runs/run-old"]);
  assert.equal(result.memoryHistory.records, 1);
  assert.equal(result.notification, null);
  assert.equal(publisher.published.length, 0);

  assert.ok(existsSync(files.oldSession));
  assert.ok(existsSync(files.orphanSession));
  assert.ok(existsSync(files.oldRun));
  assert.ok(existsSync(join(paths.home, "uploads", "chat-old", "file.txt")));
  assert.equal(existsSync(join(paths.home, "archive")), false);
  assert.ok(repository.find("chat-old") !== null);
  const history = readFileSync(join(paths.memoryDirectory, "history.jsonl"), "utf8");
  assert.match(history, /"text":"old"/);
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8").trim(), "1");
});

test("selection flags and --older-than override choose classes and days independently", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: 0,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
  });
  writeArtifact(join(paths.sessionsDirectory, "orphan.jsonl"), "session");
  writeArtifact(join(paths.agentRunsDirectory, "run-old", "prompt.md"), "run");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"), OLD);
  writeArtifact(join(paths.artifactsDirectory, "chat-artifact", "old.txt"), "artifact");
  setTreeOld(join(paths.artifactsDirectory, "chat-artifact"), OLD);

  const service = new RetentionService(paths, { now: () => NOW });
  const disabled = service.run();
  assert.equal(disabled.totals.items, 0);

  const sessionsOnly = service.run({ sessions: true, agentRuns: false, olderThanDays: 1, dryRun: true });
  assert.equal(sessionsOnly.sessions.files, 1);
  assert.equal(sessionsOnly.agentRuns.runs, 0);
  assert.equal(sessionsOnly.artifacts.files, 1);
  assert.deepEqual(sessionsOnly.artifacts.items, ["artifacts/chat-artifact"]);

  const runsOnly = service.run({ sessions: false, agentRuns: true, olderThanDays: 1, dryRun: true });
  assert.equal(runsOnly.sessions.files, 0);
  assert.equal(runsOnly.agentRuns.runs, 1);
  assert.equal(runsOnly.artifacts.files, 0);

  const artifactsOnly = service.run({ artifacts: true, olderThanDays: 1, dryRun: true });
  assert.equal(artifactsOnly.sessions.files, 0);
  assert.equal(artifactsOnly.agentRuns.runs, 0);
  assert.equal(artifactsOnly.artifacts.files, 1);
  assert.deepEqual(artifactsOnly.artifacts.items, ["artifacts/chat-artifact/old.txt"]);
});

test("dry-run reads chat rows without creating SQLite wal or shm sidecars", (t) => {
  const { paths } = fixture(t);
  writeArtifact(join(paths.sessionsDirectory, "chat-old.jsonl"), "old session\n");
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-old",
    title: "Old",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  repository.close();
  const before = readdirSync(join(paths.home, "state")).sort();
  const result = new RetentionService(paths, { now: () => NOW }).run({ dryRun: true });
  assert.equal(result.sessions.chats, 1);
  assert.deepEqual(readdirSync(join(paths.home, "state")).sort(), before);
});

test("dry-run surfaces chat store read failures instead of treating every session as an orphan", (t) => {
  const { paths } = fixture(t);
  writeArtifact(join(paths.sessionsDirectory, "chat-1.jsonl"), "session");
  mkdirSync(dirname(paths.databaseFile), { recursive: true, mode: 0o700 });
  writeFileSync(paths.databaseFile, "not a sqlite database");
  const service = new RetentionService(paths, { now: () => NOW });
  assert.throws(
    () => service.run({ dryRun: true }),
    (error) => {
      assert.equal(error.code, "chat_store_read_failed");
      assert.match(error.message, /Could not read chat rows/);
      return true;
    },
  );
});

test("row-only inactive chats are counted as items, notified, and deleted", (t) => {
  const { paths } = fixture(t);
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-row-only",
    title: "Row only",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  repository.insertNoticeIfAbsent({
    id: "notice-row-only",
    chatId: "chat-row-only",
    createdAt: OLD.toISOString(),
    level: "info",
    title: "Old notice",
    body: "body",
    operationId: "op-row-only",
  });
  t.after(() => repository.close());
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    chats: repository,
    notifications: publisher,
    now: () => NOW,
  });

  const result = service.run({ sessions: true });
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.files, 0);
  assert.deepEqual(result.sessions.items, ["chats/chat-row-only"]);
  assert.equal(result.totals.items, 1);
  assert.equal(result.totals.bytes, 0);
  assert.equal(publisher.published.length, 1);
  assert.match(publisher.published[0].body, /Sessions: 0 files, 1 inactive chats/);
  assert.equal(repository.find("chat-row-only"), null);
  assert.deepEqual(repository.listNotices("chat-row-only", 10), []);
});

test("inactive chats with missing session files still archive uploads and delete cleanly", (t) => {
  const { paths } = fixture(t);
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-missing-session",
    title: "Missing session",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  t.after(() => repository.close());
  const upload = join(paths.home, "uploads", "chat-missing-session", "file.txt");
  writeArtifact(upload, "upload body");
  setTreeOld(join(paths.home, "uploads", "chat-missing-session"), OLD);

  const service = new RetentionService(paths, { chats: repository, now: () => NOW });
  const result = service.run({ sessions: true });
  assert.equal(result.sessions.chats, 1);
  assert.equal(result.sessions.files, 0);
  assert.deepEqual(result.uploads.items, ["uploads/chat-missing-session"]);
  assert.equal(repository.find("chat-missing-session"), null);
  assert.equal(existsSync(join(paths.home, "uploads", "chat-missing-session")), false);
  assert.equal(
    gunzipSync(
      readFileSync(join(paths.archiveDirectory, "uploads", "chat-missing-session", "file.txt.gz")),
    ).toString("utf8"),
    "upload body",
  );
});

test("chat row deletion happens before archiving and file removal", (t) => {
  const { paths } = fixture(t);
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-old",
    title: "Old",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  t.after(() => repository.close());
  const session = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeArtifact(session, "old session");
  const upload = join(paths.home, "uploads", "chat-old", "file.txt");
  writeArtifact(upload, "upload");
  setTreeOld(join(paths.home, "uploads", "chat-old"), OLD);
  const failingStore = {
    listAll: () => repository.listAll(),
    delete: () => {
      throw new Error("chat row delete failed");
    },
  };
  const service = new RetentionService(paths, { chats: failingStore, now: () => NOW });
  assert.throws(() => service.run({ sessions: true }), /chat row delete failed/);
  assert.notEqual(repository.find("chat-old"), null);
  assert.ok(existsSync(session));
  assert.ok(existsSync(upload));
  assert.equal(existsSync(paths.archiveDirectory), false);
});

test("session retention recovers orphan artifacts after a failed chat-unit archive", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: 0,
  });
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-old",
    title: "Old",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  t.after(() => repository.close());
  const session = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeArtifact(session, "old session\n");
  const upload = join(paths.home, "uploads", "chat-old", "file.txt");
  writeArtifact(upload, "upload body");
  setTreeOld(join(paths.home, "uploads", "chat-old"), OLD);
  const artifact = join(paths.artifactsDirectory, "chat-old", "report.md");
  writeArtifact(artifact, "old artifact");
  const blocker = join(paths.archiveDirectory, "artifacts", "chat-old");
  mkdirSync(dirname(blocker), { recursive: true, mode: 0o700 });
  writeFileSync(blocker, "blocks artifact archive directory");
  const publisher = fakePublisher();
  const service = new RetentionService(paths, {
    chats: repository,
    notifications: publisher,
    now: () => NOW,
  });

  assert.throws(() => service.run({ sessions: true }));
  assert.equal(repository.find("chat-old"), null, "chat row is deleted before archiving");
  assert.ok(existsSync(session));
  assert.ok(existsSync(upload));
  assert.ok(existsSync(artifact));
  assert.equal(publisher.published.length, 0);

  const dryRun = service.run({ sessions: true, dryRun: true });
  assert.equal(dryRun.sessions.orphanFiles, 1);
  assert.equal(dryRun.uploads.files, 1);
  assert.equal(dryRun.artifacts.files, 1);
  assert.equal(dryRun.artifacts.directories, 1);
  assert.deepEqual(dryRun.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(dryRun.totals.items, 3);
  assert.ok(existsSync(artifact));

  writeFileSync(paths.configFile, JSON.stringify({
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: RETENTION_DAYS,
  }));
  const combinedDryRun = service.run({ sessions: true, artifacts: true, dryRun: true });
  assert.equal(combinedDryRun.artifacts.files, 1, "orphan artifact sweep and per-file pass must not double-count");
  assert.equal(combinedDryRun.artifacts.directories, 1);
  assert.deepEqual(combinedDryRun.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(combinedDryRun.totals.items, 3);

  writeFileSync(paths.configFile, JSON.stringify({
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
    artifact_retention_days: 0,
  }));
  rmSync(join(paths.archiveDirectory, "artifacts"), { recursive: true, force: true });
  const recovered = service.run({ sessions: true });
  assert.equal(recovered.sessions.orphanFiles, 1);
  assert.equal(recovered.uploads.files, 1);
  assert.equal(recovered.artifacts.files, 1);
  assert.equal(recovered.artifacts.directories, 1);
  assert.deepEqual(recovered.artifacts.items, ["artifacts/chat-old"]);
  assert.equal(recovered.totals.items, 3);
  assert.equal(existsSync(session), false);
  assert.equal(existsSync(upload), false);
  assert.equal(existsSync(join(paths.artifactsDirectory, "chat-old")), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "artifacts", "chat-old", "report.md.gz"))).toString("utf8"),
    "old artifact",
  );
  assert.equal(publisher.published.length, 1);
  assert.match(publisher.published[0].body, /Artifacts: 1 files in 1 directories, 12 bytes \(0 busy skipped\)/);
});

test("archive failure after chat row deletion leaves orphan files for a later run", (t) => {
  const { paths } = fixture(t);
  const repository = new ChatRepository(paths.databaseFile);
  repository.create({
    id: "chat-old",
    title: "Old",
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    busy: false,
  });
  t.after(() => repository.close());
  const sessionName = "2026-01-01T00-00-00-000Z_chat-old.jsonl";
  const session = join(paths.sessionsDirectory, sessionName);
  writeArtifact(session, "old session");
  mkdirSync(dirname(paths.archiveDirectory), { recursive: true, mode: 0o700 });
  writeFileSync(paths.archiveDirectory, "blocks archive directory creation");
  const service = new RetentionService(paths, { chats: repository, now: () => NOW });

  assert.throws(() => service.run({ sessions: true }));
  assert.equal(repository.find("chat-old"), null, "chat row is deleted before archiving");
  assert.ok(existsSync(session), "history file remains when archiving fails");

  rmSync(paths.archiveDirectory, { recursive: true, force: true });
  const recovered = service.run({ sessions: true });
  assert.equal(recovered.sessions.orphanFiles, 1);
  assert.equal(existsSync(session), false);
  assert.equal(
    gunzipSync(readFileSync(join(paths.archiveDirectory, "sessions", `${sessionName}.gz`))).toString("utf8"),
    "old session",
  );
});

test("archive collision exhaustion fails loudly without overwriting an existing archive", (t) => {
  const { paths } = fixture(t);
  const sessionName = "2026-01-01T00-00-00-000Z_chat-old.jsonl";
  const session = join(paths.sessionsDirectory, sessionName);
  writeArtifact(session, "old session");
  const archiveDir = join(paths.archiveDirectory, "sessions");
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const targetBase = join(archiveDir, `${sessionName}.gz`);
  writeFileSync(targetBase, "original archive");
  for (let index = 1; index <= 9999; index += 1) {
    writeFileSync(join(archiveDir, `${sessionName}.${index}.gz`), "x");
  }
  const service = new RetentionService(paths, { now: () => NOW });
  assert.throws(
    () => service.run({ sessions: true }),
    (error) => {
      assert.equal(error.code, "archive_collision_exhausted");
      return true;
    },
  );
  assert.equal(readFileSync(targetBase, "utf8"), "original archive");
  assert.ok(existsSync(session));
});

test("notification publish failures are logged while the prune result is preserved", (t) => {
  const { paths } = fixture(t);
  const session = join(paths.sessionsDirectory, "orphan.jsonl");
  writeArtifact(session, "session");
  const failingPublisher = {
    publish() {
      throw new Error("notification db unavailable");
    },
  };
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => {
    logs.push(args.join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });
  const service = new RetentionService(paths, { notifications: failingPublisher, now: () => NOW });
  const result = service.run({ sessions: true });
  assert.equal(result.totals.items, 1);
  assert.equal(result.notification, null);
  assert.equal(existsSync(session), false);
  assert.ok(
    logs.some((line) => line.includes("notification_publish_failed") && line.includes("notification db unavailable")),
  );
});

test("agent-run pruning skips active runs even with a short fractional window", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: 0,
    agent_run_retention_days: 0,
    memory_history_retention_days: 0,
  });
  const activeArtifact = join(paths.agentRunsDirectory, "run-active", "prompt.md");
  writeArtifact(activeArtifact, "active");
  setTreeOld(join(paths.agentRunsDirectory, "run-active"), OLD);
  const idleArtifact = join(paths.agentRunsDirectory, "run-idle", "prompt.md");
  writeArtifact(idleArtifact, "idle");
  setTreeOld(join(paths.agentRunsDirectory, "run-idle"), OLD);
  const service = new RetentionService(paths, {
    now: () => NOW,
    isAgentRunActive: (runId) => runId === "run-active",
  });
  const result = service.run({ agentRuns: true, olderThanDays: 0.00001 });
  assert.equal(result.agentRuns.runs, 1);
  assert.deepEqual(result.agentRuns.items, ["agent-runs/run-idle"]);
  assert.ok(existsSync(activeArtifact));
  assert.equal(existsSync(join(paths.agentRunsDirectory, "run-idle")), false);
});

test("mutating prune rejects a held lock, allows dry-run, and recovers a stale lock", (t) => {
  const { paths } = fixture(t);
  const session = join(paths.sessionsDirectory, "orphan.jsonl");
  writeArtifact(session, "session");
  const lockPath = join(paths.runDirectory, RETENTION_LOCK_FILE);
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  const liveness = new SystemProcessLiveness();
  writeFileSync(lockPath, JSON.stringify({
    version: 1,
    pid: process.pid,
    bootId: liveness.currentBootId(),
    starttime: liveness.selfStarttime(),
    acquiredAt: NOW.toISOString(),
  }));
  const service = new RetentionService(paths, { now: () => NOW });
  assert.throws(
    () => service.run({ sessions: true }),
    (error) => {
      assert.equal(error.code, "retention_lock_held");
      return true;
    },
  );
  assert.ok(existsSync(session), "contended prune must not mutate state");
  const dryRun = service.run({ sessions: true, dryRun: true });
  assert.equal(dryRun.sessions.orphanFiles, 1);
  assert.ok(existsSync(session));

  writeFileSync(lockPath, JSON.stringify({
    version: 1,
    pid: 999_999_999,
    bootId: liveness.currentBootId(),
    starttime: "1",
    acquiredAt: NOW.toISOString(),
  }));
  const result = service.run({ sessions: true });
  assert.equal(result.sessions.orphanFiles, 1);
  assert.equal(existsSync(lockPath), false);
});

test("retention skips memory-history pruning and cursor rebasing while a Dream run holds the lease", async (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: RETENTION_DAYS,
    memory_history_retention_days: RETENTION_DAYS,
  });
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
  const entries = [0, 1, 2].map((index) => ({
    timestamp: OLD.toISOString(),
    chat_id: "chat-1",
    role: index % 2 === 0 ? "user" : "assistant",
    text: `old-${index}`,
  }));
  writeFileSync(historyPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const runner = new DeferredChildRunner();
  const dream = createDream(paths, runner, t);
  const running = dream.run();
  assert.equal(runner.calls.length, 1, "Dream holds its lease while the child is gated");

  const result = new RetentionService(paths, { now: () => NOW }).run();
  assert.equal(result.memoryHistory.records, 0);
  assert.equal(result.memoryHistory.bytes, 0);
  assert.equal(result.memoryHistory.skippedActiveDream, true);
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(existsSync(join(paths.archiveDirectory, "memory")), false);
  assert.equal(readFileSync(historyPath, "utf8").trim().split("\n").length, 3);
  assert.equal(existsSync(join(paths.memoryDirectory, ".dream_cursor")), false);

  await runner.complete();
  const dreamResult = await running;
  assert.equal(dreamResult.ran, true);
  assert.equal(dreamResult.processed, 3);
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8").trim(), "3");
  assert.equal(readFileSync(historyPath, "utf8").trim().split("\n").length, 3);
  assert.equal(dream.pendingCount(), 0, "cursor and history stay consistent after Dream completes");
});

function insertDreamLock(paths, record) {
  const database = openSqliteDatabase(paths.databaseFile);
  try {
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
      record.childPid ?? null,
      record.childStarttime ?? null,
      record.childBootId ?? null,
      record.acquiredAt ?? NOW.toISOString(),
      record.expiresAt ?? new Date(NOW.getTime() + 60_000).toISOString(),
    );
  } finally {
    database.close();
  }
}

test("retention fails closed on a Dream lease when processStatus is absent", (t) => {
  const { paths } = fixture(t);
  const oldRun = join(paths.agentRunsDirectory, "run-old", "prompt.md");
  writeArtifact(oldRun, "old run");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"), OLD);
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  const history = `${JSON.stringify({
    timestamp: OLD.toISOString(),
    chat_id: "chat-1",
    role: "user",
    text: "old entry",
  })}\n`;
  mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
  writeFileSync(historyPath, history);

  const bootId = "boot-fail-closed";
  const liveness = {
    currentBootId: () => bootId,
    selfStarttime: () => "self-start",
    isAlive: () => false,
    readParentPid: () => null,
    readStarttime: () => null,
  };
  insertDreamLock(paths, {
    runId: "dream-unverifiable",
    ownerHost: hostname(),
    ownerPid: process.pid,
    ownerStarttime: "self-start",
    ownerBootId: bootId,
  });

  const service = new RetentionService(paths, { now: () => NOW, liveness });
  const result = service.run({ agentRuns: true, sessions: true });
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.deepEqual(result.agentRuns.items, []);
  assert.equal(result.dreamLease?.active, true);
  assert.match(result.dreamLease?.reason ?? "", /owner liveness could not be verified/);
  assert.ok(existsSync(oldRun));
  assert.equal(readFileSync(historyPath, "utf8"), history);
  assert.equal(existsSync(paths.archiveDirectory), false);

  const allClasses = service.run();
  assert.equal(allClasses.memoryHistory.skippedActiveDream, true);
  assert.equal(allClasses.memoryHistory.records, 0);
  assert.deepEqual(allClasses.memoryHistory.items, []);
  assert.ok(existsSync(oldRun));
  assert.equal(readFileSync(historyPath, "utf8"), history);
  assert.equal(existsSync(paths.archiveDirectory), false);
});

test("retention notification surfaces the Dream lease skip reason", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    agent_run_retention_days: RETENTION_DAYS,
    memory_history_retention_days: 0,
  });
  const session = join(paths.sessionsDirectory, "orphan-old.jsonl");
  writeArtifact(session, "old session");
  insertDreamLock(paths, {
    runId: "",
    ownerHost: hostname(),
    ownerPid: process.pid,
    ownerStarttime: null,
    ownerBootId: null,
  });
  const publisher = fakePublisher();
  const result = new RetentionService(paths, {
    now: () => NOW,
    notifications: publisher,
  }).run({ sessions: true, agentRuns: true });
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(result.dreamLease?.active, true);
  assert.match(result.dreamLease?.reason ?? "", /persisted Dream lock row is malformed or corrupt/);
  assert.equal(publisher.published.length, 1);
  assert.match(
    publisher.published[0].body,
    /Skipped live-state pruning while Dream lease is active\/unverifiable\/corrupt: persisted Dream lock row is malformed or corrupt/,
  );
});

test("retention skips live agent-run pruning while a Dream lease is active", async (t) => {
  const { paths } = fixture(t, {
    session_retention_days: 0,
    agent_run_retention_days: RETENTION_DAYS,
    memory_history_retention_days: 0,
  });
  const oldArtifact = join(paths.agentRunsDirectory, "run-old", "prompt.md");
  writeArtifact(oldArtifact, "old run");
  setTreeOld(join(paths.agentRunsDirectory, "run-old"), OLD);
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
  writeFileSync(
    historyPath,
    `${JSON.stringify({ timestamp: OLD.toISOString(), chat_id: "chat-1", role: "user", text: "pending" })}\n`,
  );
  const runner = new DeferredChildRunner();
  const dream = createDream(paths, runner, t);
  const running = dream.run();
  assert.equal(runner.calls.length, 1);

  const service = new RetentionService(paths, { now: () => NOW });
  const skipped = service.run({ agentRuns: true });
  assert.equal(skipped.agentRuns.runs, 0);
  assert.deepEqual(skipped.agentRuns.items, []);
  assert.equal(skipped.agentRuns.skippedActiveDream, true);
  assert.ok(existsSync(oldArtifact));

  await runner.complete();
  await running;
  const pruned = service.run({ agentRuns: true });
  assert.equal(pruned.agentRuns.runs, 1);
  assert.deepEqual(pruned.agentRuns.items, ["agent-runs/run-old"]);
  assert.equal(pruned.agentRuns.skippedActiveDream, false);
  assert.equal(existsSync(join(paths.agentRunsDirectory, "run-old")), false);
});

test("mutating prune fails closed on a corrupt retention lock without modifying it", (t) => {
  const { paths } = fixture(t);
  const session = join(paths.sessionsDirectory, "orphan.jsonl");
  writeArtifact(session, "session");
  const lockPath = join(paths.runDirectory, RETENTION_LOCK_FILE);
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  for (const raw of [
    "not json\n",
    `${JSON.stringify({
      version: 1,
      pid: 0,
      bootId: null,
      starttime: null,
      acquiredAt: NOW.toISOString(),
    })}\n`,
  ]) {
    writeFileSync(lockPath, raw);
    const service = new RetentionService(paths, { now: () => NOW });
    assert.throws(
      () => service.run({ sessions: true }),
      (error) => {
        assert.equal(error.code, "retention_lock_corrupt");
        return true;
      },
    );
    assert.equal(readFileSync(lockPath, "utf8"), raw);
    assert.ok(existsSync(session));
  }
});

test("retention lock classification fails closed without a processStatus probe or unknown status", (t) => {
  const { paths } = fixture(t);
  const session = join(paths.sessionsDirectory, "orphan.jsonl");
  writeArtifact(session, "session");
  const lockPath = join(paths.runDirectory, RETENTION_LOCK_FILE);
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  const raw = `${JSON.stringify({
    version: 1,
    pid: process.pid,
    bootId: "boot-a",
    starttime: "12345",
    acquiredAt: NOW.toISOString(),
  })}\n`;
  writeFileSync(lockPath, raw);
  const baseLiveness = {
    currentBootId: () => "boot-a",
    selfStarttime: () => "self-start",
    isAlive: () => false,
    readParentPid: () => null,
    readStarttime: () => null,
  };
  for (const liveness of [
    baseLiveness,
    { ...baseLiveness, processStatus: () => "unknown" },
  ]) {
    const service = new RetentionService(paths, { now: () => NOW, liveness });
    assert.throws(
      () => service.run({ sessions: true }),
      (error) => {
        assert.equal(error.code, "retention_lock_held");
        return true;
      },
    );
    assert.equal(readFileSync(lockPath, "utf8"), raw, "unverifiable lock must be preserved");
    assert.ok(existsSync(session));
  }
});

test("retention parses Pi-style delegated session filenames and skips active ones", (t) => {
  const { paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const oldId = "a".repeat(64);
  const activeId = "b".repeat(64);
  const activeRunId = "d".repeat(64);
  const recentId = "c".repeat(64);
  const oldFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${oldId}.jsonl`);
  writeArtifact(oldFile, "old delegated session\n");
  const activeFile = join(paths.sessionsDirectory, "delegated", "reviewer", `${stamp}_${activeId}.jsonl`);
  writeArtifact(activeFile, "active delegated session\n");
  const activeRunFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${activeRunId}.jsonl`);
  writeArtifact(activeRunFile, "active run delegated session\n");
  const recentFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${recentId}.jsonl`);
  writeArtifact(recentFile, "recent delegated session\n", RECENT);

  const service = new RetentionService(paths, {
    now: () => NOW,
    isDelegatedSessionActive: (role, sessionId) => role === "reviewer" && sessionId === activeId,
    isAgentRunActive: (runId) => runId === activeRunId,
  });
  const stats = service.stats();
  assert.equal(stats.sessions.files, 4);
  assert.equal(
    stats.sessions.bytes,
    Buffer.byteLength("old delegated session\n")
      + Buffer.byteLength("active delegated session\n")
      + Buffer.byteLength("active run delegated session\n")
      + Buffer.byteLength("recent delegated session\n"),
  );

  const dryRun = service.run({ sessions: true, dryRun: true });
  assert.equal(dryRun.sessions.files, 1);
  assert.equal(dryRun.sessions.orphanFiles, 1);
  assert.equal(dryRun.sessions.skippedActive, 2);
  assert.equal(dryRun.sessions.skippedActiveDelegated, 2);
  assert.deepEqual(dryRun.sessions.items, [`sessions/delegated/developer/${stamp}_${oldId}.jsonl`]);
  assert.ok(existsSync(oldFile));
  assert.ok(existsSync(activeFile));
  assert.ok(existsSync(activeRunFile));
  assert.ok(existsSync(recentFile));

  const result = service.run({ sessions: true });
  assert.equal(result.sessions.files, 1);
  assert.equal(result.sessions.orphanFiles, 1);
  assert.equal(result.sessions.skippedActive, 2);
  assert.equal(result.sessions.skippedActiveDelegated, 2);
  assert.deepEqual(result.sessions.items, [`sessions/delegated/developer/${stamp}_${oldId}.jsonl`]);
  assert.equal(existsSync(oldFile), false);
  assert.ok(existsSync(activeFile), "active delegated session must be preserved");
  assert.ok(existsSync(activeRunFile), "active-run delegated session must be preserved");
  assert.ok(existsSync(recentFile), "recent delegated session must be preserved");
  assert.equal(
    gunzipSync(
      readFileSync(join(paths.archiveDirectory, "sessions", "delegated", "developer", `${stamp}_${oldId}.jsonl.gz`)),
    ).toString("utf8"),
    "old delegated session\n",
  );
  assert.equal(service.stats().sessions.files, 3);
});

test("retention never touches or counts durable chat-scoped task directories", (t) => {
  const { root, paths } = fixture(t);
  const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const taskDirectory = join(paths.tasksDirectory, "chat-old", taskId);
  const taskFile = join(taskDirectory, "task.json");
  const briefFile = join(taskDirectory, "brief.md");
  writeArtifact(taskFile, "{\"version\":2}\n");
  writeArtifact(briefFile, "# Brief\n");
  setTreeOld(join(paths.tasksDirectory, "chat-old"), OLD);
  const service = new RetentionService(paths, { now: () => NOW });
  const result = service.run({ sessions: true, agentRuns: true, artifacts: true });
  assert.deepEqual(result.totals, { items: 0, bytes: 0 });
  assert.equal(existsSync(taskFile), true);
  assert.equal(existsSync(briefFile), true);
  assert.equal(readFileSync(taskFile, "utf8"), "{\"version\":2}\n");
  assert.equal(readFileSync(briefFile, "utf8"), "# Brief\n");
  assert.equal(existsSync(join(paths.archiveDirectory, "tasks")), false);
  assert.ok(root !== "");
});
