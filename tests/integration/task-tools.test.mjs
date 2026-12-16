import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("extension edits and splits task drafts and supports local projects", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-task-tools-test-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const localProject = join(root, "local-project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(localProject, { recursive: true });
  writeFileSync(join(home, "projects.json"), JSON.stringify([
    { id: "demo", path: project, repository: "owner/demo" },
    { id: "cumple-aye", path: localProject },
  ]));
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
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  const created = await tools.get("task_create").execute("1", {
    title: "Write worker note",
    brief: "Create worker-note.txt with a short line.",
    project: "demo",
  });
  assert.equal(created.details.task.status, "awaiting_approval");
  assert.equal(created.details.task.kind, "repo_change");
  assert.equal(created.details.task.requiresPublish, true);
  assert.equal(created.details.task.cwd, project);
  assert.match(created.content[0].text, /waiting for operator review/);

  const updated = await tools.get("task_update").execute("1", {
    id: created.details.task.id,
    title: "Write note",
    brief: "Create worker-note.txt with one line.",
  });
  assert.equal(updated.details.task.title, "Write note");

  const split = await tools.get("task_split").execute("1", {
    id: created.details.task.id,
    tasks: [
      { title: "Note A", brief: "First note." },
      { title: "Note B", brief: "Second note." },
    ],
  });
  assert.equal(split.details.parent.status, "superseded");
  assert.equal(split.details.children.length, 2);
  assert.ok(split.details.children.every((child) => child.parentTaskId === created.details.task.id));

  const local = await tools.get("task_create").execute("1", {
    title: "Personal tweak",
    brief: "Change a local script.",
    project: "cumple-aye",
  });
  assert.equal(local.details.task.kind, "local");
  assert.equal(local.details.task.requiresPublish, false);

  const listed = await tools.get("task_list").execute("1", {});
  assert.match(listed.content[0].text, /\[awaiting_approval\] local Personal tweak \(cumple-aye\)/);
  assert.match(listed.content[0].text, /\[superseded\] repo_change Write note \(demo\)/);

  await assert.rejects(
    () => tools.get("task_create").execute("1", { title: "Bad", brief: "Unknown", project: "missing" }),
    /not configured/,
  );
  await assert.rejects(
    () => tools.get("task_create").execute("1", { title: "Bad", brief: "Kind", project: "cumple-aye", kind: "repo_change" }),
    /require a project with a repository/,
  );

  let notified = "";
  await commands.get("pi-kit").handler("task get missing-task", {
    ui: { notify: (message) => { notified = message; } },
  });
  const failure = JSON.parse(notified);
  assert.equal(failure.code, "task_not_found");
  assert.match(failure.message, /Task not found/);
});
