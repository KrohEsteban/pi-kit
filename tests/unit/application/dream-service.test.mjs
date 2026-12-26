import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDreamWriteAllowed } from "../../../dist/application/dream-guard.js";
import { DreamService } from "../../../dist/application/dream-service.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import { DreamLockRepository } from "../../../dist/infrastructure/dream-lock-repository.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { loadRoleRegistry } from "../../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

const NOW = () => new Date("2026-12-14T12:00:00.000Z");
const DREAM_ROLE = loadRoleRegistry(process.cwd()).get("dream");
const DREAM_TOOLS = DREAM_ROLE.tools.join(",");

class FakeChildRunner {
  calls = [];
  outcome = {
    status: "completed",
    output: "dream summary",
    stderr: "",
    exitCode: 0,
    error: null,
    failureReason: null,
  };
  throwError = null;

  async run(request) {
    this.calls.push(request);
    request.onProgress?.({
      kind: "start",
      message: "dream started",
      elapsedMs: 0,
      lastActivityAt: NOW().toISOString(),
      currentTool: null,
      lastAssistantText: "",
      lastThinking: "",
      filesTouched: [],
    });
    if (this.throwError !== null) {
      request.meta.status = "failed";
      request.meta.error = this.throwError.message;
      throw this.throwError;
    }
    const outcome = { ...this.outcome };
    if (outcome.status === "completed" && request.postRun !== undefined) {
      try {
        await request.postRun({ output: outcome.output, meta: request.meta, request });
      } catch (error) {
        outcome.status = "failed";
        outcome.failureReason = "post_run";
        outcome.error = error.message;
      }
    }
    request.meta.status = outcome.status;
    request.meta.exitCode = outcome.status === "completed" ? 0 : outcome.exitCode;
    request.meta.error = outcome.status === "completed" ? null : outcome.error;
    request.meta.supervision = outcome.supervision ?? request.meta.supervision ?? [];
    request.meta.finishedAt = NOW().toISOString();
    return {
      status: outcome.status,
      output: outcome.output,
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      error: outcome.error,
      failureReason: outcome.failureReason,
      startedAt: request.meta.startedAt,
      finishedAt: request.meta.finishedAt,
      supervision: [],
    };
  }
}

function stagingFiles(paths) {
  const directory = join(paths.memoryDirectory, "staging");
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

function runDirectories(paths) {
  return existsSync(paths.agentRunsDirectory) ? readdirSync(paths.agentRunsDirectory) : [];
}

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, {
    maxContextChars: 8000,
    now: NOW,
    ...(options.sectionBudgets === undefined ? {} : { sectionBudgets: options.sectionBudgets }),
  });
  const runner = new FakeChildRunner();
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
    ...(options.progressIntervalMs === undefined ? {} : { progressIntervalMs: options.progressIntervalMs }),
    ...(options.notifications === undefined ? {} : { notifications: options.notifications }),
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, memory, runner, dream };
}

test("consolidates pending history once, advances the cursor, and passes the shared runner request", async (t) => {
  const { paths, runner, memory, dream } = fixture(t, { progressIntervalMs: 500 });
  memory.appendHistory("chat-1", "user", "first");
  memory.appendHistory("chat-1", "assistant", "second");
  memory.appendHistory("chat-1", "user", "third");
  const progress = [];
  const result = await dream.run((event) => progress.push(event));
  assert.deepEqual(result, { ran: true, processed: 3, cursor: 3, output: "dream summary" });
  assert.equal(progress.length, 1);
  assert.equal(progress[0].message, "dream started");
  assert.equal(readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), "3\n");

  const runs = runDirectories(paths);
  assert.equal(runs.length, 1);
  const runDirectory = join(paths.agentRunsDirectory, runs[0]);
  assert.equal(statSync(runDirectory).mode & 0o777, 0o700);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), false, "derived slice is removed after success");

  assert.equal(runner.calls.length, 1);
  const request = runner.calls[0];
  assert.equal(request.role, "dream");
  assert.equal(request.label, "dream");
  assert.equal(request.artifactDirectory, runDirectory);
  assert.equal(request.tools, DREAM_TOOLS);
  assert.equal(request.tools, "read,write,edit,grep,find,ls,memory_search");
  assert.equal(request.cwd, paths.home);
  assert.equal(request.extraEnv.PI_KIT_DREAM_MODE, "1");
  assert.equal(request.timeoutMs, 15 * 60_000);
  assert.equal(request.requireOutput, false);
  assert.deepEqual(request.outputArtifactFiles, ["output.md", "report.md"]);
  assert.equal(request.progressIntervalMs, 500);
  assert.equal(request.workspace, undefined, "Dream must not enable git drift supervision");
  assert.equal(request.driftSupervision, false);
  assert.deepEqual(request.supervision, {
    stallTimeoutMs: 300_000,
    stallAbortMultiplier: 2,
    maxChangedFiles: 0,
    driftGraceMs: 120_000,
    driftHardMaxChangedFiles: 0,
  });
  assert.ok(request.extensionPath.endsWith("extensions/index.ts"));
  assert.ok(request.systemPromptPaths[0].endsWith("roles/dream.md"));
  assert.ok(request.systemPromptPaths[1].endsWith("memory/context.md"));
  assert.match(
    request.prompt,
    new RegExp(`Consolidate 3 pending memory history entries from agent-runs/${runs[0]}/slice\\.jsonl`),
  );
  assert.ok(!request.prompt.includes("memory/staging/dream-report.md"));

  const meta = request.meta;
  assert.equal(meta.status, "completed");
  assert.equal(meta.processed, 3);
  assert.equal(meta.proposals, 0);
  assert.equal(meta.cursorBefore, 0);
  assert.equal(meta.cursorAfter, 3);
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.error, null);
  assert.equal(meta.slice, `agent-runs/${runs[0]}/slice.jsonl`);
  assert.equal(meta.sliceRemoved, true);
  assert.equal(meta.report, `agent-runs/${runs[0]}/report.md`);
  assert.deepEqual(stagingFiles(paths), [], "Dream writes nothing under memory/staging");

  const second = await dream.run();
  assert.deepEqual(second, { ran: false, processed: 0, cursor: 3 });
  assert.equal(runner.calls.length, 1);
  assert.equal(runDirectories(paths).length, 1, "a no-op Dream run writes no artifacts");
});

test("maps Dream timeout and stalled outcomes to typed errors and keeps supervision metadata", async (t) => {
  const { paths, runner, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  memory.propose("pending.md", "pending idea\n");

  runner.outcome = {
    status: "timed_out",
    output: "partial dream",
    stderr: "",
    exitCode: null,
    error: "timed out after 100ms",
    failureReason: "timeout",
  };
  await assert.rejects(
    () => dream.run(),
    (error) => error.code === "dream_timeout" && /timed out/.test(error.message),
  );

  runner.outcome = {
    status: "failed",
    output: "partial stalled dream",
    stderr: "",
    exitCode: null,
    error: "dream stalled: no child RPC activity",
    failureReason: "stalled",
    supervision: [
      { kind: "stall_warning", at: "2026-12-14T12:00:00.000Z", detail: "warning", inactiveMs: 300 },
      { kind: "stall_abort", at: "2026-12-14T12:00:01.000Z", detail: "abort", inactiveMs: 600 },
    ],
  };
  await assert.rejects(
    () => dream.run(),
    (error) => error.code === "dream_stalled" && /stalled/.test(error.message),
  );
  const failedRequest = runner.calls.at(-1);
  assert.equal(failedRequest.meta.supervision.length, 2);
  assert.equal(failedRequest.meta.supervision[1].kind, "stall_abort");
  assert.equal(failedRequest.meta.status, "failed");
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
  assert.deepEqual(stagingFiles(paths), ["pending.md"]);
  assert.equal(existsSync(join(paths.memoryDirectory, "archive")), false);
});

test("rejects invalid progress intervals at construction before side effects", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000, now: NOW });
  const runner = new FakeChildRunner();
  memory.appendHistory("chat-1", "user", "first");
  memory.propose("pending.md", "pending idea\n");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e308, 2_147_483_648]) {
    assert.throws(
      () => new DreamService(memory, store, paths, runner, process.cwd(), {
        timeoutMs: 15 * 60_000,
        now: NOW,
        progressIntervalMs: invalid,
      }),
      (error) => error.code === "invalid_delegation_progress_interval",
    );
  }
  assert.deepEqual(runDirectories(paths), [], "invalid construction must not create run artifacts");
  assert.equal(runner.calls.length, 0);
  assert.deepEqual(stagingFiles(paths), ["pending.md"]);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
});

test("consolidates staging proposals without history and archives them", async (t) => {
  const { paths, runner, memory, dream } = fixture(t);
  memory.propose("notes/idea.md", "durable idea\n");
  const result = await dream.run();
  assert.deepEqual(result, { ran: true, processed: 0, cursor: 0, output: "dream summary" });
  const request = runner.calls[0];
  assert.match(request.prompt, /memory\/staging\/notes\/idea\.md/);
  assert.equal(existsSync(join(paths.memoryDirectory, "staging", "notes", "idea.md")), false);
  const archives = readdirSync(join(paths.memoryDirectory, "archive"));
  assert.equal(archives.length, 1);
  assert.ok(archives[0].startsWith("staging-"));
  assert.equal(
    readFileSync(join(paths.memoryDirectory, "archive", archives[0], "notes", "idea.md"), "utf8"),
    "durable idea\n",
  );
  const runs = runDirectories(paths);
  assert.equal(runs.length, 1);
  assert.equal(request.meta.processed, 0);
  assert.equal(request.meta.proposals, 1);
  assert.equal(request.meta.slice, null);
  assert.equal(request.meta.sliceRemoved, false);
  assert.deepEqual(stagingFiles(paths), []);
  assert.deepEqual(await dream.run(), { ran: false, processed: 0, cursor: 0 });
  assert.equal(runner.calls.length, 1);
  assert.equal(runDirectories(paths).length, 1);
});

test("keeps the cursor, slice, and staging proposals on a failed run, then removes the slice on retry success", async (t) => {
  const { paths, runner, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  memory.propose("pending.md", "pending idea\n");
  runner.outcome = {
    status: "failed",
    output: "partial report",
    stderr: "boom",
    exitCode: 1,
    error: "boom",
    failureReason: "exit",
  };
  await assert.rejects(() => dream.run(), /boom/);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);

  const failedRuns = runDirectories(paths);
  assert.equal(failedRuns.length, 1);
  const failedRequest = runner.calls[0];
  const failedDirectory = join(paths.agentRunsDirectory, failedRuns[0]);
  assert.equal(statSync(failedDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(join(failedDirectory, "slice.jsonl")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(failedDirectory, "slice.jsonl"), "utf8").trim(), JSON.stringify({
    timestamp: "2026-12-14T12:00:00.000Z",
    chat_id: "chat-1",
    role: "user",
    text: "first",
  }));
  assert.equal(failedRequest.meta.status, "failed");
  assert.equal(failedRequest.meta.exitCode, 1);
  assert.equal(failedRequest.meta.error, "boom");
  assert.equal(failedRequest.meta.cursorAfter, null);
  assert.equal(failedRequest.meta.sliceRemoved, false);
  assert.deepEqual(stagingFiles(paths), ["pending.md"], "failed run leaves staging proposals untouched");
  assert.equal(existsSync(join(paths.memoryDirectory, "archive")), false, "failed run archives nothing");

  memory.appendHistory("chat-1", "assistant", "second");
  runner.outcome = {
    status: "completed",
    output: "ok",
    stderr: "",
    exitCode: 0,
    error: null,
    failureReason: null,
  };
  const result = await dream.run();
  assert.deepEqual(result, { ran: true, processed: 2, cursor: 2, output: "ok" });
  const runs = runDirectories(paths);
  assert.equal(runs.length, 2);
  const completedRun = runs.find((run) => run !== failedRuns[0]);
  assert.ok(completedRun);
  const completedDirectory = join(paths.agentRunsDirectory, completedRun);
  assert.equal(existsSync(join(completedDirectory, "slice.jsonl")), false);
  const completedRequest = runner.calls[1];
  assert.equal(completedRequest.meta.status, "completed");
  assert.equal(completedRequest.meta.cursorBefore, 0);
  assert.equal(completedRequest.meta.cursorAfter, 2);
  assert.equal(completedRequest.meta.sliceRemoved, true);
  assert.equal(existsSync(join(failedDirectory, "slice.jsonl")), true, "the failed run keeps its slice");
  assert.deepEqual(stagingFiles(paths), [], "successful retry archives the proposal");
  const archives = readdirSync(join(paths.memoryDirectory, "archive"));
  assert.equal(archives.length, 1);
  assert.ok(existsSync(join(paths.memoryDirectory, "archive", archives[0], "pending.md")));
});

test("records failed meta and keeps the slice when the Dream runner throws", async (t) => {
  const { paths, memory, runner, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  memory.propose("pending.md", "pending idea\n");
  runner.throwError = new Error("spawn failed");
  await assert.rejects(() => dream.run(), /spawn failed/);
  const runs = runDirectories(paths);
  assert.equal(runs.length, 1);
  const runDirectory = join(paths.agentRunsDirectory, runs[0]);
  assert.equal(statSync(runDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(join(runDirectory, "slice.jsonl")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runDirectory, "meta.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(runDirectory, "slice.jsonl")), true);
  const meta = JSON.parse(readFileSync(join(runDirectory, "meta.json"), "utf8"));
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, null);
  assert.equal(meta.error, "spawn failed");
  assert.equal(meta.sliceRemoved, false);
  assert.deepEqual(stagingFiles(paths), ["pending.md"], "staging proposals stay untouched when the runner throws");
  assert.equal(existsSync(join(paths.memoryDirectory, "archive")), false);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
});

test("records failed meta when a post-child completion step throws", async (t) => {
  const { paths, memory, runner } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  memory.propose("pending.md", "pending idea\n");
  let refreshes = 0;
  const brokenMemory = {
    refreshContext() {
      refreshes += 1;
      if (refreshes >= 2) throw new Error("context refresh failed");
    },
    seed() {},
  };
  const dream = new DreamService(
    brokenMemory,
    new MemoryStore(),
    paths,
    runner,
    process.cwd(),
    { timeoutMs: 15 * 60_000, now: NOW },
  );
  await assert.rejects(() => dream.run(), /context refresh failed/);
  const runs = runDirectories(paths);
  assert.equal(runs.length, 1);
  const request = runner.calls[0];
  const meta = request.meta;
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.error, "context refresh failed");
  assert.equal(meta.finishedAt, "2026-12-14T12:00:00.000Z");
  assert.equal(meta.cursorAfter, null);
  assert.equal(meta.sliceRemoved, false);
  assert.equal(existsSync(join(paths.agentRunsDirectory, runs[0], "slice.jsonl")), true);
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
  assert.deepEqual(stagingFiles(paths), ["pending.md"]);
  assert.equal(existsSync(join(paths.memoryDirectory, "archive")), false);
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
    async run(request) {
      const marker = this.mode === "fail" ? "failed-run-marker" : "successful-run-marker";
      writeFileSync(memoryFile, `# Long-term memory\n\n${marker}\n`);
      if (this.mode === "fail") {
        request.meta.status = "failed";
        request.meta.exitCode = 1;
        request.meta.error = "boom";
        return {
          status: "failed",
          output: "",
          stderr: "boom",
          exitCode: 1,
          error: "boom",
          failureReason: "exit",
          startedAt: NOW().toISOString(),
          finishedAt: NOW().toISOString(),
          supervision: [],
        };
      }
      await request.postRun?.({ output: "ok", meta: request.meta, request });
      request.meta.status = "completed";
      return {
        status: "completed",
        output: "ok",
        stderr: "",
        exitCode: 0,
        error: null,
        failureReason: null,
        startedAt: NOW().toISOString(),
        finishedAt: NOW().toISOString(),
        supervision: [],
      };
    },
  };
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
  });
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

test("publishes exactly one bounded outcome notification per Dream run from success through failure", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { memory, runner, dream } = fixture(t, { notifications });
  memory.appendHistory("chat-1", "user", "first");

  runner.outcome = {
    status: "completed",
    output: "ok",
    stderr: "",
    exitCode: 0,
    error: null,
    failureReason: null,
    supervision: [
      { kind: "stall_warning", at: "2026-12-14T12:00:00.000Z", detail: "slow", inactiveMs: 300 },
    ],
  };
  const progress = [];
  assert.equal((await dream.run((event) => progress.push(event))).ran, true);
  assert.equal(progress.length, 1);
  assert.equal(published.length, 1);
  assert.equal(published[0].level, "info");
  assert.equal(published[0].source, "dream");
  assert.equal(published[0].title, "Dream completed");
  assert.equal(published[0].ref, "/operations");
  assert.equal(published[0].dedupeKey, `dream:${runner.calls[0].meta.id}:outcome`);
  assert.match(published[0].body, /Ran: true/);
  assert.match(published[0].body, /Processed: 1/);
  assert.match(published[0].body, /Cursor: 1/);

  assert.deepEqual(await dream.run(), { ran: false, processed: 0, cursor: 1 });
  assert.equal(published.length, 2);
  assert.equal(published[1].title, "Dream did not run");
  assert.equal(published[1].level, "info");
  assert.equal(published[1].ref, "/operations");
  assert.match(published[1].dedupeKey, /^dream:.+:outcome$/);
  assert.match(published[1].body, /Ran: false/);

  memory.appendHistory("chat-1", "assistant", "second");
  runner.outcome = {
    status: "failed",
    output: "",
    stderr: "boom",
    exitCode: 1,
    error: "boom",
    failureReason: "exit",
  };
  await assert.rejects(
    () => dream.run(),
    (error) => error.code === "dream_failed" && /boom/.test(error.message),
  );
  assert.equal(published.length, 3);
  assert.equal(published[2].level, "error");
  assert.equal(published[2].source, "dream");
  assert.equal(published[2].title, "Dream run failed");
  assert.equal(published[2].ref, "/operations");
  assert.equal(published[2].dedupeKey, `dream:${runner.calls.at(-1).meta.id}:outcome`);
  assert.match(published[2].body, /boom/);
  assert.match(published[2].body, new RegExp(`agent-runs/${runner.calls.at(-1).meta.id}`));

  runner.outcome = {
    status: "timed_out",
    output: "",
    stderr: "",
    exitCode: null,
    error: "timed out",
    failureReason: "timeout",
  };
  await assert.rejects(() => dream.run(), (error) => error.code === "dream_timeout");
  assert.equal(published.length, 4);
  assert.equal(published[3].title, "Dream run timed out");
  assert.equal(published[3].level, "error");
  assert.equal(published[3].ref, "/operations");
  assert.equal(published[3].dedupeKey, `dream:${runner.calls.at(-1).meta.id}:outcome`);

  runner.outcome = {
    status: "failed",
    output: "",
    stderr: "",
    exitCode: null,
    error: "dream stalled",
    failureReason: "stalled",
    supervision: [
      { kind: "stall_warning", at: "2026-12-14T12:00:00.000Z", detail: "warning", inactiveMs: 300 },
      { kind: "stall_abort", at: "2026-12-14T12:00:01.000Z", detail: "abort", inactiveMs: 600 },
    ],
  };
  await assert.rejects(() => dream.run(), (error) => error.code === "dream_stalled");
  assert.equal(published.length, 5);
  assert.equal(published[4].title, "Dream run stalled");
  assert.match(published[4].body, /dream stalled/);
  assert.equal(published[4].ref, "/operations");
  assert.equal(published[4].dedupeKey, `dream:${runner.calls.at(-1).meta.id}:outcome`);
});

test("publishes a warning notification for cancelled Dream outcomes", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { memory, runner, dream } = fixture(t, { notifications });
  memory.appendHistory("chat-1", "user", "first");
  runner.outcome = {
    status: "cancelled",
    output: "",
    stderr: "",
    exitCode: null,
    error: "Delegated run cancelled",
    failureReason: "cancelled",
  };
  await assert.rejects(
    () => dream.run(),
    (error) => error.code === "dream_failed" && /cancelled/.test(error.message),
  );
  assert.equal(published.length, 1);
  assert.equal(published[0].level, "warning");
  assert.equal(published[0].title, "Dream run cancelled");
  assert.equal(published[0].ref, "/operations");
  assert.equal(published[0].dedupeKey, `dream:${runner.calls.at(-1).meta.id}:outcome`);
  assert.match(published[0].body, /Delegated run cancelled/);
});

test("publishes a sanitized failure notification for post-run errors", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { paths, memory, runner } = fixture(t, { notifications });
  memory.appendHistory("chat-1", "user", "first");
  let refreshes = 0;
  const brokenMemory = {
    refreshContext() {
      refreshes += 1;
      if (refreshes >= 2) throw new Error("context refresh failed TOKEN=secret-value");
    },
    seed() {},
  };
  const broken = new DreamService(
    brokenMemory,
    new MemoryStore(),
    paths,
    runner,
    process.cwd(),
    { timeoutMs: 15 * 60_000, now: NOW, notifications },
  );
  await assert.rejects(() => broken.run(), /context refresh failed/);
  assert.equal(published.length, 1);
  assert.equal(published[0].level, "error");
  assert.equal(published[0].title, "Dream run failed");
  assert.equal(published[0].ref, "/operations");
  assert.equal(published[0].dedupeKey, `dream:${runner.calls.at(-1).meta.id}:outcome`);
  assert.match(published[0].body, /context refresh failed/);
  assert.match(published[0].body, /agent-runs\//);
  assert.ok(!published[0].body.includes("secret-value"));
});

test("logs notification publish failures and preserves Dream results and typed errors", async (t) => {
  const notifications = {
    publish() {
      throw new Error("notification store offline");
    },
  };
  const { memory, runner, dream } = fixture(t, { notifications });
  memory.appendHistory("chat-1", "user", "first");
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(result.output, "dream summary");
  assert.ok(logs.some((line) => line.includes("notification_publish_failed")));
  assert.ok(logs.some((line) => line.includes("notification store offline")));

  memory.appendHistory("chat-1", "assistant", "second");
  runner.outcome = {
    status: "failed",
    output: "",
    stderr: "boom",
    exitCode: 1,
    error: "boom",
    failureReason: "exit",
  };
  await assert.rejects(
    () => dream.run(),
    (error) => error.code === "dream_failed" && /boom/.test(error.message),
  );
  assert.equal(logs.filter((line) => line.includes("notification_publish_failed")).length, 2);
});

test("allows only memory targets during Dream writes", () => {
  const home = "/tmp/pi-kit-home";
  assert.equal(isDreamWriteAllowed("memory/MEMORY.md", home), true);
  assert.equal(isDreamWriteAllowed("@memory/wiki/topic.md", home), true);
  assert.equal(isDreamWriteAllowed("/tmp/pi-kit-home/memory/wiki/page.md", home), true);

  for (const blocked of [
    "SOUL.md",
    "USER.md",
    "AGENTS.md",
    ".env",
    "config.json",
    "agent-runs/meta.json",
    "memory/staging/dream-report.md",
    "memory/staging/notes/idea.md",
    "memory/other.md",
    "memory/MEMORY.md.bak",
    "memory/wiki/../SOUL.md",
    "@@memory/MEMORY.md",
    "@@memory/wiki/topic.md",
    "@",
    "@SOUL.md",
    "../SOUL.md",
    "/etc/passwd",
    "",
  ]) {
    assert.equal(isDreamWriteAllowed(blocked, home), false, `expected blocked: ${blocked}`);
  }
});

test("forwards an abort signal to the shared child runner", async (t) => {
  const { runner, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  const controller = new AbortController();
  await dream.run(undefined, { signal: controller.signal });
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].signal, controller.signal);
});

function readDreamLock(paths) {
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
    return row === undefined ? null : { ...row };
  } finally {
    database.close();
  }
}

class DeferredRunner {
  calls = [];
  resolveOutcome = null;
  rejectRun = null;

  run(request) {
    this.calls.push(request);
    return new Promise((resolvePromise, rejectPromise) => {
      this.resolveOutcome = resolvePromise;
      this.rejectRun = rejectPromise;
    });
  }
}

test("holds the shared Dream lease across two services and releases after completion", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-lock-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000, now: NOW });
  memory.appendHistory("chat-1", "user", "first");
  const runner = new DeferredRunner();
  const first = new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
  });
  const secondRunner = new FakeChildRunner();
  const second = new DreamService(memory, store, paths, secondRunner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
  });

  const running = first.run();
  assert.equal(runner.calls.length, 1, "Dream started its child while holding the lease");
  const request = runner.calls[0];
  const held = readDreamLock(paths);
  assert.equal(held.run_id, request.runId);
  assert.equal(held.owner_host, hostname());
  assert.equal(held.owner_pid, process.pid);
  assert.equal(held.expires_at, new Date(NOW().getTime() + 15 * 60_000 + 60_000).toISOString());

  request.onSpawn?.(process.pid);
  const withChild = readDreamLock(paths);
  assert.equal(withChild.child_pid, process.pid);
  assert.equal(typeof withChild.child_starttime, "string");

  const beforeConflict = runDirectories(paths);
  await assert.rejects(
    () => second.run(),
    (error) => error.code === "dream_running" && error.httpStatus === 409,
  );
  assert.deepEqual(runDirectories(paths), beforeConflict, "lock conflict creates no run artifacts");
  assert.throws(() => readFileSync(join(paths.memoryDirectory, ".dream_cursor"), "utf8"), /ENOENT/);
  assert.equal(secondRunner.calls.length, 0, "lock conflict never spawns a child");
  assert.equal(readDreamLock(paths).run_id, request.runId);

  await request.postRun?.({ output: "ok", meta: request.meta, request });
  request.meta.status = "completed";
  request.meta.exitCode = 0;
  request.meta.finishedAt = NOW().toISOString();
  runner.resolveOutcome({
    status: "completed",
    output: "ok",
    stderr: "",
    exitCode: 0,
    error: null,
    failureReason: null,
    startedAt: NOW().toISOString(),
    finishedAt: NOW().toISOString(),
    supervision: [],
  });
  const result = await running;
  assert.deepEqual(result, { ran: true, processed: 1, cursor: 1, output: "ok" });
  assert.equal(readDreamLock(paths), null, "lease is released after completion");

  const noop = await second.run();
  assert.deepEqual(noop, { ran: false, processed: 0, cursor: 1 });
  assert.equal(readDreamLock(paths), null, "lease is released after a no-op");
});

test("releases the Dream lease after success, no-op, failure, timeout, stall, cancellation, and post-run errors", async (t) => {
  const cases = [
    {
      name: "success",
      pending: true,
      async exercise(fixture) {
        assert.equal((await fixture.dream.run()).ran, true);
      },
    },
    {
      name: "no-op",
      pending: false,
      async exercise(fixture) {
        assert.deepEqual(await fixture.dream.run(), { ran: false, processed: 0, cursor: 0 });
      },
    },
    {
      name: "failure",
      pending: true,
      async exercise(fixture) {
        fixture.runner.throwError = new Error("runner failed");
        await assert.rejects(() => fixture.dream.run(), /runner failed/);
      },
    },
    {
      name: "timeout",
      pending: true,
      async exercise(fixture) {
        fixture.runner.outcome = {
          status: "timed_out",
          output: "",
          stderr: "",
          exitCode: null,
          error: "timed out",
          failureReason: "timeout",
        };
        await assert.rejects(() => fixture.dream.run(), (error) => error.code === "dream_timeout");
      },
    },
    {
      name: "stall",
      pending: true,
      async exercise(fixture) {
        fixture.runner.outcome = {
          status: "failed",
          output: "",
          stderr: "",
          exitCode: null,
          error: "dream stalled",
          failureReason: "stalled",
        };
        await assert.rejects(() => fixture.dream.run(), (error) => error.code === "dream_stalled");
      },
    },
    {
      name: "cancellation",
      pending: true,
      async exercise(fixture) {
        fixture.runner.outcome = {
          status: "cancelled",
          output: "",
          stderr: "",
          exitCode: null,
          error: "cancelled",
          failureReason: "cancelled",
        };
        await assert.rejects(() => fixture.dream.run(), (error) => error.code === "dream_failed");
      },
    },
    {
      name: "post-run error",
      pending: true,
      async exercise(fixture) {
        let refreshes = 0;
        const brokenMemory = {
          refreshContext() {
            refreshes += 1;
            if (refreshes >= 2) throw new Error("context refresh failed");
          },
          seed() {},
        };
        const broken = new DreamService(
          brokenMemory,
          new MemoryStore(),
          fixture.paths,
          fixture.runner,
          process.cwd(),
          { timeoutMs: 15 * 60_000, now: NOW },
        );
        await assert.rejects(() => broken.run(), /context refresh failed/);
      },
    },
  ];

  for (const testCase of cases) {
    const fixture = fixtureFor(t);
    if (testCase.pending) fixture.memory.appendHistory("chat-1", "user", testCase.name);
    await testCase.exercise(fixture);
    assert.equal(readDreamLock(fixture.paths), null, `${testCase.name} must release the Dream lease`);
  }
});

function fixtureFor(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-release-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000, now: NOW });
  const runner = new FakeChildRunner();
  const dream = new DreamService(memory, store, paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, store, memory, runner, dream };
}

test("closes the owned lazy Dream lock repository on close/dispose but leaves an injected manager open", async (t) => {
  const closes = [];
  const originalClose = DreamLockRepository.prototype.close;
  DreamLockRepository.prototype.close = function () {
    closes.push(this);
    return originalClose.call(this);
  };
  t.after(() => { DreamLockRepository.prototype.close = originalClose; });

  const { paths, memory, runner, dream } = fixture(t);
  const unused = fixture(t).dream;
  unused.close();
  assert.equal(closes.length, 0, "an unopened lazy repository has nothing to close");

  memory.appendHistory("chat-1", "user", "first");
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(closes.length, 0, "the lazy repository stays open across runs");

  dream.close();
  assert.equal(closes.length, 1, "close releases the owned lazy repository connection");
  dream.close();
  dream.dispose();
  assert.equal(closes.length, 1, "close/dispose are idempotent");
  assert.throws(
    () => dream.acquireLease("after-close"),
    (error) => error.code === "dream_service_closed",
  );
  assert.equal(runner.calls.length, 1);

  let injectedClosed = 0;
  const providedLease = {
    runId: "injected-run",
    recordChild() { return false; },
    release() {},
    close() {},
  };
  const injectedManager = {
    acquire() { return providedLease; },
    recover() { return { recovered: false, owner: null }; },
    close() { injectedClosed += 1; },
  };
  const injected = new DreamService(memory, new MemoryStore(), paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
    lockManager: injectedManager,
  });
  assert.equal(injected.acquireLease("injected-run"), providedLease);
  injected.close();
  injected.dispose();
  assert.equal(injectedClosed, 0, "an injected/shared lock manager is owned by its caller");
  assert.equal(closes.length, 1, "closing an injected-manager service never closes a repository it did not create");
});

test("retries transient lease release failures during run and cleans up an unreleased lease on close", async (t) => {
  const originalRelease = DreamLockRepository.prototype.release;
  let releaseFailures = 0;
  let releaseCalls = 0;
  DreamLockRepository.prototype.release = function (runId) {
    releaseCalls += 1;
    if (releaseFailures > 0) {
      releaseFailures -= 1;
      throw new Error("SQLITE_BUSY: database is locked");
    }
    return originalRelease.call(this, runId);
  };
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => {
    DreamLockRepository.prototype.release = originalRelease;
    console.error = originalError;
  });

  const { paths, memory, dream } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  releaseFailures = 1;
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(releaseCalls, 2, "a transient delete failure is retried during run release");
  assert.equal(readDreamLock(paths), null, "transient release failure does not wedge the lease");

  releaseFailures = 3;
  releaseCalls = 0;
  const noop = await dream.run();
  assert.deepEqual(noop, { ran: false, processed: 0, cursor: 1 });
  assert.equal(releaseCalls, 3, "run release retries are bounded");
  assert.ok(readDreamLock(paths) !== null, "exhausted release leaves the lease for close cleanup");
  assert.ok(logs.some((line) => line.includes("dream_lock_release_failed")));

  releaseCalls = 0;
  dream.close();
  assert.equal(releaseCalls, 1, "service close retries the manager's unreleased lease");
  assert.equal(readDreamLock(paths), null, "service close removes the owner's lease");
  dream.close();
  assert.equal(releaseCalls, 1, "service close stays idempotent");
});

test("logs Dream child lease callback failures without failing the run", async (t) => {
  const { paths, memory, runner } = fixture(t);
  memory.appendHistory("chat-1", "user", "first");
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const failingLease = {
    runId: "lease-1",
    recordChild() { throw new Error("lease write failed"); },
    release() {},
    close() {},
  };
  const lockManager = {
    acquire() { return failingLease; },
    recover() { return { recovered: false, owner: null }; },
  };
  const originalRun = runner.run.bind(runner);
  runner.run = async (request) => {
    request.onSpawn?.(process.pid);
    return originalRun(request);
  };
  const dream = new DreamService(memory, new MemoryStore(), paths, runner, process.cwd(), {
    timeoutMs: 15 * 60_000,
    now: NOW,
    lockManager,
  });
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.ok(logs.some((line) => line.includes("dream_lock_child_record_failed")));
  assert.ok(logs.some((line) => line.includes("lease write failed")));
});

function validMemoryIndex(topicCount) {
  const topics = Array.from({ length: topicCount }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  return `# Long-term memory\n\nCore.\n\n## Preferences\n\n- preference\n\n## Topics\n\n${topics.join("\n")}\n`;
}

test("pendingCount and Dream skip condition trigger a maintenance run for over-cap memory and compact afterward", async (t) => {
  const { paths, memory, runner, dream } = fixture(t);
  const memoryFile = join(paths.memoryDirectory, "MEMORY.md");
  writeFileSync(memoryFile, validMemoryIndex(100));
  assert.equal(dream.pendingCount(), 1, "over-cap memory counts as pending Dream maintenance");
  const result = await dream.run();
  assert.deepEqual(result, { ran: true, processed: 0, cursor: 0, output: "dream summary" });
  assert.equal(runner.calls.length, 1);
  assert.match(runner.calls[0].prompt, /Run a memory maintenance pass/);
  assert.match(runner.calls[0].prompt, /Current memory overflow:/);
  assert.match(runner.calls[0].prompt, /Must compact memory\/MEMORY\.md/);
  assert.match(runner.calls[0].prompt, /finish with every index within cap; engine blocks writes above cap/);
  assert.ok(readFileSync(memoryFile, "utf8").length <= 3800, "post-run compactor brought MEMORY.md within cap");
  assert.ok(existsSync(join(paths.memoryDirectory, "wiki", "archive-index-2026-12-14.md")));
  assert.equal(dream.pendingCount(), 0);
  assert.equal(readDreamLock(paths), null, "lease is released after maintenance");
});

test("Dream prompt reports effective configured caps instead of defaults", async (t) => {
  const { paths, runner, dream } = fixture(t, { sectionBudgets: { memory: 1_000 } });
  const memoryFile = join(paths.memoryDirectory, "MEMORY.md");
  writeFileSync(memoryFile, validMemoryIndex(30));
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.match(runner.calls[0].prompt, /memory\/MEMORY\.md 1000 characters/);
  assert.match(runner.calls[0].prompt, /memory\/wiki\/index\.md 160 characters/);
  assert.doesNotMatch(runner.calls[0].prompt, /memory\/MEMORY\.md 3800 characters/);
  assert.match(runner.calls[0].prompt, /Index memory\/MEMORY\.md: \d+\/1000 chars over cap/);
});

test("pendingCount includes over-cap wiki index and Dream triggers maintenance for it", async (t) => {
  const { paths, memory, runner, dream } = fixture(t);
  const entries = Array.from({ length: 12 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [page-${String(index).padStart(2, "0")}-2026-01-${day}](page-${index}.md) — p${index}`;
  });
  writeFileSync(join(paths.memoryDirectory, "wiki", "index.md"), `# Wiki index\n\n${entries.join("\n")}\n`);
  assert.equal(memory.healthSummary().healthy, true, "wiki index over cap is hygiene advisory, not context unhealthy");
  assert.equal(dream.pendingCount(), 1);
  const result = await dream.run();
  assert.equal(result.ran, true);
  assert.equal(runner.calls.length, 1);
  assert.match(runner.calls[0].prompt, /Index memory\/wiki\/index\.md: \d+\/160 chars over cap/);
  assert.ok(readFileSync(join(paths.memoryDirectory, "wiki", "index.md"), "utf8").length <= 160);
});

test("Dream publishes one escalation notification when memory remains unhealthy after its run", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { paths, memory, dream } = fixture(t, { notifications });
  const memoryFile = join(paths.memoryDirectory, "MEMORY.md");
  const malformed = "unstructured memory ".repeat(300);
  writeFileSync(memoryFile, malformed);
  assert.equal(dream.pendingCount(), 1);
  const result = await dream.run();
  assert.equal(result.ran, true);
  const memoryNotifications = published.filter((item) => item.source === "memory");
  assert.equal(memoryNotifications.length, 1, "exactly one escalation notification per Dream run");
  assert.equal(memoryNotifications[0].level, "warning");
  assert.equal(memoryNotifications[0].ref, "/operations");
  assert.match(memoryNotifications[0].body, /Escalation:/);
  assert.match(memoryNotifications[0].body, /Compaction skipped for memory\/MEMORY\.md/);
  assert.match(memoryNotifications[0].dedupeKey, /^memory:health:[0-9a-f]{24}:dream-/);
  assert.equal(readFileSync(memoryFile, "utf8"), malformed, "malformed structure is not guessed or truncated");
});

test("Dream wiki-only over-cap structure mismatch publishes a skipped maintenance warning, not context unhealthy", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { paths, memory, dream } = fixture(t, { notifications });
  const indexFile = join(paths.memoryDirectory, "wiki", "index.md");
  const malformed = `# Wiki index\n\n${"- malformed wiki entry\n".repeat(10)}`;
  writeFileSync(indexFile, malformed);
  assert.equal(memory.healthSummary().healthy, true, "wiki index over cap is a hygiene advisory");
  assert.equal(dream.pendingCount(), 1);
  const result = await dream.run();
  assert.equal(result.ran, true);
  const memoryNotifications = published.filter((item) => item.source === "memory");
  assert.equal(memoryNotifications.length, 1);
  assert.equal(memoryNotifications[0].title, "Memory compaction skipped");
  assert.match(memoryNotifications[0].body, /Index memory\/wiki\/index\.md: \d+\/160 chars over cap \(hygiene advisory\)/);
  assert.match(memoryNotifications[0].body, /Compaction skipped for memory\/wiki\/index\.md/);
  assert.equal(readFileSync(indexFile, "utf8"), malformed);
});

test("Dream wiki-only over-cap escalation publishes an escalated maintenance warning, not context unhealthy", async (t) => {
  const published = [];
  const notifications = {
    publish(input) {
      published.push(input);
      return {
        ...input,
        id: `note-${published.length}`,
        createdAt: NOW().toISOString(),
        ref: input.ref ?? null,
        readAt: null,
      };
    },
  };
  const { paths, memory, dream } = fixture(t, { notifications });
  const indexFile = join(paths.memoryDirectory, "wiki", "index.md");
  const content = `# Wiki index\n\n${"note ".repeat(60)}\n`;
  writeFileSync(indexFile, content);
  assert.equal(memory.healthSummary().healthy, true, "wiki index over cap is a hygiene advisory");
  assert.equal(dream.pendingCount(), 1);
  const result = await dream.run();
  assert.equal(result.ran, true);
  const memoryNotifications = published.filter((item) => item.source === "memory");
  assert.equal(memoryNotifications.length, 1);
  assert.equal(memoryNotifications[0].title, "Memory compaction escalated");
  assert.match(memoryNotifications[0].body, /Index memory\/wiki\/index\.md: \d+\/160 chars over cap \(hygiene advisory\)/);
  assert.match(memoryNotifications[0].body, /Compaction escalated for memory\/wiki\/index\.md/);
  assert.equal(readFileSync(indexFile, "utf8"), content);
});
