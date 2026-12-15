import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectService } from "../../../dist/application/project-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-project-test-"));
  const home = join(root, "home");
  const projectPath = join(root, "project");
  mkdirSync(projectPath, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, paths, projectPath, service: new ProjectService(paths) };
}

test("adds, lists, validates, and removes projects", (t) => {
  const { paths, projectPath, service } = fixture(t);
  assert.deepEqual(service.list(), []);

  const added = service.add("demo", projectPath, "owner/demo");
  assert.deepEqual(added, { id: "demo", path: projectPath, repository: "owner/demo" });
  const local = service.add("cumple-aye", projectPath);
  assert.equal(local.repository, null);
  assert.equal(service.list().length, 2);
  assert.equal(statSync(paths.projectsFile).mode & 0o777, 0o600);

  assert.throws(() => service.add("demo", projectPath), /already exists/);
  assert.throws(() => service.add("Bad Id", projectPath), /Project id/);
  assert.throws(() => service.add("missing", join(paths.home, "nope")), /existing directory/);

  const removed = service.remove("demo");
  assert.equal(removed.id, "demo");
  assert.deepEqual(service.list().map((project) => project.id), ["cumple-aye"]);
  assert.throws(() => service.remove("demo"), /not found/);
  const raw = JSON.parse(readFileSync(paths.projectsFile, "utf8"));
  assert.deepEqual(raw, [{ id: "cumple-aye", path: projectPath }]);
});
