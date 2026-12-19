import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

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
    ["cron", "developer", "memory_propose", "memory_search", "notifications_list", "notify", "reviewer", "web_fetch", "web_search"],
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
