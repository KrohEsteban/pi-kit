import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("package manifest exposes the extension, skill, prompt, and CLI", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.ok(manifest.keywords.includes("pi-package"));
  assert.deepEqual(manifest.pi.extensions, ["./extensions/index.ts"]);
  assert.equal(manifest.pi.skills[0], "./skills");
  assert.equal(manifest.bin["pi-kit"], "./bin/pi-kit.mjs");
  assert.equal(manifest.scripts.prepare, undefined);
  assert.equal(manifest.dependencies["@earendil-works/pi-coding-agent"], undefined);
  assert.equal(manifest.peerDependencies["@earendil-works/pi-coding-agent"], "*");
});

test("CLI doctor emits structured checks without a runtime directory", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "new-home") },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const checks = JSON.parse(result.stdout);
    assert.ok(Array.isArray(checks));
    assert.ok(checks.some((check) => check.name === "runtime-config" && check.ok === false));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI task list reports an empty list on a fresh runtime", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-task-cli-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "task", "list"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "new-home") },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI memory status reports files without creating runtime state", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-memory-cli-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "memory", "status"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "new-home") },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.historyLines, 0);
    assert.equal(status.profileFiles.length, 5);
    assert.deepEqual(status.wikiFiles, []);
    assert.deepEqual(status.stagingFiles, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
