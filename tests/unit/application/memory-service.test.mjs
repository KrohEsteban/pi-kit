import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  composeMemoryContext,
  composeMemoryContextDetailed,
  DEFAULT_MEMORY_CONTEXT_SECTION_CHARS,
  MemoryService,
  MIN_MEMORY_CONTEXT_CHARS,
  MIN_MEMORY_CONTEXT_SECTION_CHARS,
  WIKI_POINTER_TEXT,
} from "../../../dist/application/memory-service.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { DreamLockRepository } from "../../../dist/infrastructure/dream-lock-repository.js";
import { SystemProcessLiveness } from "../../../dist/infrastructure/process-liveness.js";
import { DreamLockManager } from "../../../dist/application/dream-lock.js";
import {
  ensureRuntimeConfig,
  readMemoryContextBudget,
  readMemoryContextSectionBudgets,
  resolveRuntimePaths,
} from "../../../dist/infrastructure/runtime-config.js";

function fixture(t, { budget = 8000, sectionBudgets } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const service = new MemoryService(store, paths, {
    maxContextChars: budget,
    now: () => new Date("2026-12-14T12:00:00.000Z"),
    sectionBudgets,
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, service };
}

test("legacy operative cap constants are not exported by the memory domain or service", async () => {
  const domain = await import("../../../dist/domain/memory.js");
  const service = await import("../../../dist/application/memory-service.js");
  for (const name of ["MEMORY_FILE_MAX_CHARS", "WIKI_INDEX_MAX_CHARS"]) {
    assert.equal(name in domain, false, `${name} must not be exported from domain/memory`);
    assert.equal(name in service, false, `${name} must not be re-exported from application/memory-service`);
  }
});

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


test("per-section budgets truncate each section with its own marker instead of dropping later sections", (t) => {
  const { paths, service } = fixture(t, { budget: 800 });
  writeFileSync(join(paths.home, "SOUL.md"), "i".repeat(100));
  writeFileSync(join(paths.home, "USER.md"), "u".repeat(100));
  writeFileSync(join(paths.home, "AGENTS.md"), "r".repeat(200));
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(2_000));
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "- wiki-entry\n".concat("w".repeat(1_000)));
  const context = composeMemoryContext(
    [
      { key: "identity", title: "Identity (SOUL.md)", content: "i".repeat(100) },
      { key: "user", title: "User profile (USER.md)", content: "u".repeat(100) },
      { key: "rules", title: "Operating rules (AGENTS.md)", content: "r".repeat(200) },
      { key: "memory", title: "Long-term memory (memory/MEMORY.md)", content: "m".repeat(2_000) },
      { key: "wiki", title: "Wiki index (memory/wiki/index.md)", content: "w".repeat(1_000) },
    ],
    800,
    { identity: 30, user: 30, rules: 40, memory: 100, wiki: 80 },
  );
  assert.ok(context.length <= 800);
  for (const title of [
    "Identity (SOUL.md)",
    "User profile (USER.md)",
    "Operating rules (AGENTS.md)",
    "Long-term memory (memory/MEMORY.md)",
    "Wiki index (memory/wiki/index.md)",
  ]) {
    assert.match(context, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.equal((context.match(/\[truncated\]/g) ?? []).length, 5);
  assert.ok(context.includes("w".repeat(80)));
  const status = service.contextStatus();
  assert.equal(status.sections.length, 5);
  assert.ok(status.chars <= status.budget);
});

test("a section that cannot fit is represented explicitly as omitted", (t) => {
  const { paths, service } = fixture(t, { budget: 330 });
  writeFileSync(join(paths.home, "SOUL.md"), "i".repeat(100));
  writeFileSync(join(paths.home, "USER.md"), "u".repeat(100));
  writeFileSync(join(paths.home, "AGENTS.md"), "r".repeat(100));
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(100));
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "w".repeat(100));
  const context = service.buildContext();
  assert.ok(context.length <= 330);
  assert.match(context, /\[truncated\]/);
  assert.match(context, /\[omitted\]/);
  const status = service.contextStatus();
  assert.ok(status.sections.some((section) => section.omitted && section.includedChars === 0 && section.truncated));
  assert.ok(status.sections.filter((section) => section.key !== "wiki").every(
    (section) => section.rawChars === 100 && section.rawBytes === 100 && section.budget > 0,
  ));
  const wiki = status.sections.find((section) => section.key === "wiki");
  assert.equal(wiki.rawChars, WIKI_POINTER_TEXT.length);
  assert.equal(wiki.includedChars, WIKI_POINTER_TEXT.length);
});

test("wiki index is replaced by a pinned pointer section and reported against its cap", (t) => {
  const { paths, service } = fixture(t, { budget: 4_000 });
  writeFileSync(join(paths.home, "SOUL.md"), "identity\n");
  writeFileSync(join(paths.home, "USER.md"), "operator\n");
  writeFileSync(join(paths.home, "AGENTS.md"), "rules\n");
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "memory core\n");
  const wikiIndex = "wiki-index-secret ".repeat(300);
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), wikiIndex);
  const context = service.buildContext();
  assert.ok(context.length <= 4_000);
  assert.ok(context.includes(WIKI_POINTER_TEXT));
  assert.doesNotMatch(context, /wiki-index-secret/);
  const status = service.status();
  const wiki = status.context.sections.find((section) => section.key === "wiki");
  assert.equal(wiki.path, "memory/wiki/index.md");
  assert.equal(wiki.budget, 160);
  assert.equal(wiki.truncated, false);
  assert.equal(wiki.omitted, false);
  assert.equal(wiki.rawChars, WIKI_POINTER_TEXT.length);
  assert.equal(wiki.includedChars, WIKI_POINTER_TEXT.length);
  const wikiStatus = status.indexes.find((index) => index.key === "wiki");
  assert.equal(wikiStatus.path, "memory/wiki/index.md");
  assert.equal(wikiStatus.rawChars, wikiIndex.length);
  assert.equal(wikiStatus.maxChars, DEFAULT_MEMORY_CONTEXT_SECTION_CHARS.wiki);
  assert.equal(wikiStatus.withinCap, false);
  const memoryStatus = status.indexes.find((index) => index.key === "memory");
  assert.equal(memoryStatus.path, "memory/MEMORY.md");
  assert.equal(memoryStatus.maxChars, DEFAULT_MEMORY_CONTEXT_SECTION_CHARS.memory);
  assert.equal(memoryStatus.maxChars, 3800);
  assert.equal(memoryStatus.withinCap, true);
});

test("status reports per-section sizes, budgets, flags, and composed total without contents", (t) => {
  const { paths, service } = fixture(t);
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "# Long-term memory\n\nsecret-memory-body\n" + "m".repeat(4_000));
  const status = service.status();
  assert.equal(status.context.path, "memory/context.md");
  assert.equal(status.context.budget, 8000);
  assert.ok(status.context.chars <= status.context.budget);
  assert.equal(status.context.exists, false);
  assert.equal(status.context.sections.length, 5);
  const memory = status.context.sections.find((section) => section.key === "memory");
  assert.equal(memory.path, "memory/MEMORY.md");
  assert.equal(memory.budget, 3800);
  assert.ok(memory.rawChars > memory.budget);
  assert.equal(memory.rawBytes, Buffer.byteLength(readFileSync(join(paths.home, "memory", "MEMORY.md"), "utf8"), "utf8"));
  assert.equal(memory.includedChars <= memory.budget, true);
  assert.equal(memory.truncated, true);
  assert.equal(memory.omitted, false);
  assert.equal(status.context.truncated, true);
  const wiki = status.context.sections.find((section) => section.key === "wiki");
  assert.equal(wiki.budget, 160);
  assert.equal(wiki.includedChars, WIKI_POINTER_TEXT.length);
  assert.equal(wiki.truncated, false, "pointer section must stay represented when MEMORY.md is oversized");
  const memoryIndex = status.indexes.find((index) => index.key === "memory");
  assert.equal(memoryIndex.maxChars, 3800);
  assert.equal(memoryIndex.withinCap, false);
  assert.equal(status.indexes.find((index) => index.key === "wiki").withinCap, true);
  assert.doesNotMatch(JSON.stringify(status), /secret-memory-body/);
  service.refreshContext();
  assert.equal(service.status().context.exists, true);
});

test("reads and validates per-section memory budgets", (t) => {
  const { paths } = fixture(t);
  assert.deepEqual(readMemoryContextSectionBudgets(paths), {
    identity: 1000,
    user: 1200,
    rules: 1500,
    memory: 3800,
    wiki: 160,
  });
  writeFileSync(paths.configFile, JSON.stringify({ memory_context_section_chars: { identity: 100, wiki: 300 } }));
  assert.deepEqual(readMemoryContextSectionBudgets(paths), {
    identity: 100,
    user: 1200,
    rules: 1500,
    memory: 3800,
    wiki: 160,
  }, "legacy wiki budget is validated but ignored for the pinned pointer");
  writeFileSync(
    paths.configFile,
    JSON.stringify({ memory_context_section_chars: { memory: MIN_MEMORY_CONTEXT_SECTION_CHARS } }),
  );
  assert.equal(readMemoryContextSectionBudgets(paths).memory, MIN_MEMORY_CONTEXT_SECTION_CHARS);
  for (const invalid of [
    { memory_context_section_chars: [] },
    { memory_context_section_chars: "bad" },
    { memory_context_section_chars: { memory: 0 } },
    { memory_context_section_chars: { memory: -1 } },
    { memory_context_section_chars: { memory: 1.5 } },
    { memory_context_section_chars: { memory: "10" } },
    { memory_context_section_chars: { unknown: 10 } },
  ]) {
    writeFileSync(paths.configFile, JSON.stringify(invalid));
    assert.throws(
      () => readMemoryContextSectionBudgets(paths),
      (error) => error.code === "invalid_memory_context_section_budget",
      JSON.stringify(invalid),
    );
  }
  writeFileSync(paths.configFile, "not-json");
  assert.throws(() => readMemoryContextSectionBudgets(paths), /not valid JSON/);
});

test("composeMemoryContext enforces tiny budgets", () => {
  const context = composeMemoryContext([{ title: "A", content: "x".repeat(100) }], 40);
  assert.ok(context.length <= 40);
});

test("minimum valid total budget keeps a marker for every non-empty section", (t) => {
  const { paths, service } = fixture(t, { budget: MIN_MEMORY_CONTEXT_CHARS });
  writeFileSync(join(paths.home, "SOUL.md"), "i".repeat(100));
  writeFileSync(join(paths.home, "USER.md"), "u".repeat(100));
  writeFileSync(join(paths.home, "AGENTS.md"), "r".repeat(100));
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(100));
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "w".repeat(100));
  const context = service.buildContext();
  assert.ok(context.length <= MIN_MEMORY_CONTEXT_CHARS);
  assert.equal((context.match(/\[omitted\]/g) ?? []).length, 4);
  assert.ok(context.includes(WIKI_POINTER_TEXT), "pinned pointer is always included at minimum budget");
  assert.match(context, /<memory_context>/);
  for (const title of [
    "Identity (SOUL.md)",
    "User profile (USER.md)",
    "Operating rules (AGENTS.md)",
    "Long-term memory (memory/MEMORY.md)",
    "Wiki (memory/wiki/index.md)",
  ]) {
    assert.match(context, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  }
  const status = service.contextStatus();
  assert.ok(status.chars <= MIN_MEMORY_CONTEXT_CHARS);
  assert.ok(status.sections.filter((section) => section.key !== "wiki").every(
    (section) => section.omitted && section.truncated && section.includedChars === 0,
  ));
  const wiki = status.sections.find((section) => section.key === "wiki");
  assert.equal(wiki.omitted, false);
  assert.equal(wiki.truncated, false);
  assert.equal(wiki.includedChars, WIKI_POINTER_TEXT.length);
});

test("intermediate total budgets below full marker overhead still retain a marker", () => {
  const detailed = composeMemoryContextDetailed([{ title: "A", content: "x".repeat(100) }], 50);
  assert.ok(detailed.content.length <= 50);
  assert.match(detailed.content, /\[omitted\]/);
  assert.equal(detailed.sections[0].truncated, true);
  assert.equal(detailed.sections[0].omitted, true);
  assert.equal(detailed.sections[0].includedChars, 0);
});

test("minimum section budget truncates with one included character and a marker", (t) => {
  const { paths, service } = fixture(t, {
    budget: 8000,
    sectionBudgets: { memory: MIN_MEMORY_CONTEXT_SECTION_CHARS },
  });
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(100));
  const context = service.buildContext();
  assert.ok(context.length <= 8000);
  assert.match(context, /m\n\[truncated\]/);
  const memory = service.contextStatus().sections.find((section) => section.key === "memory");
  assert.equal(memory.budget, MIN_MEMORY_CONTEXT_SECTION_CHARS);
  assert.equal(memory.includedChars, MIN_MEMORY_CONTEXT_SECTION_CHARS);
  assert.equal(memory.truncated, true);
  assert.equal(memory.omitted, false);
});

test("empty sections consume no markers and stay untruncated", () => {
  const detailed = composeMemoryContextDetailed(
    [
      { key: "identity", title: "Identity (SOUL.md)", content: "" },
      { key: "user", title: "User profile (USER.md)", content: "   \n" },
      { key: "rules", title: "Operating rules (AGENTS.md)", content: "rules" },
      { key: "memory", title: "Long-term memory (memory/MEMORY.md)", content: "" },
      { key: "wiki", title: "Wiki index (memory/wiki/index.md)", content: "" },
    ],
    8_000,
  );
  assert.ok(detailed.content.length <= 8_000);
  assert.match(detailed.content, /rules/);
  assert.doesNotMatch(detailed.content, /\[(?:truncated|omitted)\]/);
  for (const [index, section] of detailed.sections.entries()) {
    assert.equal(section.truncated, false, `section ${index} must not be truncated`);
    assert.equal(section.omitted, false, `section ${index} must not be omitted`);
  }
  assert.equal(detailed.sections[0].rawChars, 0);
  assert.equal(detailed.sections[1].rawChars, 4);
  assert.equal(detailed.sections[1].includedChars, 0);
  assert.equal(detailed.sections[2].includedChars, 5);
});

test("explicit section ordering is preserved in composed content and diagnostics", () => {
  const sections = [
    { key: "wiki", title: "Wiki index (memory/wiki/index.md)", content: "wiki-body" },
    { key: "memory", title: "Long-term memory (memory/MEMORY.md)", content: "memory-body" },
    { key: "rules", title: "Operating rules (AGENTS.md)", content: "rules-body" },
    { key: "user", title: "User profile (USER.md)", content: "user-body" },
    { key: "identity", title: "Identity (SOUL.md)", content: "identity-body" },
  ];
  const detailed = composeMemoryContextDetailed(sections, 8_000);
  assert.deepEqual(detailed.sections.map((section) => section.key), sections.map((section) => section.key));
  const positions = sections.map((section) => detailed.content.indexOf(section.content));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
  assert.equal(new Set(positions).size, sections.length);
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
  assert.deepEqual(Object.keys(matches[0]).sort(), ["line", "path", "snippet"]);
  assert.equal(service.search("pi", 1).length, 1);
  assert.throws(() => service.search("   "), /cannot be empty/);
});

test("ranks tokenized search by tier, heading/title/path boosts, deterministic ties, and bounded snippets", (t) => {
  const { paths, service } = fixture(t);
  writeFileSync(join(paths.home, "memory", "wiki", "notes.md"), "# Notes\n\nalpha beta together\n");
  writeFileSync(join(paths.home, "memory", "wiki", "alpha.md"), "# Alpha\n\nalpha only\n");
  const allTokens = service.search("alpha beta");
  assert.equal(allTokens[0].path, "memory/wiki/notes.md");
  assert.equal(allTokens[0].line, 3);
  assert.ok(allTokens.some((match) => match.path === "memory/wiki/alpha.md" && match.line === 3));
  assert.equal(service.search("alpha beta", 1).length, 1);

  writeFileSync(join(paths.home, "memory", "wiki", "deploy-guide.md"), "# Guide\n\nrun deploy safely\n");
  writeFileSync(join(paths.home, "memory", "wiki", "other.md"), "# Other\n\nrun deploy safely\n");
  const pathBoost = service.search("deploy");
  assert.equal(pathBoost[0].path, "memory/wiki/deploy-guide.md");
  assert.equal(pathBoost[0].line, 3);

  writeFileSync(join(paths.home, "memory", "wiki", "heading.md"), "# Heading\n\nbody only\n");
  writeFileSync(join(paths.home, "memory", "wiki", "body.md"), "# Body\n\nheading in body\n");
  const headingBoost = service.search("heading");
  assert.equal(headingBoost[0].path, "memory/wiki/heading.md");
  assert.equal(headingBoost[0].line, 1);

  writeFileSync(join(paths.home, "memory", "wiki", "tie-b.md"), "# Tie B\n\ntie-token\n");
  writeFileSync(join(paths.home, "memory", "wiki", "tie-a.md"), "# Tie A\n\ntie-token\n");
  const ties = service.search("tie-token");
  assert.deepEqual(ties.slice(0, 2).map((match) => match.path), [
    "memory/wiki/tie-a.md",
    "memory/wiki/tie-b.md",
  ]);

  writeFileSync(join(paths.home, "memory", "wiki", "long.md"), `# Long\n\nneedle ${"x".repeat(300)}\n`);
  const long = service.search("needle")[0];
  assert.equal(long.path, "memory/wiki/long.md");
  assert.equal(long.snippet.length, 200);
  assert.ok(service.search("needle").every((match) => match.snippet.length <= 200));
});

test("search path boost ignores shared directory tokens and extensions", (t) => {
  const { paths, service } = fixture(t);
  writeFileSync(join(paths.home, "SOUL.md"), "# Identity\n\nwiki memory shared\n");
  writeFileSync(join(paths.home, "USER.md"), "# User\n\nnothing\n");
  writeFileSync(join(paths.home, "AGENTS.md"), "# Rules\n\nnothing\n");
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "# Core\n\nnothing\n");
  writeFileSync(join(paths.home, "memory", "wiki", "index.md"), "# Index\n\nnothing\n");
  writeFileSync(join(paths.home, "memory", "wiki", "notes.md"), "# Notes\n\nwiki memory shared\n");
  for (const query of ["wiki", "memory"]) {
    const matches = service.search(query);
    assert.deepEqual(matches.slice(0, 2).map((match) => match.path), [
      "SOUL.md",
      "memory/wiki/notes.md",
    ], `${query} must not path-boost all wiki lines`);
  }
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

  const reopened = new MemoryService(new MemoryStore(), paths, { maxContextChars: 8000 });
  assert.equal(reopened.status().historyLines, 2);
});

test("index caps follow configured non-pinned section budgets", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-cap-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const service = new MemoryService(store, paths, {
    maxContextChars: 8000,
    sectionBudgets: { memory: 120, wiki: 999 },
  });
  writeFileSync(join(paths.home, "memory", "MEMORY.md"), "m".repeat(121));
  const status = service.status();
  const memoryIndex = status.indexes.find((index) => index.key === "memory");
  assert.equal(memoryIndex.maxChars, 120);
  assert.equal(memoryIndex.withinCap, false);
  assert.equal(status.context.sections.find((section) => section.key === "memory").budget, 120);
  const wikiIndex = status.indexes.find((index) => index.key === "wiki");
  assert.equal(wikiIndex.maxChars, 160, "legacy wiki override stays ignored for the pinned pointer");
  t.after(() => rmSync(home, { recursive: true, force: true }));
});

test("reads and validates the configured memory budget", (t) => {
  const { paths } = fixture(t);
  assert.equal(readMemoryContextBudget(paths), 8000);
  writeFileSync(paths.configFile, JSON.stringify({ version: 1, memory_context_max_chars: 7805 }));
  assert.equal(readMemoryContextBudget(paths), 7805);
  writeFileSync(
    paths.configFile,
    JSON.stringify({
      version: 1,
      memory_context_max_chars: 1000,
      memory_context_section_chars: { identity: 1, user: 1, rules: 1, memory: 1 },
    }),
  );
  assert.equal(readMemoryContextBudget(paths), 1000);
  writeFileSync(
    paths.configFile,
    JSON.stringify({
      version: 1,
      memory_context_max_chars: 1000,
      memory_context_section_chars: { identity: 1000, user: 1, rules: 1, memory: 1 },
    }),
  );
  assert.throws(
    () => readMemoryContextBudget(paths),
    (error) => error.code === "invalid_memory_context_budget"
      && /memory_context_max_chars/.test(error.message)
      && /memory_context_section_chars/.test(error.message)
      && /1308/.test(error.message),
  );
  writeFileSync(
    paths.configFile,
    JSON.stringify({ version: 1, memory_context_max_chars: MIN_MEMORY_CONTEXT_CHARS - 1 }),
  );
  assert.throws(() => readMemoryContextBudget(paths), /positive integer/);
  writeFileSync(paths.configFile, JSON.stringify({ memory_context_max_chars: 0 }));
  assert.throws(() => readMemoryContextBudget(paths), /positive integer/);
  writeFileSync(paths.configFile, "not-json");
  assert.throws(() => readMemoryContextBudget(paths), /not valid JSON/);
});

test("validates the constructor budget", (t) => {
  const { paths, store } = fixture(t);
  assert.throws(() => new MemoryService(store, paths, { maxContextChars: 0 }), /positive integer/);
  assert.throws(
    () => new MemoryService(store, paths, { maxContextChars: MIN_MEMORY_CONTEXT_CHARS - 1 }),
    /positive integer/,
  );
  assert.doesNotThrow(
    () => new MemoryService(store, paths, { maxContextChars: MIN_MEMORY_CONTEXT_CHARS }),
  );
  assert.throws(
    () => new MemoryService(store, paths, { maxContextChars: 8000, sectionBudgets: { memory: 0 } }),
    (error) => error.code === "invalid_memory_context_section_budget",
  );
  assert.throws(
    () => new MemoryService(store, paths, { maxContextChars: 8000, sectionBudgets: { unknown: 10 } }),
    (error) => error.code === "invalid_memory_context_section_budget",
  );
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

function memoryWithTopics(count) {
  const topics = Array.from({ length: count }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  return `# Long-term memory\n\nCore.\n\n## Preferences\n\n- preference\n\n## Topics\n\n${topics.join("\n")}\n`;
}

test("deterministic compactor archives oldest MEMORY.md topics verbatim and is idempotent", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const original = memoryWithTopics(80);
  writeFileSync(memoryFile, original);
  const result = service.compactMemory();
  assert.equal(result.status, "compacted");
  assert.equal(result.changed, true);
  assert.equal(result.locked, false);
  const compacted = readFileSync(memoryFile, "utf8");
  assert.ok(compacted.length <= 3800);
  assert.match(compacted, /## Preferences/);
  assert.match(compacted, /## Topics/);
  assert.match(compacted, /- History: \[archive-index-2026-12-14\]\(wiki\/archive-index-2026-12-14\.md\)/);
  assert.equal((compacted.match(/archive-index-2026-12-14\.md\)/g) ?? []).length, 1);
  const archive = readFileSync(join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md"), "utf8");
  assert.match(archive, /^# Archive index 2026-12-14/);
  assert.match(archive, /- \[topic-79-2026-01-24\]\(wiki\/topic-79\.md\) — detail 79/);
  assert.ok(compacted.includes("- [topic-00-2026-01-01](wiki/topic-0.md) — detail 0"), "newest entries stay in MEMORY.md");
  assert.ok(!archive.includes("topic-0-"), "only the oldest tail entries are archived");
  assert.equal(statSync(memoryFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md")).mode & 0o777, 0o600);
  const firstAfter = readFileSync(memoryFile, "utf8");
  const second = service.compactMemory();
  assert.equal(second.status, "healthy");
  assert.equal(second.changed, false);
  assert.equal(readFileSync(memoryFile, "utf8"), firstAfter);
  assert.equal((readFileSync(memoryFile, "utf8").match(/archive-index-2026-12-14\.md\)/g) ?? []).length, 1);
});

test("deterministic compactor applies the archive rule to over-cap wiki/index.md", (t) => {
  const { paths, service } = fixture(t);
  const indexFile = join(paths.home, "memory", "wiki", "index.md");
  const entries = Array.from({ length: 12 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [page-${String(index).padStart(2, "0")}-2026-01-${day}](page-${index}.md) — ${"detail ".repeat(12)}p${index}`;
  });
  writeFileSync(indexFile, `# Wiki index\n\n${entries.join("\n")}\n`);
  const result = service.compactMemory();
  assert.equal(result.status, "compacted");
  const compacted = readFileSync(indexFile, "utf8");
  assert.ok(compacted.length <= 160);
  assert.equal(compacted, "# Wiki index\n- History: [archive-index-2026-12-14](archive-index-2026-12-14.md)\n");
  const archive = readFileSync(join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md"), "utf8");
  assert.match(archive, /- \[page-11-2026-01-12\]\(page-11\.md\)/);
  writeFileSync(indexFile, `${compacted}${entries.join("\n")}\n`);
  const second = service.compactMemory();
  assert.equal(second.status, "compacted");
  assert.equal(readFileSync(indexFile, "utf8"), compacted, "repeated archive cycles keep no accumulating blank lines");
});

test("seeded MEMORY.md and wiki index compact once grown past their caps", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const indexFile = join(paths.home, "memory", "wiki", "index.md");
  const seededMemory = readFileSync(memoryFile, "utf8");
  assert.match(seededMemory, /^# Long-term memory/);
  assert.match(seededMemory, /## Preferences/);
  assert.match(seededMemory, /## Topics/);
  const seededIndex = readFileSync(indexFile, "utf8");
  assert.match(seededIndex, /^# Wiki index/);
  const topics = Array.from({ length: 80 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  writeFileSync(memoryFile, `${seededMemory}${topics.join("\n")}\n`);
  const pages = Array.from({ length: 12 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [page-${String(index).padStart(2, "0")}-2026-01-${day}](page-${index}.md) — p${index}`;
  });
  writeFileSync(indexFile, `${seededIndex}${pages.join("\n")}\n`);
  const result = service.compactMemory();
  assert.equal(result.status, "compacted");
  assert.deepEqual(result.files.map((file) => file.status), ["compacted", "compacted"]);
  assert.ok(readFileSync(memoryFile, "utf8").length <= 3800);
  assert.ok(readFileSync(indexFile, "utf8").length <= 160);
});

test("deterministic compactor skips unrecognized structure without modifying files", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  writeFileSync(memoryFile, "unstructured memory ".repeat(300));
  const before = readFileSync(memoryFile, "utf8");
  const result = service.compactMemory();
  assert.equal(result.status, "structure_mismatch");
  assert.equal(result.structureMismatch, true);
  assert.equal(result.changed, false);
  assert.equal(readFileSync(memoryFile, "utf8"), before);
  assert.equal(existsSync(join(paths.home, "memory", "wiki", "archive-index-2026-12-14.md")), false);
});

test("deterministic compactor requires the documented index headers", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const indexFile = join(paths.home, "memory", "wiki", "index.md");
  const memory = memoryWithTopics(80).replace("# Long-term memory", "# Memory notes");
  const entries = Array.from({ length: 12 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [page-${String(index).padStart(2, "0")}-2026-01-${day}](page-${index}.md) — p${index}`;
  });
  const index = `# Page index\n\n${entries.join("\n")}\n`;
  writeFileSync(memoryFile, memory);
  writeFileSync(indexFile, index);
  const result = service.compactMemory();
  assert.equal(result.status, "structure_mismatch");
  assert.deepEqual(result.files.map((file) => file.status), ["structure_mismatch", "structure_mismatch"]);
  assert.equal(readFileSync(memoryFile, "utf8"), memory);
  assert.equal(readFileSync(indexFile, "utf8"), index);
});

test("deterministic compactor surfaces lock database failures instead of reporting an active Dream lease", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const original = memoryWithTopics(80);
  writeFileSync(memoryFile, original);
  writeFileSync(paths.databaseFile, "not a sqlite database");
  assert.throws(() => service.compactMemory());
  assert.equal(readFileSync(memoryFile, "utf8"), original);
});

test("deterministic compactor escalates without truncation when Preferences alone exceed cap", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const preferences = Array.from({ length: 120 }, (_, i) => `- pref ${i} ${"p".repeat(30)}`).join("\n");
  const content = `# Long-term memory\n\n## Preferences\n\n${preferences}\n\n## Topics\n\n${Array.from({ length: 3 }, (_, i) => `- [topic-${i}-2026-01-0${i + 1}](wiki/topic-${i}.md)`).join("\n")}\n`;
  writeFileSync(memoryFile, content);
  const result = service.compactMemory();
  assert.equal(result.status, "escalated");
  assert.equal(result.escalated, true);
  const after = readFileSync(memoryFile, "utf8");
  assert.ok(after.includes(preferences), "Preferences must never be blind-truncated");
  assert.ok(after.length > 3800);
  assert.match(after, /## Topics/);
});

test("deterministic compactor never rewrites operator-owned identity files", (t) => {
  const { paths, service } = fixture(t);
  const files = ["SOUL.md", "USER.md", "AGENTS.md"];
  for (const file of files) writeFileSync(join(paths.home, file), "o".repeat(2_000));
  const before = files.map((file) => readFileSync(join(paths.home, file), "utf8"));
  const result = service.compactMemory();
  assert.deepEqual(result.operatorOverBudget, files);
  assert.equal(result.changed, false);
  assert.deepEqual(files.map((file) => readFileSync(join(paths.home, file), "utf8")), before);
});

test("deterministic compactor skips while a Dream lease is active", (t) => {
  const { paths, service } = fixture(t);
  const memoryFile = join(paths.home, "memory", "MEMORY.md");
  const original = memoryWithTopics(80);
  writeFileSync(memoryFile, original);
  const repository = new DreamLockRepository(paths.databaseFile);
  const manager = new DreamLockManager(repository, new SystemProcessLiveness());
  const lease = manager.acquire("active-dream");
  try {
    const result = service.compactMemory();
    assert.equal(result.status, "locked");
    assert.equal(result.locked, true);
    assert.equal(readFileSync(memoryFile, "utf8"), original);
  } finally {
    lease.release();
    manager.close();
  }
  const after = service.compactMemory();
  assert.equal(after.status, "compacted");
  assert.ok(readFileSync(memoryFile, "utf8").length <= 3800);
});
