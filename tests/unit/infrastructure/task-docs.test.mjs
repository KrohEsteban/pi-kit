import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const readme = readFileSync(resolve("README.md"), "utf8");
const commands = readFileSync(resolve("doc/commands.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");

test("docs document the durable task store inventory, lifecycle, routes, retention, and backup", () => {
  assert.match(readme, /\| `tasks\/<task-id>\/` \|/);
  assert.match(readme, /## Durable tasks/);
  assert.match(readme, /~\/?\.pi-kit\/tasks\/<taskId>\/|PI_KIT_HOME\/tasks\/<taskId>\//);
  assert.match(readme, /schema version 1/);
  assert.match(readme, /task_brief_frozen/);
  assert.match(readme, /GET \/v1\/tasks/);
  assert.match(readme, /POST \/v1\/tasks/);
  assert.match(readme, /PATCH \/v1\/tasks\/<id>/);
  for (const tool of ["task_create", "task_list", "task_get", "task_update"]) {
    assert.match(readme, new RegExp(`\\\`${tool}\\\``));
    assert.match(commands, new RegExp(`\\\`${tool}\\\``));
  }
  assert.match(readme, /done.*dropped|dropped.*done/i);
  assert.match(readme, /manual/i);
  assert.match(readme, /retention never touches/i);
  assert.match(readme, /backups.*tasks|tasks.*backups/i);
  assert.match(readme, /task-store/);

  assert.match(commands, /Engine task routes/);
  assert.match(commands, /GET`\/`PATCH \/v1\/tasks\/<id>/);
  assert.match(commands, /task_brief_frozen/);

  assert.match(architecture, /~\/\.pi-kit\/tasks\/\s+durable loop-task store/);
  assert.match(architecture, /## Durable task store/);
  assert.match(architecture, /task\.json/);
  assert.match(architecture, /brief\.md/);
  assert.match(architecture, /task_brief_frozen/);
  assert.match(architecture, /not a retention or prune category/i);
  assert.match(architecture, /task-store/);

  assert.match(runbook, /## Durable tasks/);
  assert.match(runbook, /cat ~\/\.pi-kit\/tasks\/<taskId>\/task\.json/);
  assert.match(runbook, /cat ~\/\.pi-kit\/tasks\/<taskId>\/brief\.md/);
  assert.match(runbook, /setting status to `done` or `dropped`/);
  assert.match(runbook, /manually remove their directories/);
  assert.match(runbook, /archive includes durable tasks|restoring an archive restores them/);
  assert.match(runbook, /task-store/);

  const unreleased = changelog.slice(
    changelog.indexOf("## [Unreleased]"),
    changelog.indexOf("\n## ", changelog.indexOf("## [Unreleased]") + 1),
  );
  assert.match(unreleased, /Durable loop-task store under `PI_KIT_HOME\/tasks\/<taskId>\/`/);
  assert.match(unreleased, /task_create`, `task_list`, `task_get`, and `task_update`/);
  assert.match(unreleased, /task_brief_frozen/);
  assert.match(unreleased, /No new dependencies, database schema, or lockfile changes/);
});
