import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

test("package manifest exposes the extension, prompt, skills, shared AGENTS.md, and CLI", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.ok(manifest.keywords.includes("pi-package"));
  assert.deepEqual(manifest.pi.extensions, ["./extensions/index.ts"]);
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.ok(manifest.files.includes("skills/"));
  assert.ok(existsSync(resolve("roles/AGENTS.md")));
  assert.equal(existsSync(resolve("roles/orchestrator.md")), false);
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
    const state = join(home, "home");
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "backup", join(state, "backup.tar.gz")], {
      env: { ...process.env, PI_KIT_HOME: state },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.code, "invalid_backup_path");
    assert.match(payload.message, /outside PI_KIT_HOME/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI rejects invalid command arguments with structured usage errors", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-args-test-"));
  try {
    const env = { ...process.env, PI_KIT_HOME: join(home, "state") };
    for (const [argv, code, fragment] of [
      [["backup", "--tunnel"], "invalid_command_usage", "--tunnel"],
      [["backup", "/tmp/a", "/tmp/b"], "invalid_command_usage", "/tmp/b"],
      [["memory"], "invalid_command_usage", "status"],
      [["compact"], "invalid_command", undefined],
      [["bogus"], "invalid_command", undefined],
    ]) {
      const result = spawnSync(process.execPath, [resolve("dist/cli.js"), ...argv], {
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
      assert.equal(result.stderr, "");
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.code, code, JSON.stringify(argv));
      assert.match(payload.usage, /^pi-kit </);
      if (fragment === undefined) {
        assert.equal(payload.message, undefined);
      } else {
        assert.match(payload.message, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      }
    }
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

test("CLI doctor reports sqlite integrity and home permissions checks without failing optional issues", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-cli-doctor-health-"));
  const previousUmask = process.umask(0o022);
  try {
    const state = join(home, "state");
    const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: home });
    ensureRuntimeConfig(paths);
    const database = openSqliteDatabase(paths.databaseFile);
    database.exec("CREATE TABLE doctor_demo (id INTEGER PRIMARY KEY)");
    database.close();
    assert.equal(statSync(paths.databaseFile).mode & 0o777, 0o600);
    const env = { ...process.env, PI_KIT_HOME: state, HOME: home, PATH: fakeDoctorPath(home) };
    const healthy = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], { env, encoding: "utf8" });
    assert.equal(healthy.status, 0, healthy.stderr);
    const healthyChecks = JSON.parse(healthy.stdout);
    assert.ok(healthyChecks.some((check) => check.name === "sqlite-integrity" && check.required === false && check.ok === true));
    assert.ok(healthyChecks.some((check) => check.name === "home-permissions" && check.required === false && check.ok === true));

    writeFileSync(paths.databaseFile, "not a sqlite database", { mode: 0o600 });
    chmodSync(paths.envFile, 0o640);
    const broken = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], { env, encoding: "utf8" });
    assert.equal(broken.status, 0, broken.stderr);
    const brokenChecks = JSON.parse(broken.stdout);
    const integrity = brokenChecks.find((check) => check.name === "sqlite-integrity");
    assert.equal(integrity.required, false);
    assert.equal(integrity.ok, false);
    assert.match(integrity.detail, /quick_check failed/);
    const permissions = brokenChecks.find((check) => check.name === "home-permissions");
    assert.equal(permissions.required, false);
    assert.equal(permissions.ok, false);
    assert.ok(permissions.detail.includes(`${paths.envFile} mode 0640`));
  } finally {
    process.umask(previousUmask);
    rmSync(home, { recursive: true, force: true });
  }
});

test("bin/pi-kit.mjs is executable and runs from a checkout", () => {
  const entrypoint = resolve("bin/pi-kit.mjs");
  assert.ok((statSync(entrypoint).mode & 0o111) !== 0, "bin/pi-kit.mjs must be executable");
  const home = mkdtempSync(join(tmpdir(), "pi-kit-checkout-cli-test-"));
  try {
    const result = spawnSync(entrypoint, ["memory", "status"], {
      env: { ...process.env, PI_KIT_HOME: join(home, "new-home") },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).historyLines, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("start installs a PATH-reachable launcher that embeds the package root", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-test-"));
  const state = join(root, "state");
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "docker"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fakeBin, "docker"), 0o755);
  writeFileSync(join(fakeBin, "systemctl"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fakeBin, "systemctl"), 0o755);
  const cwd = join(root, "elsewhere");
  mkdirSync(cwd, { recursive: true });
  const env = {
    ...process.env,
    HOME: root,
    PI_KIT_HOME: state,
    PATH: `${fakeBin}:${join(root, ".local", "bin")}:${process.env.PATH}`,
  };
  try {
    const started = spawnSync(process.execPath, [resolve("dist/cli.js"), "start"], { env, encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    const sharedAgents = join(root, ".pi", "agent", "AGENTS.md");
    assert.equal(readFileSync(sharedAgents, "utf8"), readFileSync(resolve("roles/AGENTS.md"), "utf8"));
    assert.equal(statSync(sharedAgents).mode & 0o777, 0o644);
    const launcher = join(root, ".local", "bin", "pi-kit");
    assert.ok((statSync(launcher).mode & 0o111) !== 0);
    const launcherContent = readFileSync(launcher, "utf8");
    assert.ok(launcherContent.includes(resolve("bin", "pi-kit.mjs")));
    assert.ok(!launcherContent.includes(state), "launcher embeds the package root instead of runtime state");
    assert.doesNotMatch(launcherContent, /\$current|\$home\/current/);
    assert.equal(existsSync(join(state, "current")), false);

    const status = spawnSync("/bin/sh", ["-c", "pi-kit status"], { env, cwd, encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.equal(JSON.parse(status.stdout).installed, true);

    const stale = join(root, "stale");
    mkdirSync(join(stale, "bin"), { recursive: true });
    writeFileSync(join(stale, "bin", "pi-kit.mjs"), "process.stdout.write(JSON.stringify({ stale: true }));\n");
    symlinkSync(stale, join(state, "current"), "dir");
    const withStale = spawnSync("/bin/sh", ["-c", "pi-kit status"], { env, cwd, encoding: "utf8" });
    assert.equal(withStale.status, 0, withStale.stderr || withStale.stdout);
    assert.equal(JSON.parse(withStale.stdout).installed, true, "a stale current symlink must not redirect the launcher");

    rmSync(join(state, "current"), { recursive: true, force: true });
    const withoutCurrent = spawnSync("/bin/sh", ["-c", "pi-kit status"], { env, cwd, encoding: "utf8" });
    assert.equal(withoutCurrent.status, 0, withoutCurrent.stderr || withoutCurrent.stdout);
    assert.equal(JSON.parse(withoutCurrent.stdout).installed, true, "a missing current symlink must not break the launcher");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("service install writes the same launcher and points the units at it", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-service-launcher-test-"));
  const state = join(root, "state");
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "systemctl"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fakeBin, "systemctl"), 0o755);
  const env = {
    ...process.env,
    HOME: root,
    PI_KIT_HOME: state,
    PATH: `${fakeBin}:${process.env.PATH}`,
  };
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "service", "install"], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(root, ".pi", "agent", "AGENTS.md")));
    const launcher = join(root, ".local", "bin", "pi-kit");
    assert.ok((statSync(launcher).mode & 0o111) !== 0);
    const unitDirectory = join(root, ".config", "systemd", "user");
    const engineUnit = readFileSync(join(unitDirectory, "pi-kit-engine.service"), "utf8");
    assert.ok(engineUnit.includes(`ExecStart=${launcher} serve`), engineUnit);
    assert.match(engineUnit, /^StartLimitIntervalSec=60$/m);
    assert.match(engineUnit, /^StartLimitBurst=5$/m);
    const dreamUnit = readFileSync(join(unitDirectory, "pi-kit-dream.service"), "utf8");
    assert.ok(dreamUnit.includes(`ExecStart=${launcher} dream`), dreamUnit);
    assert.ok(existsSync(join(unitDirectory, "pi-kit-dream.timer")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removed task and project CLI commands are rejected", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-task-cli-test-"));
  try {
    for (const args of [["task", "list"], ["project", "list"]]) {
      const result = spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
        env: { ...process.env, PI_KIT_HOME: join(home, "new-home") },
        encoding: "utf8",
      });
      assert.equal(result.status, 2, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.code, "invalid_command");
      assert.doesNotMatch(payload.usage, /task|project/);
    }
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
    assert.equal(status.context.budget, 8000);
    assert.equal(status.context.sections.length, 5);
    assert.equal(status.context.exists, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
