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
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  assert.ok(commands.has("pi-kit"));
  assert.deepEqual([...tools.keys()].sort(), ["memory_propose", "memory_search"]);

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
