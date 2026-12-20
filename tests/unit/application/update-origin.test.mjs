import assert from "node:assert/strict";
import test from "node:test";
import { detectUpdateOrigin } from "../../../dist/application/update-origin.js";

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

test("engine environment marker classifies in-tree and captures a valid chat id", () => {
  const withChat = detectUpdateOrigin(deps({
    env: { PI_KIT_ENGINE_PID: "42", PI_KIT_CHAT_ID: "chat-123" },
  }));
  assert.deepEqual(withChat, { kind: "in-tree", chatId: "chat-123", sessionId: "chat-123" });

  for (const value of [undefined, "", "bad chat", "x".repeat(129), "chat/id"]) {
    const env = { PI_KIT_ENGINE_PID: "42" };
    if (value !== undefined) env.PI_KIT_CHAT_ID = value;
    assert.deepEqual(detectUpdateOrigin(deps({ env })), {
      kind: "in-tree",
      chatId: null,
      sessionId: null,
    });
  }
  assert.deepEqual(detectUpdateOrigin(deps({ env: { PI_KIT_ENGINE_PID: "0" } })), {
    kind: "terminal",
  });
});

test("engine ancestry with a matching boot id classifies in-tree when the env marker was scrubbed", () => {
  const record = {
    version: 1,
    pid: 100,
    bootId: "boot-1",
    starttime: "987654",
    startedAt: "2026-12-14T12:00:00.000Z",
  };
  const parents = new Map([
    [500, 400],
    [400, 100],
    [100, 1],
  ]);
  const origin = detectUpdateOrigin(deps({
    env: { PI_KIT_CHAT_ID: "chat-9" },
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: (pid, starttime, bootId) => (
        pid === 100 && starttime === "987654" && bootId === "boot-1"
      ),
      readParentPid: (pid) => parents.get(pid) ?? null,
    },
    readEngineRecord: () => record,
  }));
  assert.deepEqual(origin, { kind: "in-tree", chatId: "chat-9", sessionId: "chat-9" });
});

test("a caller inside the engine cgroup is in-tree without an environment marker or engine record", () => {
  const origin = detectUpdateOrigin(deps({
    env: { PI_KIT_CHAT_ID: "chat-cgroup" },
    readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-kit-engine.service\n",
    readEngineRecord: () => null,
  }));
  assert.deepEqual(origin, { kind: "in-tree", chatId: "chat-cgroup", sessionId: "chat-cgroup" });
});

test("an external terminal in an unrelated cgroup remains terminal despite chat id", () => {
  for (const cgroup of [
    "0::/system.slice/pi-kit-engine.service.d\n",
    "0::/system.slice/pi-kit-update-12345678-1234-1234-1234-123456789012.service\n",
    "0::/docker/0123456789abcdef\n",
    "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n",
  ]) {
    assert.deepEqual(detectUpdateOrigin(deps({
      env: { PI_KIT_CHAT_ID: "chat-external" },
      readSelfCgroup: () => cgroup,
      readEngineRecord: () => null,
    })), { kind: "terminal" }, cgroup);
  }
});

test("ancestry ignores boot id mismatches, invalid records, cycles, and plain terminals", () => {
  const record = {
    version: 1,
    pid: 100,
    bootId: "other-boot",
    starttime: "987654",
    startedAt: "2026-12-14T12:00:00.000Z",
  };
  const parents = new Map([
    [500, 400],
    [400, 100],
  ]);
  assert.deepEqual(detectUpdateOrigin(deps({
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => true,
      readParentPid: (pid) => parents.get(pid) ?? null,
    },
    readEngineRecord: () => record,
  })), { kind: "terminal" });
  assert.deepEqual(detectUpdateOrigin(deps({
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => true,
      readParentPid: (pid) => (pid === 500 ? 400 : 500),
    },
    readEngineRecord: () => ({ ...record, bootId: "boot-1" }),
  })), { kind: "terminal" });
  assert.deepEqual(detectUpdateOrigin(deps({
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => false,
      readParentPid: (pid) => parents.get(pid) ?? null,
    },
    readEngineRecord: () => ({ ...record, bootId: "boot-1" }),
  })), { kind: "terminal" }, "a stale record whose pid is dead or recycled must be ignored");
  assert.deepEqual(detectUpdateOrigin(deps({
    currentPid: 500,
    liveness: {
      currentBootId: () => "boot-1",
      isAlive: () => { throw new Error("proc unavailable"); },
      readParentPid: (pid) => parents.get(pid) ?? null,
    },
    readEngineRecord: () => ({ ...record, bootId: "boot-1" }),
  })), { kind: "terminal" });
  assert.deepEqual(detectUpdateOrigin(deps({
    env: { PI_KIT_CHAT_ID: "chat-1" },
    readEngineRecord: () => ({ version: 2 }),
  })), { kind: "terminal" });
});
