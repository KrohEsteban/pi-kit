import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("extension creates and lists task proposals without running them", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-task-tools-test-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, "projects.json"), JSON.stringify([{ id: "demo", path: project, repository: "owner/demo" }]));
  const previous = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  const created = await tools.get("task_create").execute("1", {
    title: "Write worker note",
    brief: "Create worker-note.txt with a short line.",
    project: "demo",
  });
  assert.equal(created.details.task.status, "awaiting_approval");
  assert.equal(created.details.task.cwd, project);
  assert.match(created.content[0].text, /waiting for operator approval/);

  const listed = await tools.get("task_list").execute("1", {});
  assert.match(listed.content[0].text, /\[awaiting_approval\] Write worker note \(demo\)/);

  await assert.rejects(
    () => tools.get("task_create").execute("1", { title: "Bad", brief: "Unknown", project: "missing" }),
    /not configured/,
  );
});
