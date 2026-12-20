import assert from "node:assert/strict";
import test from "node:test";
import {
  hasEngineEnvMarker,
  isEngineCgroupPath,
  isInEngineScope,
  parseCgroupPaths,
} from "../../../dist/application/engine-scope.js";
import { ENGINE_SERVICE_UNIT } from "../../../dist/domain/config.js";

function deps(overrides = {}) {
  return {
    env: {},
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => true,
      readParentPid: () => null,
    },
    readEngineRecord: () => null,
    ...overrides,
  };
}

const ENGINE_RECORD = {
  version: 1,
  pid: 100,
  bootId: "boot-1",
  starttime: "987654",
  startedAt: "2026-12-14T12:00:00.000Z",
};

const ENGINE_PARENTS = new Map([
  [500, 400],
  [400, 100],
  [100, 1],
]);

test("parseCgroupPaths parses cgroup v1 and v2 lines and ignores malformed or relative paths", () => {
  const content = [
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service",
    "1:name=systemd:/system.slice/pi-kit-engine.service/sub.scope",
    "12:memory,cpu:/docker/0123456789abcdef",
    "5:cpu:/",
    "6::/path:with:colons",
    "",
    "malformed-without-colons",
    "7:missing-second-separator",
    "8::",
    "9::relative/path",
    "hierarchy:cpu:/absolute/path",
    ":empty-hierarchy:/absolute/path",
  ].join("\n");

  assert.deepEqual(parseCgroupPaths(content), [
    "/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service",
    "/system.slice/pi-kit-engine.service/sub.scope",
    "/docker/0123456789abcdef",
    "/",
    "/path:with:colons",
  ]);
  assert.deepEqual(parseCgroupPaths(""), []);
  assert.deepEqual(parseCgroupPaths("\n\r\n"), []);
});

test("isEngineCgroupPath matches only an exact pi-kit-engine.service path component", () => {
  assert.equal(ENGINE_SERVICE_UNIT, "pi-kit-engine.service");
  for (const content of [
    "0::/system.slice/pi-kit-engine.service",
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service",
    "1:name=systemd:/system.slice/pi-kit-engine.service",
    "0::/system.slice/pi-kit-engine.service/sub.scope",
  ]) {
    assert.equal(isEngineCgroupPath(parseCgroupPaths(content)), true, content);
  }

  for (const content of [
    "0::/system.slice/pi-kit-engine.service.d",
    "0::/system.slice/pi-kit-engine.service-extra",
    "0::/system.slice/pi-kit-engine.service2",
    "0::/system.slice/pi-kit-update-12345678-1234-1234-1234-123456789012.service",
    "0::/docker/0123456789abcdef",
    "0::/user.slice/user-1000.slice/user@1000.service/init.scope",
    "0::/",
    "garbage",
  ]) {
    assert.equal(isEngineCgroupPath(parseCgroupPaths(content)), false, content);
  }
  assert.equal(isEngineCgroupPath([]), false);
});

test("hasEngineEnvMarker accepts only positive integer pids", () => {
  assert.equal(hasEngineEnvMarker({ PI_KIT_ENGINE_PID: "42" }), true);
  assert.equal(hasEngineEnvMarker({ PI_KIT_ENGINE_PID: " 424242 " }), true);
  for (const value of [undefined, "", " ", "0", "01", "-1", "1.5", "42x", "x"]) {
    const env = value === undefined ? {} : { PI_KIT_ENGINE_PID: value };
    assert.equal(hasEngineEnvMarker(env), false, String(value));
  }
});

test("isInEngineScope detects the environment marker before consulting cgroup or ancestry", () => {
  let cgroupReads = 0;
  let recordReads = 0;
  assert.equal(isInEngineScope(deps({
    env: { PI_KIT_ENGINE_PID: "424242" },
    readSelfCgroup: () => {
      cgroupReads += 1;
      throw new Error("cgroup should not be read");
    },
    readEngineRecord: () => {
      recordReads += 1;
      throw new Error("record should not be read");
    },
  })), true);
  assert.equal(cgroupReads, 0);
  assert.equal(recordReads, 0);

  assert.equal(isInEngineScope(deps({ env: { PI_KIT_ENGINE_PID: "0" } })), false);
});

test("isInEngineScope classifies the current cgroup and ignores similar, transient, docker, and user cgroups", () => {
  for (const content of [
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n",
    "1:name=systemd:/system.slice/pi-kit-engine.service\n",
    "0::/system.slice/pi-kit-engine.service/sub.scope\n",
  ]) {
    let recordReads = 0;
    assert.equal(isInEngineScope(deps({
      readSelfCgroup: () => content,
      readEngineRecord: () => {
        recordReads += 1;
        return null;
      },
    })), true, content);
    assert.equal(recordReads, 0, "cgroup match short-circuits ancestry");
  }

  for (const content of [
    "0::/system.slice/pi-kit-engine.service.d\n",
    "0::/system.slice/pi-kit-update-12345678-1234-1234-1234-123456789012.service\n",
    "0::/docker/0123456789abcdef\n",
    "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n",
    "0::/\n",
    "malformed\n",
    null,
    "",
  ]) {
    assert.equal(isInEngineScope(deps({ readSelfCgroup: () => content })), false, String(content));
  }
  assert.equal(isInEngineScope(deps({
    readSelfCgroup: () => {
      throw new Error("proc unavailable");
    },
  })), false);
});

test("isInEngineScope falls back to live engine-record ancestry when marker and cgroup are absent", () => {
  assert.equal(isInEngineScope(deps({
    readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n",
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: (pid, starttime, bootId) => (
        pid === 100 && starttime === "987654" && bootId === "boot-1"
      ),
      readParentPid: (pid) => ENGINE_PARENTS.get(pid) ?? null,
    },
    readEngineRecord: () => ENGINE_RECORD,
  })), true);

  assert.equal(isInEngineScope(deps({
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: (pid, starttime, bootId) => (
        pid === 100 && starttime === "987654" && bootId === "boot-1"
      ),
      readParentPid: (pid) => ENGINE_PARENTS.get(pid) ?? null,
    },
    readEngineRecord: () => ENGINE_RECORD,
  })), true, "optional readSelfCgroup may be omitted");

  assert.equal(isInEngineScope(deps({
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => false,
      readParentPid: (pid) => ENGINE_PARENTS.get(pid) ?? null,
    },
    readEngineRecord: () => ENGINE_RECORD,
  })), false, "a dead or recycled engine pid is not in scope");

  assert.equal(isInEngineScope(deps({
    liveness: {
      currentBootId: () => "boot-2",
      isAlive: () => true,
      readParentPid: (pid) => ENGINE_PARENTS.get(pid) ?? null,
    },
    readEngineRecord: () => ENGINE_RECORD,
  })), false, "a different boot id is not in scope");
});
