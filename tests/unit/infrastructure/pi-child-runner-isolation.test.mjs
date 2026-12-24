import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isolatedPiChildProcess } from "../../../dist/infrastructure/pi-child-runner.js";

const SPEC = { args: ["--mode", "rpc", "--tools", "read"], env: {} };
const ENGINE_CGROUP = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n";

function probes(overrides = {}) {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
    uid: () => 1000,
    systemdRunPresent: () => true,
    userBusReachable: () => true,
    readSelfCgroup: () => ENGINE_CGROUP,
    ...overrides,
  };
}

test("isolated Pi child selection requires systemd-run, user bus, and engine cgroup", () => {
  const isolated = isolatedPiChildProcess(SPEC, probes());
  assert.equal(isolated.command, "systemd-run");
  assert.deepEqual(isolated.args.slice(0, 4), ["--user", "--scope", "--quiet", "--"]);
  assert.ok(isolated.args.includes("pi"));
  assert.match(isolated.dispatchMarkerPath ?? "", /pi-kit-pi-child-dispatch-/);

  const direct = { command: "pi", args: SPEC.args };
  assert.deepEqual(isolatedPiChildProcess(SPEC, probes({ platform: "darwin" })), direct);
  assert.deepEqual(isolatedPiChildProcess(SPEC, probes({ systemdRunPresent: () => false })), direct);
  assert.deepEqual(isolatedPiChildProcess(SPEC, probes({ userBusReachable: () => false })), direct);
  assert.deepEqual(isolatedPiChildProcess(SPEC, probes({ readSelfCgroup: () => "0::/system.slice/sshd.service\n" })), direct);
  assert.deepEqual(
    isolatedPiChildProcess(SPEC, probes({ readSelfCgroup: () => { throw new Error("proc unavailable"); } })),
    direct,
  );
});

function wrapperInvocation(markerPath, commandArgs) {
  const isolated = isolatedPiChildProcess(SPEC, probes());
  const separator = isolated.args.indexOf("--");
  assert.notEqual(separator, -1);
  const shell = isolated.args[separator + 1];
  const shellArgs = isolated.args.slice(separator + 2);
  assert.equal(shell, "/bin/sh");
  assert.equal(shellArgs[0], "-c");
  return {
    command: shell,
    args: [shellArgs[0], shellArgs[1], shellArgs[2], markerPath, ...commandArgs],
  };
}

test("dispatch wrapper exits before exec when the marker cannot be written", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-dispatch-wrapper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "file");
  const markerPath = join(blocker, "marker");
  const sentinel = join(root, "ran");
  const invocation = wrapperInvocation(markerPath, [
    "/bin/sh", "-c", 'printf ran > "$1"', "sh", sentinel,
  ]);
  const result = spawnSync(invocation.command, invocation.args, { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(sentinel), false, "pi target must not run when the marker write fails");
});

test("dispatch wrapper handles marker paths containing spaces", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-dispatch-wrapper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spacedDirectory = join(root, "tmp with spaces");
  mkdirSync(spacedDirectory);
  const markerPath = join(spacedDirectory, "dispatch marker.marker");
  const sentinel = join(root, "ran");
  const invocation = wrapperInvocation(markerPath, [
    "/bin/sh", "-c", 'printf ran > "$1"', "sh", sentinel,
  ]);
  const result = spawnSync(invocation.command, invocation.args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(markerPath, "utf8"), "1");
  assert.equal(readFileSync(sentinel, "utf8"), "ran");
});
