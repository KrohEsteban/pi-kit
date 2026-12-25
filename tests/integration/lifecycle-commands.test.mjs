import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { NotificationRepository } from "../../dist/infrastructure/notification-repository.js";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-lifecycle-test-"));
  const state = join(root, "state");
  const bin = join(root, "bin");
  const log = join(root, "commands.log");
  const launcherAtRestart = join(root, "launcher-at-restart");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(bin, "docker"), [
    "#!/bin/sh",
    "echo \"docker $*\" >> \"$FAKE_LIFECYCLE_LOG\"",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(bin, "systemctl"), [
    "#!/bin/sh",
    "echo \"systemctl $*\" >> \"$FAKE_LIFECYCLE_LOG\"",
    "if [ -n \"$FAKE_SYSTEMCTL_FAIL_PATTERN\" ]; then",
    "  case \"$*\" in *\"$FAKE_SYSTEMCTL_FAIL_PATTERN\"*) echo \"systemctl simulated failure\" >&2; exit 1 ;; esac",
    "fi",
    "case \"$*\" in",
    "  *\"is-active\"*) if [ \"${FAKE_ENGINE_ACTIVE:-1}\" = \"1\" ]; then echo \"active\"; exit 0; else echo \"inactive\"; exit 3; fi ;;",
    "esac",
    "if [ \"$1\" = \"--user\" ] && [ \"$2\" = \"restart\" ]; then",
    "  if [ -f \"$HOME/.local/bin/pi-kit\" ]; then cp \"$HOME/.local/bin/pi-kit\" \"$FAKE_LAUNCHER_AT_RESTART\"; fi",
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(join(bin, "systemctl"), 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, state, bin, log, launcherAtRestart };
}

function runCli(context, args, extraEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    env: {
      ...process.env,
      HOME: context.root,
      PI_KIT_HOME: context.state,
      PATH: `${context.bin}:${process.env.PATH}`,
      FAKE_LIFECYCLE_LOG: context.log,
      FAKE_LAUNCHER_AT_RESTART: context.launcherAtRestart,
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

function logLines(context) {
  return readFileSync(context.log, "utf8").trim().split("\n").filter(Boolean);
}

function notifications(context) {
  const repository = new NotificationRepository(join(context.state, "tasks", "pi-kit.sqlite"));
  try {
    return repository.list({ limit: 20 });
  } finally {
    repository.close();
  }
}

test("start installs systemd units, starts the engine, and then starts Compose", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context, ["start"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.started, true);
  assert.equal(payload.tunnel, false);
  assert.deepEqual(payload.engine, {
    installed: true,
    service: "pi-kit-engine.service",
    timer: "pi-kit-dream.timer",
  });

  const lines = logLines(context);
  assert.equal(lines.length, 4, lines.join("\n"));
  assert.equal(lines[0], "systemctl --user daemon-reload");
  assert.equal(lines[1], "systemctl --user enable --now pi-kit-engine.service");
  assert.equal(lines[2], "systemctl --user enable --now pi-kit-dream.timer");
  assert.match(lines[3], /^docker compose --project-name pi-kit /);
  assert.match(lines[3], /up -d --build$/);
  assert.ok(!lines[3].includes("--profile tunnel"));
  assert.ok(existsSync(join(context.root, ".config", "systemd", "user", "pi-kit-engine.service")));
  assert.ok(existsSync(join(context.root, ".config", "systemd", "user", "pi-kit-dream.timer")));
  assert.ok((statSync(join(context.root, ".local", "bin", "pi-kit")).mode & 0o111) !== 0);
});

test("restart restarts an active engine unit and recreates Compose services", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const initial = runCli(context, ["start"]);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  writeFileSync(context.log, "");

  const result = runCli(context, ["restart", "--tunnel"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.tunnel, true);
  assert.deepEqual(payload.engine, { restarted: true });
  assert.equal(payload.warning, null);

  const lines = logLines(context);
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.equal(lines[0], "systemctl --user is-active pi-kit-engine.service");
  assert.equal(lines[1], "systemctl --user restart pi-kit-engine.service");
  assert.match(lines[2], /^docker compose --project-name pi-kit /);
  assert.match(lines[2], /--profile tunnel/);
  assert.match(lines[2], /up -d --build$/);
  const [notification] = notifications(context);
  assert.equal(notification.source, "update");
  assert.equal(notification.level, "info");
  assert.equal(notification.title, "Host update succeeded");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /Engine: restarted/);
  assert.match(notification.body, /Compose: started with tunnel/);
});

test("restart skips the engine unit when it is not active", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const initial = runCli(context, ["start"]);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  writeFileSync(context.log, "");

  const result = runCli(context, ["restart"], { FAKE_ENGINE_ACTIVE: "0" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.engine, { restarted: false });
  assert.match(payload.warning, /not active/);
  assert.match(payload.warning, /systemctl --user start pi-kit-engine\.service/);
  assert.match(payload.warning, /pi-kit start/);
  const lines = logLines(context);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.equal(lines[0], "systemctl --user is-active pi-kit-engine.service");
  assert.match(lines[1], /^docker compose --project-name pi-kit /);
  assert.ok(!lines.some((line) => line.includes("systemctl --user restart")));
  const [notification] = notifications(context);
  assert.equal(notification.source, "update");
  assert.equal(notification.level, "warning");
  assert.equal(notification.title, "Host update succeeded");
  assert.equal(notification.ref, "/operations");
  assert.match(notification.body, /Engine: inactive, restart skipped/);
  assert.match(notification.body, /pi-kit service install/);
  assert.match(notification.body, /systemctl --user start pi-kit-engine\.service/);
  assert.match(notification.body, /pi-kit start/);
});

test("restart reports a failing systemd restart loudly", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const initial = runCli(context, ["start"]);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  writeFileSync(context.log, "");

  const result = runCli(context, ["restart"], { FAKE_SYSTEMCTL_FAIL_PATTERN: "restart" });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, "systemd_restart_failed");
  assert.match(error.message, /systemctl simulated failure/);
  const lines = logLines(context);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.equal(lines[0], "systemctl --user is-active pi-kit-engine.service");
  assert.equal(lines[1], "systemctl --user restart pi-kit-engine.service");
  assert.ok(!lines.some((line) => line.startsWith("docker ")), "Compose must not restart after a failed engine restart");
  const published = notifications(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].source, "update");
  assert.equal(published[0].level, "error");
  assert.equal(published[0].title, "Host update failed");
  assert.equal(published[0].ref, "/operations");
  assert.match(published[0].body, /simulated failure/);
});

test("start fails with an actionable error when systemd user units are unavailable", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const result = runCli(context, ["start"], { FAKE_SYSTEMCTL_FAIL_PATTERN: "daemon-reload" });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, "systemd_install_failed");
  assert.match(error.message, /systemctl simulated failure/);
  assert.match(error.message, /systemd user session/);
  assert.match(error.message, /pi-kit serve/);
  assert.deepEqual(logLines(context), ["systemctl --user daemon-reload"]);
});

test("restart refreshes the launcher before restarting the engine", { timeout: 30_000 }, (t) => {
  const context = setup(t);
  const initial = runCli(context, ["start"]);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  const stalePackage = join(context.root, "stale-package");
  mkdirSync(stalePackage, { recursive: true });
  const launcher = join(context.root, ".local", "bin", "pi-kit");
  writeFileSync(launcher, `#!/bin/sh\nexec node '${join(stalePackage, "bin", "pi-kit.mjs")}'\n`, { mode: 0o755 });
  symlinkSync(stalePackage, join(context.state, "current"), "dir");
  writeFileSync(context.log, "");

  const result = runCli(context, ["restart"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const launcherAtRestart = readFileSync(context.launcherAtRestart, "utf8");
  assert.ok(launcherAtRestart.includes(resolve("bin", "pi-kit.mjs")));
  assert.ok(!launcherAtRestart.includes(stalePackage));
  assert.ok(readFileSync(launcher, "utf8").includes(resolve("bin", "pi-kit.mjs")));
  assert.equal(readlinkSync(join(context.state, "current")), stalePackage);
});
