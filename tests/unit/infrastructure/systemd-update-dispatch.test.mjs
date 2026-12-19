import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import { ComposeManager } from "../../../dist/infrastructure/compose-manager.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { SystemdManager } from "../../../dist/infrastructure/systemd-manager.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "", stderr: "" };
  error = null;

  async run(command, args, timeoutMs, options) {
    this.calls.push({ command, args, timeoutMs, options });
    if (this.error !== null) throw this.error;
    return this.result;
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-systemd-update-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state"), HOME: root });
  const runner = new FakeRunner();
  const compose = new ComposeManager(process.cwd(), paths, runner);
  const manager = new SystemdManager(process.cwd(), paths, runner, compose);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, paths, runner, manager };
}

test("detachUpdateTransaction runs systemd-run with an exact transient exec service and bounded timeout", async (t) => {
  const { paths, runner, manager } = fixture(t);
  const operationId = "123e4567-e89b-42d3-a456-426614174000";
  await manager.detachUpdateTransaction(operationId);
  assert.equal(runner.calls.length, 1);
  const [call] = runner.calls;
  assert.equal(call.command, "systemd-run");
  assert.equal(call.timeoutMs, 30_000);
  assert.equal(call.options, undefined);
  const expectedPath = `${dirname(process.execPath)}:${dirname(paths.launcherFile)}:/usr/local/bin:/usr/bin:/bin`;
  assert.deepEqual(call.args, [
    "--user",
    "--collect",
    "--quiet",
    "--service-type=exec",
    "--unit=pi-kit-update-123e4567e89b42d3a456426614174000",
    `--working-directory=${paths.home}`,
    `--setenv=PI_KIT_HOME=${paths.home}`,
    `--setenv=PATH=${expectedPath}`,
    process.execPath,
    resolve(process.cwd(), "bin", "pi-kit.mjs"),
    "internal",
    "update-run",
    operationId,
  ]);
  assert.ok(!call.args.includes("--no-block"));
  assert.ok(!call.args.includes("--wait"));
});

test("detachUpdateTransaction maps bus failures to typed update_dispatch_unavailable with an actionable hint", async (t) => {
  for (const scenario of ["nonzero", "throw"]) {
    const { runner, manager } = fixture(t);
    if (scenario === "nonzero") {
      runner.result = {
        code: 1,
        stdout: "",
        stderr: "Failed to connect to bus TOKEN=super-secret-value",
      };
    } else {
      runner.error = new Error("spawn systemd-run ENOENT https://user:pass@host/path");
    }
    await assert.rejects(
      manager.detachUpdateTransaction("123e4567-e89b-42d3-a456-426614174000"),
      (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "update_dispatch_unavailable");
        assert.equal(error.httpStatus, 503);
        assert.match(error.message, /systemd user session/);
        assert.match(error.message, /pi-kit service install/);
        assert.match(error.message, /external terminal/);
        assert.ok(!error.message.includes("super-secret-value"));
        assert.ok(!error.message.includes("user:pass"));
        assert.ok(error.message.length <= 500);
        return true;
      },
    );
  }
  const { manager } = fixture(t);
  await assert.rejects(
    manager.detachUpdateTransaction("not-an-id"),
    (error) => error instanceof AppError && error.code === "invalid_update_operation_id",
  );
});

test("engineActive reports active only for an installed unit answered active by systemctl", async (t) => {
  const { paths, runner, manager } = fixture(t);
  assert.equal(await manager.engineActive(), false);
  assert.equal(runner.calls.length, 0);
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(dirname(paths.serviceFile), { recursive: true });
  writeFileSync(paths.serviceFile, "[Unit]\n");
  runner.result = { code: 0, stdout: "active\n", stderr: "" };
  assert.equal(await manager.engineActive(), true);
  assert.deepEqual(runner.calls.at(-1), {
    command: "systemctl",
    args: ["--user", "is-active", "pi-kit-engine.service"],
    timeoutMs: 30_000,
    options: undefined,
  });
  runner.result = { code: 3, stdout: "inactive\n", stderr: "" };
  assert.equal(await manager.engineActive(), false);
});

function installService(paths) {
  mkdirSync(dirname(paths.serviceFile), { recursive: true });
  writeFileSync(paths.serviceFile, "[Unit]\n");
}

test("restartEngineOnly restarts without refreshing links while restartEngine keeps the external refresh behavior", async (t) => {
  const restartOnly = fixture(t);
  installService(restartOnly.paths);
  restartOnly.runner.result = { code: 0, stdout: "active\n", stderr: "" };
  assert.deepEqual(await restartOnly.manager.restartEngineOnly(), { restarted: true });
  assert.deepEqual(
    restartOnly.runner.calls.map((call) => [call.command, call.args]),
    [
      ["systemctl", ["--user", "is-active", "pi-kit-engine.service"]],
      ["systemctl", ["--user", "restart", "pi-kit-engine.service"]],
    ],
  );
  assert.equal(existsSync(restartOnly.paths.currentLink), false);
  assert.equal(existsSync(restartOnly.paths.configFile), false);
  assert.equal(existsSync(restartOnly.paths.envFile), false);
  assert.equal(existsSync(restartOnly.paths.launcherFile), false);

  const full = fixture(t);
  installService(full.paths);
  full.runner.result = { code: 0, stdout: "active\n", stderr: "" };
  assert.deepEqual(await full.manager.restartEngine(), { restarted: true });
  assert.deepEqual(
    full.runner.calls.map((call) => [call.command, call.args]),
    [
      ["systemctl", ["--user", "is-active", "pi-kit-engine.service"]],
      ["systemctl", ["--user", "restart", "pi-kit-engine.service"]],
    ],
  );
  assert.equal(readlinkSync(full.paths.currentLink), process.cwd());
  assert.equal(existsSync(full.paths.configFile), true);
  assert.equal(existsSync(full.paths.envFile), true);
  assert.equal(existsSync(full.paths.launcherFile), true);
});
