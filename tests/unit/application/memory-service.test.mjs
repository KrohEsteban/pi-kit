import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { composeMemoryContext, MemoryService } from "../../../dist/application/memory-service.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import {
  ensureRuntimeConfig,
  readMemoryContextBudget,
  resolveRuntimePaths,
} from "../../../dist/infrastructure/runtime-config.js";

function fixture(t, { budget = 8000 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const service = new MemoryService(store, paths, budget, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, service };
}

test("seeds profile and memory files once without overwriting", (t) => {
  const { paths } = fixture(t);
  const soul = join(paths.home, "SOUL.md");
  writeFileSync(soul, "custom identity\n");
  ensureRuntimeConfig(paths);
  assert.equal(readFileSync(soul, "utf8"), "custom identity\n");
  assert.equal(statSync(join(paths.home, "USER.md")).mode & 0o777, 0o600);
  assert.equal(statSync(join(paths.home, "memory", "history.jsonl")).mode & 0o777, 0o600);
});

test("builds a bounded context and writes the context file", (t) => {
  const { paths, service } = fixture(t, { budget: 400 });
  writeFileSync(join(paths.home, "SOUL.md"), "identity\n");
  writeFileSync(join(paths.home, "USER.md"), "operator\n");
  writeFileSync(join(paths.home, "AGENTS.md"), "rules\n");
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(1_000));
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "wiki\n");
  const context = service.buildContext();
  assert.ok(context.length <= 400);
  assert.match(context, /<memory_context>/);
  assert.match(context, /Identity \(SOUL\.md\)/);
  assert.match(context, /\[truncated\]/);
  const refreshed = service.refreshContext();
  assert.equal(refreshed.chars, context.length);
  assert.equal(readFileSync(refreshed.path, "utf8"), context);
  assert.equal(refreshed.path, service.contextFile);
});

test("composeMemoryContext enforces tiny budgets", () => {
  const context = composeMemoryContext([{ title: "A", content: "x".repeat(100) }], 40);
  assert.ok(context.length <= 40);
});

test("searches profiles and wiki case-insensitively with limits", (t) => {
  const { paths, service } = fixture(t);
  writeFileSync(join(paths.home, "memory", "wiki", "projects.md"), "# Projects\n\nRaspberry Pi deployment\n");
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "pi-kit memory foundation\n");
  const matches = service.search("RASPBERRY");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].path, "memory/wiki/projects.md");
  assert.equal(matches[0].line, 3);
  assert.match(matches[0].snippet, /Raspberry Pi/);
  assert.equal(service.search("pi", 1).length, 1);
  assert.throws(() => service.search("   "), /cannot be empty/);
});

test("proposes only inside staging and protects identity files", (t) => {
  const { paths, service } = fixture(t);
  const result = service.propose("notes/idea.md", "durable idea\n");
  assert.equal(result.path, "memory/staging/notes/idea.md");
  assert.equal(readFileSync(join(paths.home, result.path), "utf8"), "durable idea\n");
  assert.equal(statSync(join(paths.home, result.path)).mode & 0o777, 0o600);
  for (const file of ["../SOUL.md", "notes/../../AGENTS.md", "/tmp/escape.md", "SOUL.md", "USER.md", "AGENTS.md", ".env", "", "bad//path.md"]) {
    assert.throws(() => service.propose(file, "content"), /Memory proposal|Identity files/);
  }
  assert.throws(() => service.propose("notes/empty.md", "   "), /cannot be empty/);
  assert.throws(() => service.propose("notes/big.md", "x".repeat(200_001)), /exceeds/);
});

test("appends history and reports status without contents", (t) => {
  const { paths, service } = fixture(t);
  service.propose("stage-note.md", "secret staging body");
  service.appendHistory("chat-1", "user", "hello");
  service.appendHistory("chat-1", "assistant", "world");
  service.appendHistory("chat-1", "user", "   ");
  const history = readFileSync(join(paths.home, "memory", "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(history.length, 2);
  assert.deepEqual(JSON.parse(history[0]), {
    timestamp: "2026-12-14T12:00:00.000Z",
    chat_id: "chat-1",
    role: "user",
    text: "hello",
  });
  assert.throws(() => service.appendHistory("chat-1", "system", "bad"), /must be user or assistant/);

  const status = service.status();
  assert.equal(status.historyLines, 2);
  assert.ok(status.wikiFiles.includes("memory/wiki/index.md"));
  assert.ok(status.stagingFiles.includes("memory/staging/stage-note.md"));
  assert.equal(status.profileFiles.find((file) => file.path === "SOUL.md")?.exists, true);
  const serialized = JSON.stringify(status);
  assert.doesNotMatch(serialized, /secret staging body/);
  assert.doesNotMatch(serialized, /Edit this file with the assistant identity/);

  const reopened = new MemoryService(new MemoryStore(), paths, 8000);
  assert.equal(reopened.status().historyLines, 2);
});

test("reads and validates the configured memory budget", (t) => {
  const { paths } = fixture(t);
  assert.equal(readMemoryContextBudget(paths), 8000);
  writeFileSync(paths.configFile, JSON.stringify({ version: 1, memory_context_max_chars: 1234 }));
  assert.equal(readMemoryContextBudget(paths), 1234);
  writeFileSync(paths.configFile, JSON.stringify({ memory_context_max_chars: 0 }));
  assert.throws(() => readMemoryContextBudget(paths), /positive integer/);
  writeFileSync(paths.configFile, "not-json");
  assert.throws(() => readMemoryContextBudget(paths), /not valid JSON/);
});

test("validates the constructor budget", (t) => {
  const { paths, store } = fixture(t);
  assert.throws(() => new MemoryService(store, paths, 0), /positive integer/);
});

test("reports the Dream cursor and rejects invalid cursor state", (t) => {
  const { paths, store, service } = fixture(t);
  assert.equal(service.status().dreamCursor, 0);
  store.writeDreamCursor(paths, 3);
  assert.equal(service.status().dreamCursor, 3);
  writeFileSync(join(paths.memoryDirectory, ".dream_cursor"), "not-a-number\n");
  assert.throws(
    () => service.status(),
    (error) => error.code === "invalid_dream_cursor",
  );
});
