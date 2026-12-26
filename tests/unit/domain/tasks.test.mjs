import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  TASK_STATUSES,
  applyTaskPatch,
  createTaskRecord,
  frozenTaskPatchFields,
  isValidTaskId,
  parseTaskPatch,
  renderTaskBrief,
  taskBriefSha256,
  validateReadyTask,
  validateTaskId,
  validateTaskRecord,
} from "../../../dist/domain/tasks.js";

const ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-26T12:00:00.000Z";

function readyInput() {
  return {
    id: ID,
    title: "Ship durable tasks",
    directory: "/projects/demo",
    origin: { kind: "issue", ref: "#123" },
    objective: "Persist tasks outside chat artifacts.",
    acceptanceCriteria: ["Tasks survive chat deletion.", "Briefs are byte-stable."],
    scope: { in: ["task store"], out: ["web panel"] },
    decisions: ["Store task.json and brief.md together."],
    threatModel: "Symlink escapes must be rejected.",
    verification: ["Run unit tests.", "Run integration tests."],
    deliverable: "Task store and routes.",
  };
}

test("task ids require canonical UUIDs", () => {
  assert.equal(validateTaskId(ID), ID);
  assert.equal(isValidTaskId("a".repeat(8) + "-" + "b".repeat(4) + "-" + "c".repeat(4) + "-" + "d".repeat(4) + "-" + "e".repeat(12)), true);
  for (const invalid of ["", "task-1", "../escape", `${ID}/../x`, null, 42, "11111111-1111-4111-8111-11111111111"]) {
    assert.throws(
      () => validateTaskId(invalid),
      (error) => error.code === "invalid_task_id" && error.httpStatus === 400,
    );
  }
});

test("createTaskRecord starts in draft, validates shape, and normalizes defaults", () => {
  const created = createTaskRecord({
    id: ID,
    title: "Draft",
    directory: "/projects/demo",
  }, { id: ID, now: NOW });
  assert.equal(created.version, 1);
  assert.equal(created.id, ID);
  assert.equal(created.status, "draft");
  assert.deepEqual(created.origin, { kind: "manual" });
  assert.deepEqual(created.acceptanceCriteria, []);
  assert.deepEqual(created.scope, { in: [], out: [] });
  assert.deepEqual(created.decisions, []);
  assert.deepEqual(created.links, {});
  assert.equal(created.parentTaskId, null);
  assert.deepEqual(created.followups, []);
  assert.equal(created.briefSha256, null);
  assert.equal(created.threatModel, "");
  assert.equal(created.deliverable, "");
  assert.equal(created.createdAt, NOW);
  assert.equal(created.updatedAt, NOW);
  assert.equal(validateTaskRecord(created, { id: ID }).id, ID);

  assert.throws(
    () => createTaskRecord({ id: ID, status: "ready" }, { id: ID, now: NOW }),
    (error) => error.code === "invalid_task" && /draft status/.test(error.message),
  );
  assert.throws(
    () => createTaskRecord({ directory: "relative/path" }, { id: ID, now: NOW }),
    (error) => error.code === "invalid_task" && /absolute project path/.test(error.message),
  );
  assert.throws(
    () => createTaskRecord({ unknown: true }, { id: ID, now: NOW }),
    (error) => error.code === "invalid_task" && /unknown field/.test(error.message),
  );
  assert.throws(
    () => createTaskRecord({ scope: { in: ["x"] } }, { id: ID, now: NOW }),
    (error) => error.code === "invalid_task" && /scope must include in and out/.test(error.message),
  );
  for (const status of TASK_STATUSES) {
    if (status === "draft") continue;
    assert.throws(
      () => createTaskRecord({ status }, { id: ID, now: NOW }),
      (error) => error.code === "invalid_task",
    );
  }
});

test("validateReadyTask requires the brief-bearing fields", () => {
  const valid = createTaskRecord(readyInput(), { id: ID, now: NOW });
  assert.doesNotThrow(() => validateReadyTask(valid));

  const missing = createTaskRecord({
    id: ID,
    directory: "/projects/demo",
    title: " ",
    objective: "",
    acceptanceCriteria: [],
    verification: [],
  }, { id: ID, now: NOW });
  assert.throws(
    () => validateReadyTask(missing),
    (error) => (
      error.code === "invalid_task"
      && /title/.test(error.message)
      && /objective/.test(error.message)
      && /acceptance criterion/.test(error.message)
      && /verification/.test(error.message)
    ),
  );
  const noDirectory = createTaskRecord(readyInput(), { id: ID, now: NOW });
  noDirectory.directory = "";
  assert.doesNotThrow(() => validateReadyTask(noDirectory));
});

test("renderTaskBrief is deterministic, hashed, and excludes metadata", () => {
  const task = createTaskRecord(readyInput(), { id: ID, now: NOW });
  const brief = renderTaskBrief(task);
  assert.equal(renderTaskBrief(task), brief);
  assert.match(brief, /^# Ship durable tasks\n/);
  assert.match(brief, /## Objective/);
  assert.match(brief, /Persist tasks outside chat artifacts\./);
  assert.match(brief, /## Acceptance criteria/);
  assert.match(brief, /1\. AC-1: Tasks survive chat deletion\./);
  assert.match(brief, /2\. AC-2: Briefs are byte-stable\./);
  assert.match(brief, /## Scope In\n\n- task store/);
  assert.match(brief, /## Scope Out\n\n- web panel/);
  assert.match(brief, /## Decisions\n\n- Store task\.json and brief\.md together\./);
  assert.match(brief, /## Threat model\n\nSymlink escapes must be rejected\./);
  assert.match(brief, /## Verification\n\n- Run unit tests\.\n- Run integration tests\./);
  assert.match(brief, /## Deliverable\n\nTask store and routes\./);
  assert.equal(brief.includes(ID), false);
  assert.equal(brief.includes(NOW), false);
  assert.equal(brief.includes("issue"), false);
  assert.equal(brief.includes("#123"), false);
  assert.equal(brief.includes("status"), false);
  assert.equal(
    taskBriefSha256(brief),
    createHash("sha256").update(brief, "utf8").digest("hex"),
  );

  const minimal = createTaskRecord({
    title: "Minimal",
    objective: "Objective",
    acceptanceCriteria: ["AC"],
    scope: { in: [], out: [] },
    verification: ["verify"],
  }, { id: ID, now: NOW });
  const minimalBrief = renderTaskBrief(minimal);
  assert.equal(minimalBrief.includes("## Threat model"), false);
  assert.equal(minimalBrief.includes("## Deliverable"), false);
  assert.match(minimalBrief, /## Scope In\n\nNone\./);
  assert.match(minimalBrief, /## Decisions\n\nNone\./);
  assert.equal(renderTaskBrief({ ...minimal, threatModel: "" }), minimalBrief);
});

test("task record validation rejects unknown versions and malformed records with typed errors", () => {
  const valid = createTaskRecord(readyInput(), { id: ID, now: NOW });
  assert.throws(
    () => validateTaskRecord({ ...valid, version: 2 }, { id: ID, path: "/tmp/task.json" }),
    (error) => error.code === "unsupported_task_version" && /\/tmp\/task\.json/.test(error.message),
  );
  for (const bad of [
    null,
    [],
    { ...valid, id: "bad" },
    { ...valid, status: "unknown" },
    { ...valid, directory: "relative" },
    { ...valid, scope: { in: [] } },
    { ...valid, links: { extra: "x" } },
    { ...valid, followups: ["not-a-uuid"] },
    { ...valid, briefSha256: "abc" },
    { ...valid, extra: true },
  ]) {
    assert.throws(
      () => validateTaskRecord(bad, { id: ID, path: "/tmp/task.json" }),
      (error) => error.code === "task_corrupt"
        && error.httpStatus === 500
        && /\/tmp\/task\.json/.test(error.message),
    );
  }
});

test("patch parsing and freeze detection compare only provided fields", () => {
  const current = createTaskRecord(readyInput(), { id: ID, now: NOW });
  const patch = parseTaskPatch({
    title: "Changed",
    status: "in-progress",
    links: { pr: "https://example.test/pr/1" },
    followups: ["22222222-2222-4222-8222-222222222222"],
  });
  assert.deepEqual(frozenTaskPatchFields(current, patch), ["title"]);
  const stable = parseTaskPatch({
    status: "review",
    title: current.title,
    scope: { in: current.scope.in },
    links: { branch: "feature/task" },
  });
  assert.deepEqual(frozenTaskPatchFields(current, stable), []);
  const next = applyTaskPatch(current, stable, "2026-12-26T12:05:00.000Z");
  assert.equal(next.status, "review");
  assert.equal(next.title, current.title);
  assert.deepEqual(next.scope, current.scope);
  assert.deepEqual(next.links, { branch: "feature/task" });
  assert.equal(next.createdAt, current.createdAt);
  assert.equal(next.updatedAt, "2026-12-26T12:05:00.000Z");

  for (const invalid of [
    { id: ID },
    { version: 1 },
    { createdAt: NOW },
    { briefSha256: "a".repeat(64) },
    { status: "unknown" },
    { parentTaskId: "not-a-uuid" },
    { followups: "not-an-array" },
    { links: [] },
  ]) {
    assert.throws(
      () => parseTaskPatch(invalid),
      (error) => error.code === "invalid_task" && error.httpStatus === 400,
    );
  }
});
