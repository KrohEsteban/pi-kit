import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskStore } from "../../../dist/application/task-store.js";
import { serializeTaskRecord } from "../../../dist/domain/tasks.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

const CHAT_A = "chat-a";
const CHAT_B = "chat-b";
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
    objective: "Persist tasks safely.",
    acceptanceCriteria: ["Task survives reload."],
    scope: { in: ["task store"], out: ["web panel"] },
    decisions: ["Use task.json and brief.md."],
    verification: ["Run unit tests."],
    ...overrides,
  };
}

function v2Record(overrides = {}) {
  return {
    version: 2,
    id: ID_A,
    title: "Outside task",
    directory: "/outside",
    status: "draft",
    objective: "",
    acceptanceCriteria: [],
    scope: { in: [], out: [] },
    decisions: [],
    threatModel: "",
    verification: [],
    deliverable: "",
    links: {},
    briefSha256: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

test("create, read, list, and update are chat-scoped with private modes and deterministic listing", (t) => {
  const { home, paths, store } = fixture(t);
  assert.equal(paths.tasksDirectory, join(home, "tasks"));
  assert.equal(statSync(paths.tasksDirectory).mode & 0o777, 0o700);

  const second = store.create(CHAT_A, { id: ID_B, ...completeInput({ title: "Second" }) });
  assert.equal(second.status, "draft");
  const first = store.create(CHAT_A, { id: ID_A, ...completeInput({ title: "First" }) });
  assert.equal(first.id, ID_A);
  const otherChat = store.create(CHAT_B, { id: ID_C, ...completeInput({ title: "Other chat" }) });
  assert.equal(otherChat.id, ID_C);

  const chatDirectory = join(home, "tasks", CHAT_A);
  const directory = join(chatDirectory, ID_A);
  const taskFile = join(directory, "task.json");
  assert.equal(statSync(join(home, "tasks")).mode & 0o777, 0o700);
  assert.equal(statSync(chatDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(taskFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "tasks", CHAT_B, ID_C, "task.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(directory, "brief.md")), false);

  const stored = JSON.parse(readFileSync(taskFile, "utf8"));
  assert.equal(stored.version, 2);
  assert.equal(stored.id, ID_A);
  assert.equal(stored.status, "draft");
  assert.equal(stored.briefSha256, null);
  assert.equal("origin" in stored, false);
  assert.equal("parentTaskId" in stored, false);
  assert.equal("followups" in stored, false);
  assert.equal(store.get(CHAT_A, ID_A).title, "First");
  assert.equal(store.get(CHAT_B, ID_C).title, "Other chat");
  assert.deepEqual(store.list(CHAT_A).map((task) => task.id), [ID_A, ID_B]);
  assert.deepEqual(store.list(CHAT_B).map((task) => task.id), [ID_C]);
  assert.deepEqual(store.list("chat-empty"), []);
  assert.equal(store.pathFor(CHAT_A, ID_A), taskFile);
  const detail = store.readWithBrief(CHAT_A, ID_A);
  assert.equal(detail.brief, null);
  assert.match(detail.preview, /^# First\n/);
  assert.match(detail.preview, /## Objective/);

  assert.throws(
    () => store.create(CHAT_A, { id: ID_A, ...completeInput() }),
    (error) => error.code === "task_exists" && error.httpStatus === 409,
  );
  assert.throws(
    () => store.get(CHAT_A, ID_C),
    (error) => error.code === "task_not_found" && error.httpStatus === 404,
  );
  assert.throws(
    () => store.get(CHAT_A, "not-a-uuid"),
    (error) => error.code === "invalid_task_id" && error.httpStatus === 400,
  );
  for (const invalidChat of ["../escape", "bad/chat", ".hidden", "", "chat id", "a%2Fb"]) {
    assert.throws(
      () => store.list(invalidChat),
      (error) => error.code === "invalid_chat_id" && error.httpStatus === 400,
      invalidChat,
    );
    assert.throws(
      () => store.create(invalidChat, completeInput()),
      (error) => error.code === "invalid_chat_id",
      invalidChat,
    );
    assert.throws(
      () => store.get(invalidChat, ID_A),
      (error) => error.code === "invalid_chat_id",
      invalidChat,
    );
    assert.throws(
      () => store.delete(invalidChat, ID_A),
      (error) => error.code === "invalid_chat_id",
      invalidChat,
    );
    assert.throws(
      () => store.removeChat(invalidChat),
      (error) => error.code === "invalid_chat_id",
      invalidChat,
    );
  }
});

test("draft edits and preview stay editable, ready freezes brief fields and hashes, and resolved is terminal", (t) => {
  const { home, store } = fixture(t);
  const task = store.create(CHAT_A, {
    id: ID_A,
    title: "Draft title",
    directory: "/projects/demo",
  });
  assert.equal(task.status, "draft");
  const edited = store.update(CHAT_A, ID_A, {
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
  const draftDetail = store.readWithBrief(CHAT_A, ID_A);
  assert.equal(draftDetail.brief, null);
  assert.match(draftDetail.preview, /^# Ready title\n/);
  assert.match(draftDetail.preview, /## Objective\n\nDeliver the contract\./);

  assert.throws(
    () => store.update(CHAT_A, ID_A, { status: "ready" }),
    (error) => error.code === "invalid_task" && /verification/.test(error.message),
  );
  assert.equal(store.get(CHAT_A, ID_A).status, "draft");

  const withVerification = store.update(CHAT_A, ID_A, { verification: ["Run tests", "Run checks"] });
  assert.equal(withVerification.status, "draft");
  assert.throws(
    () => store.update(CHAT_A, ID_A, { status: "resolved" }),
    (error) => error.code === "invalid_task_transition" && error.httpStatus === 409,
  );
  const ready = store.update(CHAT_A, ID_A, { status: "ready" });
  assert.equal(ready.status, "ready");
  assert.match(ready.briefSha256 ?? "", /^[0-9a-f]{64}$/);

  const directory = join(home, "tasks", CHAT_A, ID_A);
  const briefPath = join(directory, "brief.md");
  const taskPath = join(directory, "task.json");
  assert.equal(statSync(briefPath).mode & 0o777, 0o600);
  assert.equal(statSync(taskPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(directory).sort(), ["brief.md", "task.json"]);
  const brief = readFileSync(briefPath, "utf8");
  const detail = store.readWithBrief(CHAT_A, ID_A);
  assert.equal(detail.brief, brief);
  assert.equal(detail.preview, brief);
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
  ]) {
    assert.throws(
      () => store.update(CHAT_A, ID_A, patch),
      (error) => error.code === "task_brief_frozen" && error.httpStatus === 409,
      JSON.stringify(patch),
    );
  }
  assert.throws(
    () => store.update(CHAT_A, ID_A, { status: "draft" }),
    (error) => error.code === "invalid_task_transition" && error.httpStatus === 409,
  );

  const linked = store.update(CHAT_A, ID_A, {
    links: { pr: "https://example.test/pr/1", branch: "feature/task", issueUrl: "https://example.test/issues/1" },
  });
  assert.equal(linked.status, "ready");
  assert.deepEqual(linked.links, {
    pr: "https://example.test/pr/1",
    branch: "feature/task",
    issueUrl: "https://example.test/issues/1",
  });
  assert.equal(linked.briefSha256, ready.briefSha256);
  assert.equal(readFileSync(briefPath, "utf8"), brief);

  const resolved = store.update(CHAT_A, ID_A, { status: "resolved" });
  assert.equal(resolved.status, "resolved");
  for (const status of ["draft", "ready"]) {
    assert.throws(
      () => store.update(CHAT_A, ID_A, { status }),
      (error) => error.code === "invalid_task_transition" && error.httpStatus === 409,
      status,
    );
  }
  assert.throws(
    () => store.update(CHAT_A, ID_A, { title: "Frozen resolved" }),
    (error) => error.code === "task_brief_frozen",
  );
  const resolvedLinked = store.update(CHAT_A, ID_A, {
    links: { pr: "https://example.test/pr/2", branch: "feature/renamed" },
  });
  assert.equal(resolvedLinked.status, "resolved");
  assert.equal(resolvedLinked.links.pr, "https://example.test/pr/2");
});

test("brief integrity mismatches and missing briefs are reported as task_corrupt", (t) => {
  const { home, store } = fixture(t);
  store.create(CHAT_A, { id: ID_A, ...completeInput() });
  store.update(CHAT_A, ID_A, { status: "ready" });
  const briefPath = join(home, "tasks", CHAT_A, ID_A, "brief.md");
  writeFileSync(briefPath, "# Tampered\n", { mode: 0o600 });
  assert.throws(
    () => store.readWithBrief(CHAT_A, ID_A),
    (error) => error.code === "task_corrupt"
      && error.httpStatus === 500
      && error.message.includes(briefPath)
      && /integrity/.test(error.message),
  );
  assert.throws(
    () => store.update(CHAT_A, ID_A, { links: { branch: "feature/x" } }),
    (error) => error.code === "task_corrupt" && error.message.includes(briefPath),
  );

  store.create(CHAT_A, { id: ID_B, ...completeInput({ title: "Missing brief" }) });
  store.update(CHAT_A, ID_B, { status: "ready" });
  const missingBrief = join(home, "tasks", CHAT_A, ID_B, "brief.md");
  rmSync(missingBrief);
  assert.throws(
    () => store.readWithBrief(CHAT_A, ID_B),
    (error) => error.code === "task_corrupt" && error.message.includes(missingBrief),
  );
});

test("deletes tasks in any status and removes a whole chat's tasks safely", (t) => {
  const { home, store } = fixture(t);
  store.create(CHAT_A, { id: ID_A, ...completeInput({ title: "Draft delete" }) });
  store.create(CHAT_A, { id: ID_B, ...completeInput({ title: "Ready delete" }) });
  store.update(CHAT_A, ID_B, { status: "ready" });
  store.create(CHAT_A, { id: ID_C, ...completeInput({ title: "Resolved delete" }) });
  store.update(CHAT_A, ID_C, { status: "ready" });
  store.update(CHAT_A, ID_C, { status: "resolved" });
  store.create(CHAT_B, { id: ID_A, ...completeInput({ title: "Keep other chat" }) });

  for (const id of [ID_A, ID_B, ID_C]) {
    store.delete(CHAT_A, id);
    assert.equal(existsSync(join(home, "tasks", CHAT_A, id)), false);
    assert.throws(
      () => store.delete(CHAT_A, id),
      (error) => error.code === "task_not_found" && error.httpStatus === 404,
    );
  }
  assert.deepEqual(store.list(CHAT_A), []);
  assert.equal(store.get(CHAT_B, ID_A).title, "Keep other chat");

  store.removeChat(CHAT_B);
  assert.equal(existsSync(join(home, "tasks", CHAT_B)), false);
  assert.equal(existsSync(join(home, "tasks")), true);
  store.removeChat("chat-missing");
});

test("rejects traversal, symlinked roots/chats/tasks/files, and never follows them", (t) => {
  const { home, outside, paths, store } = fixture(t);
  for (const invalid of ["../escape", "bad", `${ID_A}/../x`, ""]) {
    assert.throws(
      () => store.get(CHAT_A, invalid),
      (error) => error.code === "invalid_task_id" && error.httpStatus === 400,
    );
    assert.throws(
      () => store.update(CHAT_A, invalid, { title: "x" }),
      (error) => error.code === "invalid_task_id",
    );
    assert.throws(
      () => store.create(CHAT_A, { id: invalid }),
      (error) => error.code === "invalid_task_id",
    );
  }

  const linkedRoot = new TaskStore({ tasksDirectory: join(outside, "tasks-link") });
  symlinkSync(outside, join(outside, "tasks-link"));
  assert.deepEqual(linkedRoot.list(CHAT_A), []);
  assert.throws(
    () => linkedRoot.create(CHAT_A, completeInput()),
    (error) => error.code === "task_store_unavailable",
  );
  assert.throws(
    () => linkedRoot.get(CHAT_A, ID_A),
    (error) => error.code === "task_store_unavailable",
  );

  const outsideTaskFile = join(outside, "task.json");
  writeFileSync(outsideTaskFile, JSON.stringify(v2Record(), null, 2));
  const symlinkTaskDirectory = join(paths.tasksDirectory, CHAT_A, ID_A);
  mkdirSync(join(paths.tasksDirectory, CHAT_A), { recursive: true, mode: 0o700 });
  symlinkSync(outside, symlinkTaskDirectory);
  assert.deepEqual(store.list(CHAT_A), []);
  assert.throws(
    () => store.get(CHAT_A, ID_A),
    (error) => error.code === "task_store_unavailable" && error.httpStatus === 500,
  );
  assert.throws(
    () => store.delete(CHAT_A, ID_A),
    (error) => error.code === "task_store_unavailable",
  );
  assert.equal(readFileSync(outsideTaskFile, "utf8").includes("Outside task"), true);
  rmSync(symlinkTaskDirectory);

  store.create(CHAT_A, { id: ID_B, ...completeInput() });
  const taskPath = join(paths.tasksDirectory, CHAT_A, ID_B, "task.json");
  rmSync(taskPath);
  symlinkSync(outsideTaskFile, taskPath);
  assert.throws(
    () => store.get(CHAT_A, ID_B),
    (error) => error.code === "task_store_unavailable",
  );
  assert.throws(
    () => store.list(CHAT_A),
    (error) => error.code === "task_store_unavailable",
  );
  rmSync(join(paths.tasksDirectory, CHAT_A, ID_B), { recursive: true, force: true });

  const outsideBrief = join(outside, "brief.md");
  writeFileSync(outsideBrief, "outside brief\n");
  store.create(CHAT_A, { id: ID_C, ...completeInput({ title: "Symlink brief" }) });
  store.update(CHAT_A, ID_C, { status: "ready" });
  const briefPath = join(paths.tasksDirectory, CHAT_A, ID_C, "brief.md");
  rmSync(briefPath);
  symlinkSync(outsideBrief, briefPath);
  assert.throws(
    () => store.readWithBrief(CHAT_A, ID_C),
    (error) => error.code === "task_store_unavailable" && error.httpStatus === 500,
  );
  assert.equal(readFileSync(outsideBrief, "utf8"), "outside brief\n");

  const symlinkChatDirectory = join(paths.tasksDirectory, CHAT_B);
  mkdirSync(join(outside, "chat-outside"), { recursive: true });
  writeFileSync(join(outside, "chat-outside", "keep.txt"), "keep\n");
  symlinkSync(join(outside, "chat-outside"), symlinkChatDirectory);
  assert.deepEqual(store.list(CHAT_B), []);
  assert.throws(
    () => store.create(CHAT_B, completeInput()),
    (error) => error.code === "task_store_unavailable",
  );
  store.removeChat(CHAT_B);
  assert.equal(existsSync(join(outside, "chat-outside", "keep.txt")), true);
  assert.equal(existsSync(join(home, "tasks", CHAT_B)), true, "symlinked chat dirs are not followed");
});

test("rejects corrupt JSON, legacy v1 records/layouts, and unknown schema versions with typed errors", (t) => {
  const { paths, store } = fixture(t);
  const task = store.create(CHAT_A, { id: ID_A, ...completeInput() });
  store.update(CHAT_A, ID_A, { status: "ready" });
  const taskPath = join(paths.tasksDirectory, CHAT_A, ID_A, "task.json");
  writeFileSync(taskPath, "{ not json");
  for (const action of [
    () => store.get(CHAT_A, ID_A),
    () => store.list(CHAT_A),
  ]) {
    assert.throws(
      action,
      (error) => error.code === "task_corrupt"
        && error.httpStatus === 500
        && error.message.includes(taskPath),
    );
  }
  writeFileSync(taskPath, JSON.stringify({ ...task, version: 1 }, null, 2));
  assert.throws(
    () => store.get(CHAT_A, ID_A),
    (error) => error.code === "unsupported_task_version" && error.message.includes(taskPath),
  );
  writeFileSync(taskPath, JSON.stringify({ ...task, origin: { kind: "manual" } }, null, 2));
  assert.throws(
    () => store.get(CHAT_A, ID_A),
    (error) => error.code === "task_corrupt" && /unknown field origin/.test(error.message),
  );
  writeFileSync(taskPath, JSON.stringify({ ...task, id: ID_B }, null, 2));
  assert.throws(
    () => store.get(CHAT_A, ID_A),
    (error) => error.code === "task_corrupt" && /does not match directory/.test(error.message),
  );
  for (const field of ["threatModel", "deliverable"]) {
    const storedRecord = { ...v2Record() };
    delete storedRecord[field];
    writeFileSync(taskPath, JSON.stringify(storedRecord, null, 2));
    assert.throws(
      () => store.get(CHAT_A, ID_A),
      (error) => error.code === "task_corrupt"
        && error.httpStatus === 500
        && error.message.includes(taskPath)
        && new RegExp(`missing fields ${field}`).test(error.message),
      field,
    );
  }

  rmSync(join(paths.tasksDirectory, CHAT_A), { recursive: true, force: true });
  const legacyGlobalDirectory = join(paths.tasksDirectory, ID_B);
  mkdirSync(legacyGlobalDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(legacyGlobalDirectory, "task.json"),
    serializeTaskRecord(v2Record({ id: ID_B })),
    { mode: 0o600 },
  );
  assert.deepEqual(store.list(CHAT_A), []);
  assert.throws(
    () => store.get(CHAT_A, ID_B),
    (error) => error.code === "task_not_found",
  );
});
