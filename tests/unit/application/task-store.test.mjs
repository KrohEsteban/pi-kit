import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskStore } from "../../../dist/application/task-store.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = "2026-12-26T12:00:00.000Z";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-task-store-"));
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true, mode: 0o700 });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: join(root, "user-home") });
  ensureRuntimeConfig(paths);
  let current = NOW;
  const store = new TaskStore(paths, {
    now: () => {
      const value = new Date(current);
      current = new Date(Date.parse(current) + 1_000).toISOString();
      return value;
    },
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, outside, paths, store };
}

function completeInput(overrides = {}) {
  return {
    title: "Durable task",
    directory: "/projects/demo",
    origin: { kind: "issue", ref: "#12" },
    objective: "Persist tasks safely.",
    acceptanceCriteria: ["Task survives chat deletion."],
    scope: { in: ["task store"], out: ["web panel"] },
    decisions: ["Use task.json and brief.md."],
    verification: ["Run unit tests."],
    ...overrides,
  };
}

test("create, read, list, and update use private modes and sorted deterministic listing", (t) => {
  const { home, paths, store } = fixture(t);
  assert.equal(paths.tasksDirectory, join(home, "tasks"));
  assert.equal(statSync(paths.tasksDirectory).mode & 0o777, 0o700);

  const second = store.create({ id: ID_B, ...completeInput({ title: "Second" }) });
  assert.equal(second.status, "draft");
  const first = store.create({ id: ID_A, ...completeInput({ title: "First" }) });
  assert.equal(first.id, ID_A);
  const directory = join(home, "tasks", ID_A);
  const taskFile = join(directory, "task.json");
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(taskFile).mode & 0o777, 0o600);
  assert.equal(existsSync(join(directory, "brief.md")), false);

  const stored = JSON.parse(readFileSync(taskFile, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.id, ID_A);
  assert.equal(stored.status, "draft");
  assert.equal(stored.briefSha256, null);
  assert.equal(store.get(ID_A).title, "First");
  assert.equal(store.get(ID_A).id, ID_A);
  assert.deepEqual(store.readWithBrief(ID_A), { task: first, brief: null });
  assert.equal(store.pathFor(ID_A), taskFile);
  assert.deepEqual(store.list().map((task) => task.id), [ID_A, ID_B]);

  assert.throws(
    () => store.create({ id: ID_A, ...completeInput() }),
    (error) => error.code === "task_exists" && error.httpStatus === 409,
  );
  assert.throws(
    () => store.get(ID_C),
    (error) => error.code === "task_not_found" && error.httpStatus === 404,
  );
});

test("draft edits are allowed, ready validates and freezes brief fields, and status/link/followup updates stay mutable", (t) => {
  const { home, store } = fixture(t);
  const task = store.create({
    id: ID_A,
    title: "Draft title",
    directory: "/projects/demo",
  });
  assert.equal(task.status, "draft");
  const edited = store.update(ID_A, {
    title: "Ready title",
    objective: "Deliver the contract.",
    acceptanceCriteria: ["AC one", "AC two"],
    scope: { in: ["inside"], out: ["outside"] },
    decisions: ["Decision one"],
    threatModel: "Symlinks are blocked.",
    deliverable: "A task store.",
  });
  assert.equal(edited.status, "draft");
  assert.equal(edited.title, "Ready title");
  assert.throws(
    () => store.update(ID_A, { status: "ready" }),
    (error) => error.code === "invalid_task" && /verification/.test(error.message),
  );
  assert.equal(store.get(ID_A).status, "draft");

  const withVerification = store.update(ID_A, { verification: ["Run tests", "Run checks"] });
  assert.equal(withVerification.status, "draft");
  const ready = store.update(ID_A, { status: "ready" });
  assert.equal(ready.status, "ready");
  assert.match(ready.briefSha256 ?? "", /^[0-9a-f]{64}$/);

  const directory = join(home, "tasks", ID_A);
  const briefPath = join(directory, "brief.md");
  const taskPath = join(directory, "task.json");
  assert.equal(statSync(briefPath).mode & 0o777, 0o600);
  assert.equal(statSync(taskPath).mode & 0o777, 0o600);
  const brief = readFileSync(briefPath, "utf8");
  assert.equal(store.readBrief(ID_A), brief);
  const detail = store.readWithBrief(ID_A);
  assert.equal(detail.brief, brief);
  assert.equal(detail.task.briefSha256, ready.briefSha256);
  assert.match(brief, /^# Ready title\n/);
  assert.match(brief, /## Objective\n\nDeliver the contract\./);
  assert.match(brief, /1\. AC-1: AC one\n2\. AC-2: AC two/);
  assert.match(brief, /## Threat model\n\nSymlinks are blocked\./);
  assert.match(brief, /## Deliverable\n\nA task store\./);
  assert.equal(brief.includes(ID_A), false);
  assert.equal(brief.includes(ready.createdAt), false);
  assert.equal(brief.includes("issue"), false);

  for (const patch of [
    { title: "Changed after freeze" },
    { objective: "Changed" },
    { acceptanceCriteria: ["Changed"] },
    { scope: { in: ["changed"] } },
    { decisions: ["changed"] },
    { threatModel: "changed" },
    { verification: ["changed"] },
    { deliverable: "changed" },
    { directory: "/projects/other" },
    { origin: { kind: "issue", ref: "#updated" } },
  ]) {
    assert.throws(
      () => store.update(ID_A, patch),
      (error) => error.code === "task_brief_frozen" && error.httpStatus === 409,
      JSON.stringify(patch),
    );
  }

  const child = store.create({ id: ID_B, ...completeInput({ title: "Child" }) });
  const linked = store.update(ID_A, {
    status: "in-progress",
    links: { pr: "https://example.test/pr/1", branch: "feature/task", issueUrl: "https://example.test/issues/1", chatIds: ["chat-1"] },
    parentTaskId: ID_C,
    followups: [child.id],
  });
  assert.equal(linked.status, "in-progress");
  assert.deepEqual(linked.links, {
    pr: "https://example.test/pr/1",
    branch: "feature/task",
    issueUrl: "https://example.test/issues/1",
    chatIds: ["chat-1"],
  });
  assert.equal(linked.parentTaskId, ID_C);
  assert.deepEqual(linked.followups, [ID_B]);
  assert.equal(linked.briefSha256, ready.briefSha256);
  assert.equal(readFileSync(briefPath, "utf8"), brief);
  assert.equal(store.readBrief(ID_A), brief);

  for (const status of ["review", "blocked", "done", "dropped"]) {
    assert.equal(store.update(ID_A, { status }).status, status);
  }
  assert.throws(
    () => store.update(ID_A, { status: "draft" }),
    (error) => error.code === "invalid_task_transition" && error.httpStatus === 409,
  );

  const droppedDraft = store.create({ id: ID_C, ...completeInput({ title: "Drop me" }) });
  assert.equal(droppedDraft.status, "draft");
  const dropped = store.update(ID_C, { status: "dropped" });
  assert.equal(dropped.status, "dropped");
  assert.equal(existsSync(join(home, "tasks", ID_C, "brief.md")), false);
  assert.throws(
    () => store.update(ID_C, { title: "Frozen after drop" }),
    (error) => error.code === "task_brief_frozen",
  );
});

test("rejects traversal, invalid ids, and symlink escapes", (t) => {
  const { home, outside, paths, store } = fixture(t);
  for (const invalid of ["../escape", "bad", `${ID_A}/../x`, "", "%2e%2e"]) {
    assert.throws(
      () => store.get(invalid),
      (error) => error.code === "invalid_task_id" && error.httpStatus === 400,
    );
    assert.throws(
      () => store.update(invalid, { title: "x" }),
      (error) => error.code === "invalid_task_id",
    );
    assert.throws(
      () => store.create({ id: invalid }),
      (error) => error.code === "invalid_task_id",
    );
  }

  const outsideTask = join(outside, "task.json");
  writeFileSync(outsideTask, JSON.stringify({
    version: 1,
    id: ID_A,
    title: "outside",
    directory: "/outside",
    origin: { kind: "manual" },
    status: "draft",
    objective: "",
    acceptanceCriteria: [],
    scope: { in: [], out: [] },
    decisions: [],
    threatModel: "",
    verification: [],
    deliverable: "",
    links: {},
    parentTaskId: null,
    followups: [],
    briefSha256: null,
    createdAt: NOW,
    updatedAt: NOW,
  }));
  const symlinkDirectory = join(paths.tasksDirectory, ID_A);
  symlinkSync(outside, symlinkDirectory);
  assert.deepEqual(store.list(), []);
  assert.throws(
    () => store.get(ID_A),
    (error) => error.code === "task_store_unavailable" && error.httpStatus === 500,
  );
  assert.throws(
    () => store.create({ id: ID_A, ...completeInput() }),
    (error) => error.code === "task_store_unavailable",
  );
  assert.equal(JSON.parse(readFileSync(outsideTask, "utf8")).title, "outside");

  const real = store.create({ id: ID_B, ...completeInput() });
  assert.equal(real.id, ID_B);
  const taskPath = join(paths.tasksDirectory, ID_B, "task.json");
  rmSync(taskPath);
  symlinkSync(outsideTask, taskPath);
  assert.throws(
    () => store.get(ID_B),
    (error) => error.code === "task_store_unavailable",
  );
  assert.equal(store.readBrief(ID_B), null);

  rmSync(symlinkDirectory);
  const outsideBrief = join(outside, "brief.md");
  writeFileSync(outsideBrief, "outside brief\n");
  const readyTask = store.create({ id: ID_C, ...completeInput() });
  store.update(ID_C, { status: "ready" });
  const briefPath = join(paths.tasksDirectory, ID_C, "brief.md");
  rmSync(briefPath);
  symlinkSync(outsideBrief, briefPath);
  assert.equal(store.get(ID_C).id, readyTask.id);
  assert.throws(
    () => store.readBrief(ID_C),
    (error) => error.code === "task_store_unavailable",
  );

  const linkedRoot = new TaskStore({ tasksDirectory: join(outside, "tasks-link") });
  symlinkSync(outside, join(outside, "tasks-link"));
  assert.deepEqual(linkedRoot.list(), []);
  assert.throws(
    () => linkedRoot.create(completeInput()),
    (error) => error.code === "task_store_unavailable",
  );
  assert.throws(
    () => linkedRoot.get(ID_A),
    (error) => error.code === "task_store_unavailable",
  );
  assert.equal(existsSync(join(home, "tasks", ID_A, "task.json")), false);
});

test("rejects corrupt JSON and unknown schema versions with typed errors including the path", (t) => {
  const { paths, store } = fixture(t);
  const task = store.create({ id: ID_A, ...completeInput() });
  const taskPath = join(paths.tasksDirectory, ID_A, "task.json");
  writeFileSync(taskPath, "{ not json");
  for (const action of [
    () => store.get(ID_A),
    () => store.list(),
  ]) {
    assert.throws(
      action,
      (error) => error.code === "task_corrupt"
        && error.httpStatus === 500
        && error.message.includes(taskPath),
    );
  }
  writeFileSync(taskPath, JSON.stringify({ ...task, version: 2 }, null, 2));
  assert.throws(
    () => store.get(ID_A),
    (error) => error.code === "unsupported_task_version" && error.message.includes(taskPath),
  );
  writeFileSync(taskPath, JSON.stringify({ ...task, id: ID_B }, null, 2));
  assert.throws(
    () => store.get(ID_A),
    (error) => error.code === "task_corrupt" && /does not match directory/.test(error.message),
  );
});
