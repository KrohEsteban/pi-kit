import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DoctorService } from "../../dist/application/doctor-service.js";
import { SystemProcessRunner } from "../../dist/infrastructure/process-runner.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Pi Kit Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Pi Kit Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function createRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-package-lock-"));
  const home = mkdtempSync(join(tmpdir(), "pi-kit-package-lock-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Pi Kit Test"]);
  const initialLock = `${JSON.stringify({
    name: "package-lock-test",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {},
  }, null, 2)}\n`;
  const initialManifest = `${JSON.stringify({
    name: "package-lock-test",
    version: "1.0.0",
  }, null, 2)}\n`;
  const lockFile = join(root, "package-lock.json");
  const manifestFile = join(root, "package.json");
  writeFileSync(lockFile, initialLock);
  writeFileSync(manifestFile, initialManifest);
  writeFileSync(join(root, "source.txt"), "source\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "initial"]);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  return { root, home, paths, lockFile, manifestFile, initialLock, initialManifest };
}

async function packageLockCheck(root, paths) {
  const doctor = new DoctorService(root, paths, new SystemProcessRunner());
  const checks = await doctor.check();
  const check = checks.find((item) => item.name === "package-lock");
  assert.ok(check, "doctor must report a package-lock check");
  return check;
}

test("package-lock check is clean for a real git checkout", { timeout: 60_000 }, async (t) => {
  const repo = createRepo(t);
  const check = await packageLockCheck(repo.root, repo.paths);
  assert.equal(check.required, false);
  assert.equal(check.ok, true);
  assert.equal(check.detail, "package-lock.json has no tracked changes");
});

test("only a modified lock reports recovery, doctor is read-only, and the restore leaves package.json", { timeout: 60_000 }, async (t) => {
  const repo = createRepo(t);
  writeFileSync(repo.lockFile, "pruned lockfile\n");
  const lockBefore = readFileSync(repo.lockFile);
  const manifestBefore = readFileSync(repo.manifestFile);

  const check = await packageLockCheck(repo.root, repo.paths);
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  const expectedRestore = `git -C '${repo.root}' restore --source=HEAD --staged --worktree -- 'package-lock.json'`;
  assert.match(check.detail, /Pi npm peer\/optional pruning/);
  assert.ok(check.detail.includes(expectedRestore), check.detail);
  assert.deepEqual(readFileSync(repo.lockFile), lockBefore, "doctor must not modify the lock");
  assert.deepEqual(readFileSync(repo.manifestFile), manifestBefore, "doctor must not modify package.json");

  const restore = spawnSync("/bin/sh", ["-c", expectedRestore], {
    cwd: repo.root,
    env: GIT_ENV,
    encoding: "utf8",
  });
  assert.equal(restore.status, 0, restore.stderr || restore.stdout);
  assert.equal(readFileSync(repo.lockFile, "utf8"), repo.initialLock);
  assert.equal(readFileSync(repo.manifestFile, "utf8"), repo.initialManifest);
  assert.equal(git(repo.root, ["status", "--porcelain=v1"]), "");
});

test("mixed lock and package.json changes warn to preserve intentional edits without mutation", { timeout: 60_000 }, async (t) => {
  const repo = createRepo(t);
  writeFileSync(repo.lockFile, "pruned lockfile\n");
  writeFileSync(repo.manifestFile, `${JSON.stringify({
    name: "package-lock-test",
    version: "1.0.1",
    dependencies: { example: "^1.0.0" },
  }, null, 2)}\n`);
  const lockBefore = readFileSync(repo.lockFile);
  const manifestBefore = readFileSync(repo.manifestFile);
  const statusBefore = git(repo.root, ["status", "--porcelain=v1"]);

  const check = await packageLockCheck(repo.root, repo.paths);
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, /package-lock\.json modified alongside 1 other tracked change/);
  assert.match(check.detail, /package\.json/);
  assert.match(check.detail, /review and preserve intentional package\.json\/dependency changes/);
  assert.match(check.detail, /do not run a blanket checkout or reset/);
  assert.match(check.detail, /Only if the lock diff is solely Pi peer pruning/);
  const expectedRestore = `git -C '${repo.root}' restore --source=HEAD --staged --worktree -- 'package-lock.json'`;
  assert.ok(check.detail.includes(expectedRestore), check.detail);
  assert.deepEqual(readFileSync(repo.lockFile), lockBefore);
  assert.deepEqual(readFileSync(repo.manifestFile), manifestBefore);
  assert.equal(git(repo.root, ["status", "--porcelain=v1"]), statusBefore);
});

test("a package.json-only change leaves the package-lock check ok", { timeout: 60_000 }, async (t) => {
  const repo = createRepo(t);
  writeFileSync(repo.manifestFile, `${JSON.stringify({
    name: "package-lock-test",
    version: "1.0.2",
  }, null, 2)}\n`);
  const check = await packageLockCheck(repo.root, repo.paths);
  assert.equal(check.required, false);
  assert.equal(check.ok, true);
  assert.equal(check.detail, "package-lock.json has no tracked changes");
});

test("a non-git directory skips the package-lock check as ok", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-package-lock-not-git-"));
  const home = mkdtempSync(join(tmpdir(), "pi-kit-package-lock-not-git-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const check = await packageLockCheck(root, paths);
  assert.equal(check.required, false);
  assert.equal(check.ok, true);
  assert.equal(check.detail, "skipped: not a git checkout");
});

test("runbook documents the confirmed Pi cause, detection, and safe recovery contract", () => {
  const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
  const readme = readFileSync(resolve("README.md"), "utf8");
  const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");

  assert.ok(runbook.includes("npm install --omit=dev --legacy-peer-deps --no-audit --no-fund"));
  assert.match(runbook, /--omit=dev/);
  assert.match(runbook, /--legacy-peer-deps/);
  assert.match(runbook, /@anthropic-ai\/sdk/);
  assert.match(runbook, /@aws-sdk/);
  assert.match(
    runbook,
    /https:\/\/github\.com\/earendil-works\/pi\/blob\/main\/packages\/coding-agent\/src\/core\/package-manager\.ts/,
  );
  assert.match(runbook, /mktemp -d/);
  assert.match(runbook, /package-lock/);
  assert.match(runbook, /git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'/);
  assert.match(runbook, /never.*git checkout -- \..*reset --hard/is);
  assert.match(runbook, /package-lock=false/);
  assert.match(runbook, /issues\/138/);
  assert.match(runbook, /upstream report/i);
  assert.match(readme, /package-lock/);
  assert.match(readme, /doc\/runbook\.md#package-lock-check-and-recovery/);
  assert.match(architecture, /package-lock/);
  assert.match(architecture, /read-only/);
});
