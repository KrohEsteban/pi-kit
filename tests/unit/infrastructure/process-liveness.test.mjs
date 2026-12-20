import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import {
  SystemProcessLiveness,
  readEngineRecord,
  removeEngineRecord,
  writeEngineRecord,
} from "../../../dist/infrastructure/process-liveness.js";

function fakeStat(state, ppid, starttime) {
  const fields = [state, String(ppid)];
  while (fields.length < 19) fields.push("0");
  fields.push(String(starttime));
  return `123 (name with ) parens) ${fields.join(" ")}\n`;
}

function fakeProc(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-proc-test-"));
  mkdirSync(join(root, "sys", "kernel", "random"), { recursive: true });
  writeFileSync(join(root, "sys", "kernel", "random", "boot_id"), "boot-a\n");
  mkdirSync(join(root, "123"), { recursive: true });
  writeFileSync(join(root, "123", "stat"), fakeStat("S", 45, 987654));
  writeFileSync(join(root, "123", "cgroup"), "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("process liveness reads boot id, self starttime, parents, and detects dead or recycled pids", (t) => {
  const root = fakeProc(t);
  const liveness = new SystemProcessLiveness(root);
  assert.equal(liveness.currentBootId(), "boot-a");
  assert.equal(liveness.readParentPid(123), 45);
  assert.equal(liveness.readParentPid(999), null);
  assert.equal(liveness.readStarttime(123), "987654");
  assert.equal(liveness.readStarttime(999), null);
  assert.equal(liveness.readStarttime(0), null);
  assert.equal(liveness.readStarttime(-1), null);
  assert.equal(liveness.readStarttime(1.5), null);
  assert.equal(liveness.isAlive(123, "987654", "boot-a"), true);
  assert.equal(liveness.isAlive(123, "1", "boot-a"), false, "starttime mismatch means recycled pid");
  assert.equal(liveness.isAlive(123, "987654", "boot-b"), false, "different boot means dead");
  assert.equal(liveness.isAlive(123, null, null), true);
  assert.equal(liveness.isAlive(0, null, null), false);
  writeFileSync(join(root, "123", "stat"), fakeStat("Z", 45, 987654));
  assert.equal(liveness.isAlive(123, "987654", "boot-a"), false, "zombie is not alive");

  const real = new SystemProcessLiveness();
  const starttime = real.selfStarttime();
  assert.equal(typeof starttime, "string");
  assert.equal(real.isAlive(process.pid, starttime, real.currentBootId()), true);
});

test("processStatus distinguishes dead pids from unreadable or malformed stat metadata", (t) => {
  const root = fakeProc(t);
  const liveness = new SystemProcessLiveness(root);
  assert.equal(liveness.processStatus(123, "987654", "boot-a"), "alive");
  assert.equal(liveness.processStatus(999, "987654", "boot-a"), "dead", "missing pid is proven dead");
  assert.equal(liveness.processStatus(0, null, null), "dead");
  assert.equal(liveness.processStatus(123, "987654", "boot-b"), "dead", "different boot is proven dead");
  assert.equal(liveness.processStatus(123, "1", "boot-a"), "dead", "starttime mismatch is proven dead");

  mkdirSync(join(root, "125", "stat"), { recursive: true });
  writeFileSync(join(root, "125", "stat", "unexpected"), "not a file");
  assert.equal(
    liveness.processStatus(125, "987654", "boot-a"),
    "unknown",
    "non-ENOENT stat read failure is unverifiable",
  );
  assert.equal(
    liveness.isAlive(125, "987654", "boot-a"),
    false,
    "isAlive preserves its boolean false fallback for unknown status",
  );

  mkdirSync(join(root, "126"), { recursive: true });
  writeFileSync(join(root, "126", "stat"), "malformed stat content\n");
  assert.equal(liveness.processStatus(126, "987654", "boot-a"), "unknown", "malformed stat is unverifiable");

  rmSync(join(root, "sys", "kernel", "random", "boot_id"), { force: true });
  assert.equal(
    liveness.processStatus(123, "987654", "boot-a"),
    "unknown",
    "unavailable current boot id makes liveness unverifiable",
  );
});

test("readCgroup reads the injected proc root cgroup and rejects missing or invalid pids", (t) => {
  const root = fakeProc(t);
  const liveness = new SystemProcessLiveness(root);
  assert.equal(
    liveness.readCgroup(123),
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n",
  );
  assert.equal(liveness.readCgroup(999), null, "missing pid directory");
  assert.equal(liveness.readCgroup(0), null);
  assert.equal(liveness.readCgroup(-1), null);
  assert.equal(liveness.readCgroup(1.5), null);
  assert.equal(liveness.readCgroup(Number.NaN), null);

  mkdirSync(join(root, "124"), { recursive: true });
  writeFileSync(join(root, "124", "stat"), fakeStat("S", 45, 987654));
  assert.equal(liveness.readCgroup(124), null, "missing cgroup file");
});

test("engine records are written atomically with private permissions and validated on read", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-engine-record-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state"), HOME: root });
  writeEngineRecord(paths, {
    version: 1,
    pid: 42,
    bootId: "boot-a",
    starttime: "987654",
    startedAt: "2026-12-14T12:00:00.000Z",
  });
  assert.equal(statSync(paths.runDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(join(paths.runDirectory, "engine.json")).mode & 0o777, 0o600);
  assert.deepEqual(readEngineRecord(paths), {
    version: 1,
    pid: 42,
    bootId: "boot-a",
    starttime: "987654",
    startedAt: "2026-12-14T12:00:00.000Z",
  });
  removeEngineRecord(paths, 43);
  assert.notEqual(readEngineRecord(paths), null, "a different engine pid must keep its record");
  removeEngineRecord(paths, 42);
  assert.equal(readEngineRecord(paths), null);
  removeEngineRecord(paths, 42);
  writeEngineRecord(paths, {
    version: 1,
    pid: 42,
    bootId: "boot-a",
    starttime: null,
    startedAt: "2026-12-14T12:00:00.000Z",
  });
  assert.equal(readEngineRecord(paths)?.starttime, null);
  writeFileSync(join(paths.runDirectory, "engine.json"), JSON.stringify({ version: 2, pid: 42 }));
  assert.equal(readEngineRecord(paths), null);
  writeFileSync(
    join(paths.runDirectory, "engine.json"),
    JSON.stringify({ version: 1, pid: 42, bootId: "boot-a", starttime: 7, startedAt: "today" }),
  );
  assert.equal(readEngineRecord(paths), null);
  removeEngineRecord(paths);
  assert.equal(existsSync(join(paths.runDirectory, "engine.json")), false);
});
