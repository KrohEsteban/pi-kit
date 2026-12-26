import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MEMORY_HEALTH_NOTIFICATION_REF,
  MEMORY_HEALTH_NOTIFICATION_SOURCE,
  MemoryHealthMonitor,
  MemoryHealthNotificationProducer,
} from "../../../dist/application/memory-health-notification-producer.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

function fakePublisher() {
  const published = [];
  return {
    published,
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `id-${published.length}`,
        createdAt: "2026-12-14T12:00:00.000Z",
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
}

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-health-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const store = new MemoryStore();
  store.ensureSeed(paths);
  const memory = new MemoryService(store, paths, {
    maxContextChars: 8_000,
    now: options.now ?? (() => new Date("2026-12-14T12:00:00.000Z")),
    ...(options.sectionBudgets === undefined ? {} : { sectionBudgets: options.sectionBudgets }),
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { paths, memory };
}

function temporaryStateFile(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-memory-health-state-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "run", "memory-health.json");
}

function validMemory(topicCount, preferences = "- pref\n") {
  const topics = Array.from({ length: topicCount }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  return `# Long-term memory\n\nCore.\n\n## Preferences\n\n${preferences}\n## Topics\n\n${topics.join("\n")}\n`;
}

test("memory health producer maps unhealthy items to a bounded warning notification", () => {
  const producer = new MemoryHealthNotificationProducer();
  assert.equal(producer.source, MEMORY_HEALTH_NOTIFICATION_SOURCE);
  assert.equal(producer.source, "memory");
  const publisher = fakePublisher();
  const record = producer.publish({
    contextChars: 7_000,
    contextBudget: 8_000,
    sections: [{
      key: "memory",
      title: "Long-term memory (memory/MEMORY.md)",
      path: "memory/MEMORY.md",
      rawBytes: 4_000,
      rawChars: 4_000,
      budget: 3_800,
      includedChars: 3_800,
      truncated: true,
      omitted: false,
    }],
    overCapIndexes: [{
      key: "memory",
      path: "memory/MEMORY.md",
      rawBytes: 4_000,
      rawChars: 4_000,
      maxChars: 3_800,
      withinCap: false,
    }],
    dedupeKey: "memory:health:abc123",
  }, publisher);
  assert.equal(record.level, "warning");
  assert.equal(record.source, "memory");
  assert.equal(record.title, "Memory context unhealthy");
  assert.equal(record.ref, MEMORY_HEALTH_NOTIFICATION_REF);
  assert.equal(record.ref, "/operations");
  assert.match(record.body, /Section memory: truncated 3800\/4000 chars \(budget 3800\)/);
  assert.match(record.body, /memory\/MEMORY\.md: 4000\/3800 chars over cap/);
  assert.match(record.body, /Context: 7000\/8000 chars/);
  assert.equal(publisher.published[0].dedupeKey, "memory:health:abc123");
});

test("memory health producer bounds many and long unhealthy items", () => {
  const producer = new MemoryHealthNotificationProducer();
  const publisher = fakePublisher();
  const sections = Array.from({ length: 40 }, (_, index) => ({
    key: `section-${index}`,
    title: "title",
    path: "memory/path.md",
    rawBytes: 10_000,
    rawChars: 10_000,
    budget: 100,
    includedChars: 99,
    truncated: true,
    omitted: false,
  }));
  const overCapIndexes = Array.from({ length: 40 }, (_, index) => ({
    key: "memory",
    path: `memory/${"x".repeat(200)}-${index}.md`,
    rawBytes: 10_000,
    rawChars: 10_000,
    maxChars: 1,
    withinCap: false,
  }));
  const record = producer.publish({
    contextChars: 10,
    contextBudget: 8_000,
    sections,
    overCapIndexes,
    dedupeKey: "memory:health:long",
  }, publisher);
  assert.ok(record.title.length <= 200);
  assert.ok(record.body.length <= 4_000);
  assert.match(record.body, /…/);
});

test("memory health monitor compacts valid over-cap MEMORY.md idempotently without notifying", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  writeFileSync(memoryFile, validMemory(120));
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
  });
  t.after(() => monitor.dispose());

  assert.equal(monitor.check(), null);
  assert.equal(publisher.published.length, 0);
  const compacted = readFileSync(memoryFile, "utf8");
  assert.ok(compacted.length <= 3800);
  assert.match(compacted, /## Preferences/);
  assert.match(compacted, /## Topics/);
  assert.equal((compacted.match(/archive-index-\d{4}-\d{2}-\d{2}\.md\)/g) ?? []).length, 1);
  const archiveFile = join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md");
  assert.ok(existsSync(archiveFile));
  assert.equal(statSync(archiveFile).mode & 0o777, 0o600);
  assert.equal(statSync(memoryFile).mode & 0o777, 0o600);
  assert.match(readFileSync(archiveFile, "utf8"), /^# Archive index 2026-12-14/);
  assert.match(readFileSync(archiveFile, "utf8"), /- \[topic-119-2026-01-08\]\(wiki\/topic-119\.md\)/);

  const before = readFileSync(memoryFile, "utf8");
  const again = monitor.check();
  assert.equal(again, null);
  assert.equal(readFileSync(memoryFile, "utf8"), before);
  assert.equal((readFileSync(memoryFile, "utf8").match(/archive-index-\d{4}-\d{2}-\d{2}\.md\)/g) ?? []).length, 1);
  const contextFile = join(paths.home, "memory", "context.md");
  assert.match(readFileSync(contextFile, "utf8"), /<memory_context>/);
  assert.match(readFileSync(contextFile, "utf8"), /- \[topic-00-2026-01-01\]\(wiki\/topic-0\.md\)/);
});

test("memory health monitor logs compaction failures and still publishes health", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const original = validMemory(120);
  writeFileSync(memoryFile, original);
  mkdirSync(join(paths.home, "tasks"), { recursive: true, mode: 0o700 });
  writeFileSync(paths.databaseFile, "not a sqlite database");
  const logs = [];
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    log: (entry) => logs.push(entry),
  });
  t.after(() => monitor.dispose());

  const record = monitor.check();
  assert.ok(record);
  assert.equal(logs[0].event, "memory_compaction_failed");
  assert.match(logs[0].message, /sqlite|database|file/i);
  assert.equal(publisher.published.length, 1);
  assert.equal(record.level, "warning");
  assert.match(record.body, /Compaction failed:/);
  assert.match(record.body, /memory\/MEMORY\.md: \d+\/3800 chars over cap/);
  assert.equal(readFileSync(memoryFile, "utf8"), original);
  assert.equal(monitor.check(), null, "same compaction failure cause does not re-notify");
  assert.equal(publisher.published.length, 1);
});

test("memory health monitor dedupes cause class across size drift and applies cooldown across edits", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  let nowMs = 1_000_000;
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    now: () => nowMs,
    cooldownMs: 60_000,
  });
  t.after(() => monitor.dispose());

  writeFileSync(memoryFile, "m".repeat(4_000));
  const first = monitor.check();
  assert.equal(publisher.published.length, 1);
  assert.equal(first.level, "warning");
  assert.match(first.body, /Compaction skipped for memory\/MEMORY\.md/);
  assert.match(publisher.published[0].dedupeKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-1$/);

  writeFileSync(memoryFile, "m".repeat(4_100));
  assert.equal(monitor.check(), null, "size drift in the same cause class does not re-notify");
  assert.equal(publisher.published.length, 1);

  writeFileSync(join(paths.home, "SOUL.md"), "s".repeat(1_500));
  assert.equal(monitor.check(), null, "changed cause inside cooldown is suppressed");
  assert.equal(publisher.published.length, 1);
  nowMs += 60_000;
  const changed = monitor.check();
  assert.equal(publisher.published.length, 2);
  assert.match(changed.body, /Section identity: truncated/);
  assert.match(changed.dedupeKey, /-2$/);
});

test("memory health monitor publishes a resolution notice on recovery", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  let nowMs = 2_000_000;
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    now: () => nowMs,
  });
  t.after(() => monitor.dispose());

  writeFileSync(memoryFile, "m".repeat(4_000));
  monitor.check();
  assert.equal(publisher.published.length, 1);
  const initialKey = publisher.published[0].dedupeKey;

  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  const resolution = monitor.check();
  assert.equal(publisher.published.length, 2);
  assert.equal(resolution.level, "info");
  assert.equal(resolution.source, "memory");
  assert.equal(resolution.title, "Memory context healthy");
  assert.match(resolution.body, /Resolution:/);
  assert.equal(monitor.check(), null, "repeated healthy checks stay quiet");
  assert.equal(publisher.published.length, 2);

  writeFileSync(memoryFile, "m".repeat(4_000));
  assert.equal(monitor.check(), null, "recurrence inside cooldown is suppressed");
  nowMs += 60_000;
  const recurring = monitor.check();
  assert.equal(publisher.published.length, 3);
  assert.notEqual(recurring.dedupeKey, initialKey);
  assert.match(recurring.dedupeKey, /-3$/);
});

test("memory health monitor escalates without blind truncation when Preferences alone exceed cap", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const preferences = Array.from({ length: 120 }, (_, i) => `- preference ${i} ${"p".repeat(30)}`).join("\n");
  writeFileSync(memoryFile, validMemory(3, preferences));
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
  });
  t.after(() => monitor.dispose());

  const record = monitor.check();
  assert.equal(publisher.published.length, 1);
  assert.match(record.body, /Compaction escalated for memory\/MEMORY\.md/);
  assert.match(record.body, /no truncation was performed/);
  const content = readFileSync(memoryFile, "utf8");
  assert.match(content, /- preference 0 /);
  assert.match(content, /- preference 119 /);
  assert.ok(content.includes(preferences));
  const archive = readFileSync(join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md"), "utf8");
  assert.match(archive, /topic-02-2026-01-03/);
});

test("memory health monitor never rewrites operator-owned over-budget files and advises once", (t) => {
  const { paths, memory } = fixture(t);
  const soulFile = join(paths.home, "SOUL.md");
  const original = "s".repeat(1_500);
  writeFileSync(soulFile, original);
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    now: () => 10_000,
  });
  t.after(() => monitor.dispose());

  const first = monitor.check();
  assert.equal(publisher.published.length, 1);
  assert.match(first.body, /Operator-owned files over budget were not modified: SOUL\.md/);
  assert.equal(readFileSync(soulFile, "utf8"), original);
  writeFileSync(soulFile, "s".repeat(1_600));
  assert.equal(monitor.check(), null);
  assert.equal(publisher.published.length, 1);
  assert.equal(readFileSync(soulFile, "utf8"), "s".repeat(1_600));
});

test("memory health monitor logs publish and evaluation failures without throwing", (t) => {
  const stateFile = temporaryStateFile(t);
  const logs = [];
  let calls = 0;
  const failingMemory = {
    healthSummary() {
      calls += 1;
      if (calls === 1) throw new Error("disk unreadable");
      return {
        context: { chars: 10, budget: 8_000 },
        indexes: [],
        unhealthySections: [{
          key: "memory",
          title: "Long-term memory (memory/MEMORY.md)",
          path: "memory/MEMORY.md",
          rawBytes: 4_000,
          rawChars: 4_000,
          budget: 3_800,
          includedChars: 3_800,
          truncated: true,
          omitted: false,
        }],
        overCapIndexes: [],
        healthy: false,
      };
    },
  };
  const failingPublisher = {
    publish() {
      throw new Error("database busy");
    },
  };
  const monitor = new MemoryHealthMonitor(failingMemory, failingPublisher, {
    stateFile,
    log: (entry) => logs.push(entry),
  });
  assert.equal(monitor.check(), null);
  assert.equal(logs[0].event, "memory_health_check_failed");
  assert.match(logs[0].message, /disk unreadable/);

  assert.equal(monitor.check(), null);
  assert.equal(logs[1].code, "notification_publish_failed");
  assert.match(logs[1].message, /database busy/);

  assert.equal(monitor.check(), null, "failed publish is retried on the next check");
  assert.equal(logs[2].code, "notification_publish_failed");
  monitor.dispose();
});

test("memory health monitor throttles refresh-triggered checks and coalesces bursts", async (t) => {
  const stateFile = temporaryStateFile(t);
  let evaluations = 0;
  const stubMemory = {
    healthSummary() {
      evaluations += 1;
      return {
        context: { chars: 10, budget: 8_000 },
        indexes: [],
        unhealthySections: [],
        overCapIndexes: [],
        healthy: true,
      };
    },
  };
  const monitor = new MemoryHealthMonitor(stubMemory, fakePublisher(), {
    stateFile,
    refreshIntervalMs: 50,
    log: () => {},
  });
  monitor.check();
  assert.equal(evaluations, 1);
  for (let index = 0; index < 10; index += 1) monitor.checkAfterRefresh();
  assert.equal(evaluations, 1, "bursts schedule one trailing check");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
  assert.equal(evaluations, 2);
  monitor.dispose();
  assert.throws(
    () => new MemoryHealthMonitor(stubMemory, fakePublisher(), {
      stateFile,
      refreshIntervalMs: -1,
      log: () => {},
    }),
    /memory health refresh interval/,
  );
  assert.throws(
    () => new MemoryHealthMonitor(stubMemory, fakePublisher(), {
      stateFile,
      cooldownMs: -1,
      log: () => {},
    }),
    /memory health cooldown/,
  );
});

test("memory health monitor persists version 2 cause state across restarts", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const stateFile = paths.memoryHealthStateFile;
  let nowMs = 5_000_000;
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstPublisher = fakePublisher();
  const firstMonitor = new MemoryHealthMonitor(memory, firstPublisher, {
    stateFile,
    now: () => nowMs,
  });
  const first = firstMonitor.check();
  firstMonitor.dispose();
  assert.equal(firstPublisher.published.length, 1);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(paths.runDirectory), ["memory-health.json"]);
  const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.state, "unhealthy:section:memory/MEMORY.md:truncated|index:memory/MEMORY.md:over-cap|structure:memory/MEMORY.md");
  assert.equal(persisted.lastNotifiedState, persisted.state);
  assert.equal(persisted.lastNotifiedAt, nowMs);
  assert.match(persisted.epoch, /^[0-9a-f]{12}$/);
  assert.equal(persisted.transition, 1);

  const secondPublisher = fakePublisher();
  const secondMonitor = new MemoryHealthMonitor(memory, secondPublisher, {
    stateFile,
    now: () => nowMs,
  });
  assert.equal(secondMonitor.check(), null, "persisted cause suppresses restart duplicate");
  assert.equal(secondPublisher.published.length, 0);
  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  const resolution = secondMonitor.check();
  assert.equal(resolution.level, "info");
  secondMonitor.dispose();
  const healthy = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(healthy.state, "healthy");
  assert.equal(healthy.lastNotifiedState, "healthy");
  assert.equal(healthy.epoch, persisted.epoch);
  assert.equal(healthy.transition, 2);

  writeFileSync(memoryFile, "m".repeat(4_000));
  nowMs = (persisted.lastNotifiedAt ?? 0) + 60_000;
  const thirdPublisher = fakePublisher();
  const thirdMonitor = new MemoryHealthMonitor(memory, thirdPublisher, {
    stateFile,
    now: () => nowMs,
  });
  const recurring = thirdMonitor.check();
  thirdMonitor.dispose();
  assert.equal(thirdPublisher.published.length, 1);
  assert.notEqual(recurring.dedupeKey, first.dedupeKey);
  assert.match(recurring.dedupeKey, new RegExp(`^memory:health:[0-9a-f]{24}:r${persisted.epoch}-3$`));
});

test("memory health monitor migrates legacy v1 unhealthy state without an extra warning", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  writeFileSync(memoryFile, "m".repeat(4_000));
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  const epoch = "abcdef123456";
  writeFileSync(
    paths.memoryHealthStateFile,
    `${JSON.stringify({
      version: 1,
      state: "unhealthy:section:memory:truncated:3800:4000:3800|index:memory/MEMORY.md:4000:3800",
      epoch,
      transition: 3,
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    log: () => {},
  });
  t.after(() => monitor.dispose());

  assert.equal(monitor.check(), null, "legacy unhealthy state suppresses first post-upgrade warning");
  assert.equal(publisher.published.length, 0);
  const migrated = JSON.parse(readFileSync(paths.memoryHealthStateFile, "utf8"));
  assert.equal(migrated.version, 2);
  assert.equal(migrated.epoch, epoch);
  assert.equal(migrated.transition, 3);
  assert.match(migrated.state, /^unhealthy:section:memory\/MEMORY\.md:truncated/);
  assert.equal(monitor.check(), null);
  assert.equal(publisher.published.length, 0);
});

test("memory health monitor treats corrupt, missing, and unreadable state as unknown and fails safe", (t) => {
  const { paths, memory } = fixture(t);
  const stateFile = paths.memoryHealthStateFile;
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(4_000));
  const publisher = fakePublisher();
  const logs = [];
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(stateFile, "{not-json", { mode: 0o600 });

  const corruptMonitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile,
    log: (entry) => logs.push(entry),
  });
  assert.equal(logs[0].event, "memory_health_state_read_failed");
  assert.ok(corruptMonitor.check(), "corrupt state fails safe and publishes unhealthy memory");
  corruptMonitor.dispose();
  assert.equal(publisher.published.length, 1);
  const rewritten = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(rewritten.version, 2);
  assert.match(rewritten.state, /^unhealthy:/);

  rmSync(stateFile);
  const missingMonitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile,
    log: (entry) => logs.push(entry),
  });
  assert.ok(missingMonitor.check(), "missing state fails safe and publishes unhealthy memory");
  missingMonitor.dispose();
  assert.equal(publisher.published.length, 2);
  assert.notEqual(publisher.published[0].dedupeKey, publisher.published[1].dedupeKey);

  rmSync(stateFile, { force: true });
  mkdirSync(stateFile, { recursive: true, mode: 0o700 });
  const unreadablePublisher = fakePublisher();
  const unreadableLogs = [];
  const unreadableMonitor = new MemoryHealthMonitor(memory, unreadablePublisher, {
    stateFile,
    log: (entry) => unreadableLogs.push(entry),
  });
  assert.ok(unreadableMonitor.check(), "unreadable state fails safe and publishes unhealthy memory");
  assert.equal(unreadableMonitor.check(), null, "in-memory state advances even when rewrite fails");
  unreadableMonitor.dispose();
  assert.equal(unreadablePublisher.published.length, 1);
  assert.equal(unreadableLogs[0].event, "memory_health_state_read_failed");
  assert.equal(unreadableLogs[1].code, "memory_health_state_write_failed");
});
