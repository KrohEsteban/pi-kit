import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDreamWriteAllowed } from "../../../dist/application/dream-guard.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import { DreamService } from "../../../dist/application/dream-service.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "dream summary\n", stderr: "" };

  async run(command, args, timeoutMs, options) {
    this.calls.push({ command, args, timeoutMs, options });
    return this.result;
  }
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, 8000, () => new Date("2026-12-14T12:00:00.000Z"));
  const runner = new FakeRunner();
  const dream = new DreamService(
    memory,
    store,
    paths,
    runner,
    process.cwd(),
    15 * 60_000,
    () => new Date("2026-12-14T12:00:00.000Z"),
  );
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, memory, runner, dream };
}

test("consolidates pending history once and advances the cursor", async (t) => {
  const { home, paths, runner, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  memory.appendHistory("chat-1", "assistant", "second");
  memory.appendHistory("chat-1", "user", "third");
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(result.processed, 3);
  assert.equal(result.cursor, 3);
  assert.equal(result.output, "dream summary");
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), "3\n");

  const slice = readFileSync(join(home, "memory", "staging", "dream-slice.jsonl"), "utf8").trim().split("\n");
  assert.equal(slice.length, 3);
  assert.deepEqual(slice.map((line) => JSON.parse(line).text), ["first", "second", "third"]);

  assert.equal(runner.calls.length, 1);
  const call = runner.calls[0];
  assert.equal(call.command, "pi");
  assert.equal(call.options.cwd, paths.home);
  assert.equal(call.options.env.PI_KIT_DREAM_MODE, "1");
  assert.ok(call.args.includes("--print"));
  assert.ok(call.args.includes("--no-session"));
  assert.ok(call.args.includes("--no-extensions"));
  const extensionIndex = call.args.indexOf("--extension");
  assert.ok(call.args[extensionIndex + 1].endsWith("extensions/index.ts"));
  const toolsIndex = call.args.indexOf("--tools");
  assert.equal(call.args[toolsIndex + 1], "read,write,edit,grep,find,ls,memory_search");
  assert.ok(call.args.some((arg) => arg.endsWith("roles/dream.md")));
  assert.ok(call.args.some((arg) => arg.endsWith("memory/context.md")));
  const separator = call.args.indexOf("--");
  assert.match(call.args[separator + 1], /Consolidate 3 pending memory history entries/);
  assert.equal(result.output, "dream summary");

  const second = await dream.run();
  assert.deepEqual(second, { ran: false, processed: 0, cursor: 3 });
  assert.equal(runner.calls.length, 1);
});

test("consolidates staging proposals without history and archives them", async (t) => {
  const { paths, runner, memory, dream } = fixture(t);
  memory.propose("notes/idea.md", "durable idea\n");
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(result.processed, 0);
  assert.equal(result.cursor, 0);
  const prompt = runner.calls[0].args[runner.calls[0].args.indexOf("--") + 1];
  assert.match(prompt, /memory\/staging\/notes\/idea\.md/);
  assert.equal(existsSync(join(paths.memoryDirectory, "staging", "notes", "idea.md")), false);
  const archives = readdirSync(join(paths.memoryDirectory, "archive"));
  assert.equal(archives.length, 1);
  assert.ok(archives[0].startsWith("staging-"));
  assert.equal(
    readFileSync(join(paths.memoryDirectory, "archive", archives[0], "notes", "idea.md"), "utf8"),
    "durable idea\n",
  );
  assert.deepEqual(await dream.run(), { ran: false, processed: 0, cursor: 0 });
  assert.equal(runner.calls.length, 1);
});

test("keeps the cursor unchanged when the Dream process fails", async (t) => {
  const { paths, runner, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  runner.result = { code: 1, stdout: "", stderr: "boom\n" };
  await assert.rejects(() => dream.run(), /boom/);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);

  memory.appendHistory("chat-1", "assistant", "second");
  runner.result = { code: 0, stdout: "ok\n", stderr: "" };
  const result = await dream.run();
  assert.equal(result.processed, 2);
  assert.equal(result.cursor, 2);
});

test("refreshes context after a successful Dream run and leaves it intact on failure", async (t) => {
  const { paths, store, memory } = fixture(t);
  memory.appendHistory("chat-1", "user", "remember the needle");
  const contextFile = join(paths.memoryDirectory, "context.md");
  const memoryFile = join(paths.memoryDirectory, "MEMORY.md");
  memory.refreshContext();
  const before = readFileSync(contextFile, "utf8");
  assert.doesNotMatch(before, /dreamed-fact/);

  const runner = {
    mode: "fail",
    async run() {
      const marker = this.mode === "fail" ? "failed-run-marker" : "successful-run-marker";
      writeFileSync(memoryFile, `# Long-term memory\n\n${marker}\n`);
      return this.mode === "fail"
        ? { code: 1, stdout: "", stderr: "boom\n" }
        : { code: 0, stdout: "ok\n", stderr: "" };
    },
  };
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), 15 * 60_000);
  await assert.rejects(() => dream.run(), /boom/);
  const failedContext = readFileSync(contextFile, "utf8");
  assert.equal(failedContext, before);
  assert.doesNotMatch(failedContext, /failed-run-marker/);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);

  runner.mode = "success";
  const result = await dream.run();
  assert.equal(result.ran, true);
  const after = readFileSync(contextFile, "utf8");
  assert.match(after, /successful-run-marker/);
  assert.doesNotMatch(after, /failed-run-marker/);
  assert.match(after, /<memory_context>/);
  assert.ok(after.length <= 8000);
  assert.equal(statSync(contextFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), "1\n");
});

test("rejects malformed history and invalid cursors", async (t) => {
  const { paths, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "valid");
  writeFileSync(join(paths.memoryDirectory, ".dream_cursor"), "not-a-number\n");
  assert.throws(() => dream.pendingCount(), /non-negative integer/);

  writeFileSync(join(paths.memoryDirectory, ".dream_cursor"), "99\n");
  assert.throws(() => dream.pendingCount(), /ahead of history/);

  writeFileSync(join(paths.memoryDirectory, ".dream_cursor"), "0\n");
  writeFileSync(join(paths.memoryDirectory, "history.jsonl"), "not json\n");
  await assert.rejects(() => dream.run(), /not valid JSON/);
});

test("allows only memory targets during Dream writes", () => {
  const home = "/tmp/pi-kit-home";
  assert.equal(isDreamWriteAllowed("memory/MEMORY.md", home), true);
  assert.equal(isDreamWriteAllowed("@memory/wiki/topic.md", home), true);
  assert.equal(isDreamWriteAllowed("memory/staging/dream-report.md", home), true);
  assert.equal(isDreamWriteAllowed("/tmp/pi-kit-home/memory/wiki/page.md", home), true);

  for (const blocked of [
    "SOUL.md",
    "USER.md",
    "AGENTS.md",
    ".env",
    "config.json",
    "agent-runs/meta.json",
    "memory/other.md",
    "memory/MEMORY.md.bak",
    "memory/wiki/../SOUL.md",
    "../SOUL.md",
    "/etc/passwd",
    "",
  ]) {
    assert.equal(isDreamWriteAllowed(blocked, home), false, `expected blocked: ${blocked}`);
  }
});
