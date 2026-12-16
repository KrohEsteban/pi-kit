import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function fakeDoctorPath(root, { piOk = true } = {}) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const scripts = {
    pi: piOk ? "#!/bin/sh\necho 'pi 1.10.0'\n" : "#!/bin/sh\nexit 1\n",
    docker: "#!/bin/sh\ncase \"$1\" in --version) echo 'Docker 29'; ;; info) echo '29'; ;; compose) echo 'Docker Compose v5'; ;; esac\n",
    git: "#!/bin/sh\necho 'git version 2.47'\n",
    gh: "#!/bin/sh\necho 'gh version 2.97'\n",
  };
  for (const [name, content] of Object.entries(scripts)) {
    const target = join(bin, name);
    writeFileSync(target, content);
    chmodSync(target, 0o755);
  }
  return `${bin}:${process.env.PATH}`;
}

test("CLI errors preserve the typed AppError code", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-error-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "task", "get", "missing-task"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "home") },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.code, "task_not_found");
    assert.match(payload.message, /Task not found/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI doctor emits structured checks and exits zero when required tools pass", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "new-home"), PATH: fakeDoctorPath(home) },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const checks = JSON.parse(result.stdout);
    assert.ok(Array.isArray(checks));
    assert.ok(checks.some((check) => check.name === "docker-daemon" && check.ok === true));
    assert.ok(checks.some((check) => check.name === "runtime-config" && check.ok === false));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI doctor exits non-zero when a required tool fails", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-test-"));
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "agent-home"), PATH: fakeDoctorPath(home, { piOk: false }) },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    const checks = JSON.parse(result.stdout);
    assert.ok(checks.some((check) => check.name === "pi" && check.required === true && check.ok === false));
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
