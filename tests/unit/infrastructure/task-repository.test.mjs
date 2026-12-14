import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskRepository } from "../../../dist/infrastructure/task-repository.js";

test("migrates legacy task kinds to local", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-task-repo-test-"));
  const path = join(directory, "tasks.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const first = new TaskRepository(path);
  const base = {
    id: "legacy-1",
    title: "Legacy",
    brief: "Old kind",
    project: "demo",
    cwd: "/tmp/demo",
    repository: null,
    source: "local",
    requiresPublish: true,
    issueNumber: null,
    issueUrl: null,
    publishedAt: null,
    briefSha256: null,
    parentTaskId: null,
    phase: null,
    branch: null,
    baseBranch: null,
    baseSha: null,
    prNumber: null,
    prUrl: null,
    status: "awaiting_approval",
    createdByChatId: null,
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    output: "",
    error: null,
  };
  for (const kind of ["personal", "prototype", "research"]) {
    first.create({ ...base, id: `legacy-${kind}`, kind });
  }
  first.close();

  const reopened = new TaskRepository(path);
  for (const kind of ["personal", "prototype", "research"]) {
    const task = reopened.require(`legacy-${kind}`);
    assert.equal(task.kind, "local", `${kind} should migrate to local`);
    assert.equal(task.requiresPublish, false);
  }
  reopened.close();
});
