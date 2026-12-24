import assert from "node:assert/strict";
import {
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

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-health-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const store = new MemoryStore();
  store.ensureSeed(paths);
  const memory = new MemoryService(store, paths, { maxContextChars: 8_000 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { paths, memory };
}

function temporaryStateFile(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-memory-health-state-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "run", "memory-health.json");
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
      key: "wiki",
      path: "memory/wiki/index.md",
      rawBytes: 2_501,
      rawChars: 2_501,
      maxChars: 2_500,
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
  assert.match(record.body, /memory\/wiki\/index\.md: 2501\/2500 chars over cap/);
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
    key: "wiki",
    path: `memory/wiki/${"x".repeat(200)}-${index}.md`,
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

test("memory health monitor names real truncated sections and over-cap indexes once per signature", (t) => {
  const { paths, memory } = fixture(t);
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(4_000));
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "w".repeat(2_501));
  const publisher = fakePublisher();
  const logs = [];
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    log: (entry) => logs.push(entry),
  });
  t.after(() => monitor.dispose());

  const first = monitor.check();
  assert.equal(publisher.published.length, 1);
  assert.equal(first.level, "warning");
  assert.equal(first.ref, "/operations");
  assert.equal(first.source, "memory");
  assert.match(first.body, /Section memory: truncated 3800\/4000 chars \(budget 3800\)/);
  assert.match(first.body, /Index memory\/wiki\/index\.md: 2501\/2500 chars over cap/);
  assert.match(publisher.published[0].dedupeKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-1$/);

  assert.equal(monitor.check(), null, "same unhealthy signature is not republished");
  assert.equal(publisher.published.length, 1);
  assert.deepEqual(logs, []);

  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(4_100));
  const changed = monitor.check();
  assert.equal(publisher.published.length, 2);
  assert.match(changed.body, /Section memory: truncated 3800\/4100 chars \(budget 3800\)/);
  assert.match(changed.dedupeKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-2$/);
  assert.notEqual(publisher.published[0].dedupeKey, publisher.published[1].dedupeKey);
});

test("memory health monitor notifies again after recovery and on changed signatures", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const publisher = fakePublisher();
  const monitor = new MemoryHealthMonitor(memory, publisher, {
    stateFile: paths.memoryHealthStateFile,
    now: () => 1_000,
  });
  t.after(() => monitor.dispose());

  writeFileSync(memoryFile, "m".repeat(4_000));
  monitor.check();
  assert.equal(publisher.published.length, 1);
  const initialKey = publisher.published[0].dedupeKey;
  assert.match(initialKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-1$/);

  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  assert.equal(monitor.check(), null, "healthy memory publishes nothing");
  assert.equal(publisher.published.length, 1);

  writeFileSync(memoryFile, "m".repeat(4_000));
  const recurring = monitor.check();
  assert.equal(publisher.published.length, 2);
  assert.notEqual(recurring.dedupeKey, initialKey);
  assert.match(recurring.dedupeKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-3$/);

  writeFileSync(memoryFile, "m".repeat(4_200));
  const changed = monitor.check();
  assert.equal(publisher.published.length, 3);
  assert.match(changed.dedupeKey, /^memory:health:[0-9a-f]{24}:r[0-9a-f]{12}-4$/);
  assert.notEqual(changed.dedupeKey, initialKey);

  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "w".repeat(2_501));
  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  const indexOnly = monitor.check();
  assert.equal(publisher.published.length, 4);
  assert.match(indexOnly.body, /Index memory\/wiki\/index\.md: 2501\/2500 chars over cap/);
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
});

test("memory health monitor persists state across restarts and rewrites on transition", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const stateFile = paths.memoryHealthStateFile;
  writeFileSync(memoryFile, "m".repeat(4_000));

  const firstPublisher = fakePublisher();
  const firstMonitor = new MemoryHealthMonitor(memory, firstPublisher, { stateFile });
  const first = firstMonitor.check();
  firstMonitor.dispose();
  assert.equal(firstPublisher.published.length, 1);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(paths.runDirectory), ["memory-health.json"]);
  const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(persisted.version, 1);
  assert.match(persisted.state, /^unhealthy:/);
  assert.match(persisted.epoch, /^[0-9a-f]{12}$/);
  assert.equal(persisted.transition, 1);

  const secondPublisher = fakePublisher();
  const secondMonitor = new MemoryHealthMonitor(memory, secondPublisher, { stateFile });
  assert.equal(secondMonitor.check(), null, "persisted unhealthy state suppresses restart duplicate");
  assert.equal(secondPublisher.published.length, 0);
  writeFileSync(memoryFile, "# Long-term memory\n\nshort core\n");
  assert.equal(secondMonitor.check(), null, "healthy memory publishes nothing");
  secondMonitor.dispose();
  const healthy = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(healthy.state, "healthy");
  assert.equal(healthy.epoch, persisted.epoch);
  assert.equal(healthy.transition, 2);

  writeFileSync(memoryFile, "m".repeat(4_000));
  const thirdPublisher = fakePublisher();
  const thirdMonitor = new MemoryHealthMonitor(memory, thirdPublisher, { stateFile });
  const recurring = thirdMonitor.check();
  thirdMonitor.dispose();
  assert.equal(thirdPublisher.published.length, 1);
  assert.notEqual(recurring.dedupeKey, first.dedupeKey);
  assert.match(recurring.dedupeKey, new RegExp(`^memory:health:[0-9a-f]{24}:r${persisted.epoch}-3$`));
});

test("memory health monitor publishes changed signatures again after restarts", (t) => {
  const { paths, memory } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const stateFile = paths.memoryHealthStateFile;
  const publisher = fakePublisher();

  writeFileSync(memoryFile, "m".repeat(4_000));
  const first = new MemoryHealthMonitor(memory, publisher, { stateFile });
  first.check();
  first.dispose();

  writeFileSync(memoryFile, "m".repeat(4_100));
  const second = new MemoryHealthMonitor(memory, publisher, { stateFile });
  second.check();
  second.dispose();

  writeFileSync(memoryFile, "m".repeat(4_000));
  const third = new MemoryHealthMonitor(memory, publisher, { stateFile });
  third.check();
  third.dispose();

  assert.equal(publisher.published.length, 3);
  assert.equal(new Set(publisher.published.map((record) => record.dedupeKey)).size, 3);
  const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(persisted.transition, 3);
  for (let index = 0; index < publisher.published.length; index += 1) {
    assert.match(
      publisher.published[index].dedupeKey,
      new RegExp(`^memory:health:[0-9a-f]{24}:r${persisted.epoch}-${index + 1}$`),
    );
  }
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
  assert.equal(rewritten.version, 1);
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
