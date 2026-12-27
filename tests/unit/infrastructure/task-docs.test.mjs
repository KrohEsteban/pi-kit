import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  assertDeveloperReplyTemplateContract,
  assertTaskBriefTemplateContract,
} from "../../helpers/agents-doc.mjs";

const readme = readFileSync(resolve("README.md"), "utf8");
const commands = readFileSync(resolve("doc/commands.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const workflow = readFileSync(resolve("doc/workflow-contract.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");

const flat = (content) => content.replace(/\s+/g, " ");

test("docs document the chat-scoped three-state task store, routes, UI, retention, and backup", () => {
  assert.match(readme, /\| `tasks\/<chat-id>\/<task-id>\/` \|/);
  assert.match(readme, /## Durable tasks/);
  assert.match(readme, /PI_KIT_HOME\/tasks\/<chatId>\/<taskId>\//);
  assert.match(readme, /schema version 2/);
  for (const field of [
    "version",
    "id",
    "title",
    "directory",
    "status",
    "objective",
    "acceptanceCriteria",
    "scope",
    "decisions",
    "threatModel",
    "verification",
    "deliverable",
    "links",
    "briefSha256",
    "createdAt",
    "updatedAt",
  ]) {
    assert.ok(readme.includes("`" + field + "`"), `README schema v2 must document field ${field}`);
  }
  assert.match(readme, /task_brief_frozen/);
  assert.match(flat(readme), /`GET`\/`POST`? \/v1\/tasks\/<chatId>/);
  assert.match(flat(readme), /`GET`\/`PATCH`\/`DELETE`? \/v1\/tasks\/<chatId>\/<taskId>/);
  assert.match(flat(readme), /`GET \/api\/tasks\/<chatId>`|`GET\/PATCH\/DELETE \/api\/tasks\/<chatId>\/<taskId>`|GET \/api\/tasks\/<chatId>/);
  for (const tool of ["task_create", "task_list", "task_get", "task_update", "task_delete"]) {
    assert.match(readme, new RegExp(`\`${tool}\``));
    assert.match(commands, new RegExp(`\`${tool}\``));
  }
  assert.match(flat(readme), /`draft` -> `ready` -> `resolved`/);
  assert.match(readme, /delete/i);
  assert.match(readme, /retention never touches/i);
  assert.match(readme, /backups.*tasks|tasks.*backups/i);
  assert.match(readme, /task-store/);
  assert.match(readme, /hot|chat-scoped/i);
  assert.match(readme, /Files \| Tasks|Files \(N\)|Tasks \(M\)/);

  assert.match(commands, /Engine task routes/);
  assert.match(flat(commands), /`GET`\/`POST \/v1\/tasks\/<chatId>`/);
  assert.match(commands, /task_brief_frozen/);
  assert.match(commands, /Chat Tasks panel/);
  assert.match(flat(commands), /GET \/api\/tasks\/<chatId>|GET`\/`PATCH`\/`DELETE \/api\/tasks\/<chatId>\/<taskId>/);
  assert.doesNotMatch(commands, /web\/pages\/tasks\.astro|web\/scripts\/tasks\.ts/);

  assert.match(architecture, /chat-scoped durable loop-task store/);
  assert.match(architecture, /## Durable task store/);
  assert.match(architecture, /task\.json/);
  assert.match(architecture, /brief\.md/);
  assert.match(architecture, /schema version 2/);
  assert.match(architecture, /task_brief_frozen/);
  assert.match(architecture, /not a retention or prune category/i);
  assert.match(architecture, /task-store/);
  assert.match(flat(architecture), /GET`\/`POST \/v1\/tasks\/<chatId>/);
  assert.match(flat(architecture), /GET`\/`PATCH`\/`DELETE \/v1\/tasks\/<chatId>\/<taskId>/);
  assert.match(architecture, /removeChat/);
  assert.match(flat(architecture), /chat Tasks panel/i);

  assert.match(runbook, /## Durable tasks/);
  assert.match(runbook, /cat ~\/\.pi-kit\/tasks\/<chatId>\/<taskId>\/task\.json/);
  assert.match(runbook, /cat ~\/\.pi-kit\/tasks\/<chatId>\/<taskId>\/brief\.md/);
  assert.match(flat(runbook), /`draft` -> `ready` -> `resolved`/);
  assert.match(runbook, /task_delete/);
  assert.match(runbook, /removes the task directory/);
  assert.match(runbook, /deleting a chat\s+removes `tasks\/<chatId>\/`|removes `tasks\/<chatId>\/`/);
  assert.match(runbook, /archive includes durable tasks under `tasks\/<chatId>\/<taskId>\/`|tasks\/<chatId>\/<taskId>\/task\.json/);
  assert.match(runbook, /task-store/);
  assert.match(runbook, /owner read\/write\/searchable/);

  assert.match(workflow, /tasks\/<chatId>\/<taskId>\//);
  assert.match(workflow, /`draft` -> `ready` -> `resolved`/);
  assert.match(workflow, /no parent\/child tasks|Tasks are individual/i);
  assert.match(workflow, /delete/i);

  const unreleased = changelog.slice(
    changelog.indexOf("## [Unreleased]"),
    changelog.indexOf("\n## ", changelog.indexOf("## [Unreleased]") + 1),
  );
  assert.match(unreleased, /chat-scoped, flat, three-state, and deletable/);
  assert.match(unreleased, /schema version 2/);
  assert.match(unreleased, /task_create`, `task_list`, `task_get`, `task_update`, and `task_delete`/);
  assert.match(unreleased, /GET`\/`POST \/v1\/tasks\/<chatId>/);
  assert.match(unreleased, /GET`\/`PATCH`\/`DELETE \/v1\/tasks\/<chatId>\/<taskId>/);
  assert.match(unreleased, /Chats panel|chat Tasks panel/i);
  assert.match(unreleased, /Files \| Tasks/);
  assert.match(unreleased, /No new dependencies, database schema, or lockfile changes/);

  for (const [label, content] of [
    ["README.md", readme],
    ["doc/commands.md", commands],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["doc/workflow-contract.md", workflow],
  ]) {
    assert.doesNotMatch(flat(content), /parentTaskId|followups|chatIds|in-progress|child tasks|split sub-task|with `origin`|or origin|`origin` field/i, `${label} must not keep stale v1 task fields/statuses/wording`);
  }
});

test("contract: canonical task brief template and developer reply template cover the chat-scoped task model", () => {
  const agents = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  const developer = readFileSync(resolve("roles/developer.md"), "utf8");
  const reviewer = readFileSync(resolve("roles/reviewer.md"), "utf8");
  const createPr = readFileSync(resolve("skills/create-pr/SKILL.md"), "utf8");
  const codeReview = readFileSync(resolve("skills/code-review/SKILL.md"), "utf8");
  const batch = readFileSync(resolve("prompts/pi-kit-batch.md"), "utf8");

  assertTaskBriefTemplateContract(agents, { label: "roles/AGENTS.md" });
  assertDeveloperReplyTemplateContract(developer, { label: "roles/developer.md" });
  assert.match(flat(createPr), /canonical task brief template in `roles\/AGENTS\.md`/i);
  assert.match(flat(batch), /canonical task-brief template defined in `roles\/AGENTS\.md`/i);
  for (const [label, content] of [
    ["roles/AGENTS.md", agents],
    ["roles/reviewer.md", reviewer],
    ["skills/create-pr/SKILL.md", createPr],
    ["skills/code-review/SKILL.md", codeReview],
    ["prompts/pi-kit-batch.md", batch],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /independent tasks/i, `${label} must describe splits as independent tasks`);
    assert.match(normalized, /follow-up issue when the project uses issues/i, `${label} must record Follow-ups as issues/PR comments`);
    assert.doesNotMatch(normalized, /parentTaskId|followups|chatIds|in-progress|child tasks|split sub-task|with `origin`|or origin|`origin` field/i, `${label} must not keep stale v1 task fields/statuses/wording`);
    assert.doesNotMatch(normalized, /child task in the loop-task store/i, `${label} must not create child tasks`);
  }
  assert.match(flat(agents), /chat-scoped/i);
  assert.match(flat(agents), /`draft` -> `ready` -> `resolved`/);
  assert.match(flat(agents), /resolved` is terminal/i);
  assert.match(flat(agents), /task_delete/);
  assert.match(flat(batch), /current chat's loop-task store/i);
  assert.match(flat(batch), /`draft` -> `ready` -> `resolved`/);
  assert.match(flat(batch), /`links` \(`issueUrl`, `pr`, `branch`\)/);
  assert.match(flat(batch), /task_delete/);
  assert.match(flat(batch), /skipped tasks/i);
  assert.match(flat(batch), /no blocked status/i);
  assert.match(flat(batch), /independent tasks/i);
  assert.match(flat(createPr), /`draft` -> `ready` -> `resolved`/);
  assert.match(flat(createPr), /`resolved` after merge|mark the task `resolved`/i);
  assert.match(flat(createPr), /task_delete/);
});
