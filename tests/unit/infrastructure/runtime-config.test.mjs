import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureRuntimeConfig, loadEngineSettings, readMemoryContextBudget, readProjects, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-config-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return resolveRuntimePaths({ PI_KIT_HOME: home });
}

test("creates only runtime state and owner-only secrets", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const env = readFileSync(paths.envFile, "utf8");
  assert.match(env, /PI_KIT_ENGINE_TOKEN=[a-f0-9]{64}/);
  assert.match(env, /PI_KIT_WEB_TOKEN=[a-f0-9]{64}/);
  assert.equal(statSync(paths.envFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(paths.projectsFile, "utf8"), "[]\n");
  assert.equal(statSync(paths.tasksDirectory).mode & 0o777, 0o700);
  for (const file of ["SOUL.md", "USER.md", "AGENTS.md", "memory/MEMORY.md", "memory/wiki/index.md", "memory/history.jsonl"]) {
    assert.ok(existsSync(join(paths.home, file)), `expected ${file}`);
  }
  assert.equal(statSync(join(paths.home, "SOUL.md")).mode & 0o777, 0o600);
  assert.equal(readMemoryContextBudget(paths), 8000);
});

test("preserves existing tokens and project definitions", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const original = readFileSync(paths.envFile, "utf8");
  writeFileSync(paths.projectsFile, JSON.stringify([
    { id: "demo", path: ".", repository: "owner/demo" },
    { id: "local", path: "." },
  ]));
  ensureRuntimeConfig(paths);
  assert.equal(readFileSync(paths.envFile, "utf8"), original);
  const projects = readProjects(paths);
  assert.equal(projects[0].id, "demo");
  assert.equal(projects[0].repository, "owner/demo");
  assert.equal(projects[1].id, "local");
  assert.equal(projects[1].repository, null);
});

test("loads engine settings without exposing tokens in paths", (t) => {
  const paths = temporaryHome(t);
  const settings = loadEngineSettings(paths);
  assert.equal(settings.port, 8787);
  assert.equal(settings.bind, "10.102.0.1");
  assert.equal(settings.token.length, 64);
  assert.equal(settings.home, paths.home);
});
