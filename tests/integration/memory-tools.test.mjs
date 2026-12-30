import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

test("extension registers memory tools and memory status", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-tools-test-"));
  const previous = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  mkdirSync(join(home, "memory", "wiki"), { recursive: true });
  writeFileSync(join(home, "memory", "wiki", "note.md"), "# Note\n\nneedle in wiki\n");

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const commands = new Map();
  const tools = new Map();
  const handlers = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (name, handler) => { handlers.set(name, handler); return () => {}; },
  });

  assert.ok(commands.has("pi-kit"));
  assert.deepEqual(
    [...tools.keys()].sort(),
    ["cron", "developer", "gh_read", "git_read", "list_artifacts", "memory_propose", "memory_search", "notifications_list", "notify", "reviewer", "run_checks", "task_create", "task_delete", "task_get", "task_list", "task_update", "web_fetch", "web_search", "write_artifact"],
  );

  const propose = await tools.get("memory_propose").execute("1", {
    file: "notes/tool.md",
    content: "from extension",
  });
  assert.match(propose.content[0].text, /memory\/staging\/notes\/tool\.md/);

  const search = await tools.get("memory_search").execute("1", { query: "NEEDLE" });
  assert.match(search.content[0].text, /memory\/wiki\/note\.md:3: needle in wiki/);

  await assert.rejects(
    () => tools.get("memory_propose").execute("1", { file: "SOUL.md", content: "bad" }),
    /Identity files cannot be proposed/,
  );
  await assert.rejects(
    () => tools.get("memory_propose").execute("1", { file: "../SOUL.md", content: "bad" }),
    /invalid segments|traverse/,
  );

  let notified = "";
  await commands.get("pi-kit").handler("memory status", {
    ui: { notify: (message) => { notified = message; } },
  });
  const status = JSON.parse(notified);
  assert.equal(status.home, home);
  assert.deepEqual(status.stagingFiles, ["memory/staging/notes/tool.md"]);
  assert.equal(status.context.sections.length, 5);
  assert.equal(status.indexes.length, 2);
  assert.deepEqual(status.indexes.map((index) => index.path).sort(), [
    "memory/MEMORY.md",
    "memory/wiki/index.md",
  ]);
  assert.ok(status.indexes.every((index) => typeof index.withinCap === "boolean" && typeof index.maxChars === "number"));
  assert.equal(status.indexes.find((index) => index.key === "memory").maxChars, 3800);
  assert.equal(status.indexes.find((index) => index.key === "wiki").maxChars, 160);
  assert.equal(status.context.budget, 8000);
  assert.ok(status.context.chars <= status.context.budget);
  assert.doesNotMatch(notified, /from extension/);
});

test("extension blocks protected writes during Dream runs", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-dream-guard-test-"));
  const previousHome = process.env.PI_KIT_HOME;
  const previousDream = process.env.PI_KIT_DREAM_MODE;
  process.env.PI_KIT_HOME = home;
  process.env.PI_KIT_DREAM_MODE = "1";
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousDream === undefined) delete process.env.PI_KIT_DREAM_MODE;
    else process.env.PI_KIT_DREAM_MODE = previousDream;
    rmSync(home, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const handlers = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: () => {},
    on: (name, handler) => { handlers.set(name, handler); return () => {}; },
  });
  const toolCall = handlers.get("tool_call");
  assert.ok(toolCall);
  assert.deepEqual(
    toolCall({ toolName: "write", input: { path: "SOUL.md" } }),
    { block: true, reason: "Dream runs may only modify memory/MEMORY.md and memory/wiki/" },
  );
  assert.deepEqual(
    toolCall({ toolName: "write", input: { path: "memory/staging/dream-report.md" } }),
    { block: true, reason: "Dream runs may only modify memory/MEMORY.md and memory/wiki/" },
  );
  assert.equal(toolCall({ toolName: "edit", input: { path: "memory/wiki/topic.md" } }), undefined);
  assert.equal(toolCall({ toolName: "write", input: { path: "memory/MEMORY.md" } }), undefined);
  assert.deepEqual(toolCall({ toolName: "write", input: { path: "../SOUL.md" } }).block, true);
});

test("extension dispatches /pi-kit dream and --recover-lock and closes per-invocation lock resources", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-extension-dream-test-"));
  const previousHome = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const repositoryModule = await jiti.import(resolve("src/infrastructure/dream-lock-repository.ts"));
  const serviceModule = await jiti.import(resolve("src/application/dream-service.ts"));
  let repositoryCloses = 0;
  let serviceCloses = 0;
  const originalRepositoryClose = repositoryModule.DreamLockRepository.prototype.close;
  const originalServiceClose = serviceModule.DreamService.prototype.close;
  repositoryModule.DreamLockRepository.prototype.close = function () {
    repositoryCloses += 1;
    return originalRepositoryClose.call(this);
  };
  serviceModule.DreamService.prototype.close = function () {
    serviceCloses += 1;
    return originalServiceClose.call(this);
  };
  t.after(() => {
    repositoryModule.DreamLockRepository.prototype.close = originalRepositoryClose;
    serviceModule.DreamService.prototype.close = originalServiceClose;
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  const runCommand = async (args) => {
    const notices = [];
    await commands.get("pi-kit").handler(args, {
      ui: { notify: (message, level) => { notices.push({ message, level }); } },
    });
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.equal(notices[0].level, "info", notices[0].message);
    return JSON.parse(notices[0].message);
  };
  const readLockRow = () => {
    const database = openSqliteDatabase(join(home, "state", "pi-kit.sqlite"));
    try {
      const row = database.prepare("SELECT * FROM dream_locks WHERE id = 1").get();
      return row === undefined ? null : { ...row };
    } finally {
      database.close();
    }
  };

  const first = await runCommand("dream");
  assert.deepEqual(first, { ran: false, processed: 0, cursor: 0 });
  const second = await runCommand("dream");
  assert.deepEqual(second, { ran: false, processed: 0, cursor: 0 });
  assert.equal(serviceCloses, 2, "each /pi-kit dream closes its per-invocation Operations");
  assert.equal(repositoryCloses, 2, "each /pi-kit dream closes its owned lazy lock repository");
  assert.equal(readLockRow(), null, "repeated commands leave no lock row behind");

  const now = Date.now();
  const database = openSqliteDatabase(join(home, "state", "pi-kit.sqlite"));
  try {
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "stale-run",
      hostname(),
      999_999,
      "gone-start",
      null,
      null,
      null,
      null,
      new Date(now).toISOString(),
      new Date(now + 60_000).toISOString(),
    );
  } finally {
    database.close();
  }

  const recovered = await runCommand("dream --recover-lock");
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.owner.runId, "stale-run");
  assert.equal(serviceCloses, 3, "--recover-lock closes its per-invocation Operations");
  assert.equal(repositoryCloses, 3, "--recover-lock closes its owned lazy lock repository");
  assert.equal(readLockRow(), null, "recovery removes the lock row");

  const afterRecovery = await runCommand("dream");
  assert.deepEqual(afterRecovery, { ran: false, processed: 0, cursor: 0 });
  assert.equal(serviceCloses, 4);
  assert.equal(repositoryCloses, 4);
  assert.equal(readLockRow(), null, "the next Dream run is not wedged by a leaked lock connection");
});
