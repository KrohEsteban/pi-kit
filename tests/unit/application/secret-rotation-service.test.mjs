import assert from "node:assert/strict";
import test from "node:test";
import { SecretRotationService } from "../../../dist/application/secret-rotation-service.js";

const KEYS = ["PI_KIT_ENGINE_TOKEN", "PI_KIT_WEB_TOKEN", "SEARXNG_SECRET"];

function setup(overrides = {}) {
  const calls = [];
  const generated = overrides.generated ?? [
    "new-engine-secret",
    "new-web-secret",
    "new-searxng-secret",
  ];
  let generateIndex = 0;
  const store = overrides.store ?? {
    readEnv() {
      calls.push("readEnv");
      return new Map([
        ["PI_KIT_ENGINE_TOKEN", "old-engine-secret"],
        ["PI_KIT_WEB_TOKEN", "old-web-secret"],
        ["SEARXNG_SECRET", "old-searxng-secret"],
        ["CLOUDFLARED_TOKEN", "cloudflare-sentinel"],
        ["PI_KIT_WEB_PORT", "7777"],
      ]);
    },
    writeEnv(values) {
      calls.push("writeEnv");
      if (overrides.writeError !== undefined) throw overrides.writeError;
      store.written = new Map(values);
    },
  };
  const sessions = overrides.sessions ?? {
    revokeAll() {
      calls.push("revokeAll");
      if (overrides.revokeError !== undefined) throw overrides.revokeError;
      return { sessionsRevoked: overrides.sessionsRevoked ?? 2, attemptsCleared: 1 };
    },
  };
  const services = overrides.services ?? {
    async restartEngine() {
      calls.push("restartEngine");
      if (overrides.restartError !== undefined) throw overrides.restartError;
      return { restarted: overrides.engineRestarted ?? true };
    },
    async recreateServices(names) {
      calls.push(`recreateServices:${names.join(",")}`);
      if (overrides.recreateError !== undefined) throw overrides.recreateError;
      return { recreated: names };
    },
  };
  const service = new SecretRotationService({
    envFile: "/state/pi-kit/.env",
    store,
    sessions,
    services,
    generateSecret: overrides.generateSecret ?? (() => generated[generateIndex++] ?? "fallback-secret"),
    isInEngineScope: overrides.isInEngineScope ?? (() => false),
    ...(overrides.keys === undefined ? {} : { keys: overrides.keys }),
  });
  return { service, store, calls };
}

test("refuses rotation inside the engine scope before reading env or mutating", async () => {
  const fixture = setup({ isInEngineScope: () => true });
  await assert.rejects(
    () => fixture.service.rotate(),
    (error) => {
      assert.equal(error.code, "secret_rotation_requires_host_terminal");
      assert.equal(error.httpStatus, 409);
      assert.match(error.message, /inside pi-kit-engine\.service/);
      assert.match(error.message, /web chat|chat bash|engine cgroup/);
      assert.match(error.message, /No secrets were changed and no sessions were revoked/);
      assert.match(error.message, /external host terminal/);
      assert.match(error.message, /terminal Pi session outside the engine cgroup/);
      assert.match(error.message, /revokes all web sessions/);
      assert.match(error.message, /current web session becomes invalid and redirects to \/login/);
      assert.match(error.message, /grep '\^PI_KIT_WEB_TOKEN=' ~\/\.pi-kit\/\.env/);
      assert.match(error.message, /never printed or returned/);
      for (const secret of [
        "old-engine-secret",
        "old-web-secret",
        "old-searxng-secret",
        "new-engine-secret",
        "new-web-secret",
        "new-searxng-secret",
      ]) {
        assert.equal(error.message.includes(secret), false, `error must not contain ${secret}`);
      }
      return true;
    },
  );
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.store.written, undefined);
});

test("default engine-scope detection refuses rotation when PI_KIT_ENGINE_PID is set", async () => {
  const previous = process.env.PI_KIT_ENGINE_PID;
  process.env.PI_KIT_ENGINE_PID = "424242";
  try {
    const calls = [];
    const service = new SecretRotationService({
      envFile: "/state/.env",
      store: {
        readEnv: () => {
          calls.push("readEnv");
          return new Map(KEYS.map((key) => [key, "old"]));
        },
        writeEnv: () => calls.push("writeEnv"),
      },
      sessions: { revokeAll: () => { calls.push("revokeAll"); return { sessionsRevoked: 0 }; } },
      services: {
        restartEngine: async () => { calls.push("restartEngine"); return { restarted: true }; },
        recreateServices: async () => { calls.push("recreateServices"); return {}; },
      },
    });
    await assert.rejects(
      () => service.rotate(),
      (error) => error.code === "secret_rotation_requires_host_terminal" && error.httpStatus === 409,
    );
    assert.deepEqual(calls, []);
  } finally {
    if (previous === undefined) delete process.env.PI_KIT_ENGINE_PID;
    else process.env.PI_KIT_ENGINE_PID = previous;
  }
});

test("rotates the three secrets atomically, revokes sessions, restarts services, and returns metadata only", async () => {
  const fixture = setup();
  const result = await fixture.service.rotate();
  assert.deepEqual(fixture.calls, [
    "readEnv",
    "writeEnv",
    "revokeAll",
    "restartEngine",
    "recreateServices:web,searxng",
  ]);
  assert.deepEqual(result, {
    rotated: KEYS,
    envFile: "/state/pi-kit/.env",
    sessionsRevoked: 2,
    restarted: {
      engine: { restarted: true },
      services: ["web", "searxng"],
    },
    warning: null,
  });
  assert.equal(fixture.store.written.get("PI_KIT_ENGINE_TOKEN"), "new-engine-secret");
  assert.equal(fixture.store.written.get("PI_KIT_WEB_TOKEN"), "new-web-secret");
  assert.equal(fixture.store.written.get("SEARXNG_SECRET"), "new-searxng-secret");
  assert.equal(fixture.store.written.get("CLOUDFLARED_TOKEN"), "cloudflare-sentinel");
  assert.equal(fixture.store.written.get("PI_KIT_WEB_PORT"), "7777");

  const serialized = JSON.stringify(result);
  for (const secret of [
    "old-engine-secret",
    "old-web-secret",
    "old-searxng-secret",
    "new-engine-secret",
    "new-web-secret",
    "new-searxng-secret",
  ]) {
    assert.equal(serialized.includes(secret), false, `result must not contain secret ${secret}`);
  }
});

test("fails loudly when the runtime env file is missing", async () => {
  const fixture = setup({
    store: { readEnv: () => null, writeEnv: () => { throw new Error("must not write"); } },
  });
  await assert.rejects(
    () => fixture.service.rotate(),
    (error) => error.code === "runtime_config_missing"
      && /pi-kit start/.test(error.message)
      && /\/state\/pi-kit\/\.env/.test(error.message),
  );
  assert.deepEqual(fixture.calls, []);
});

test("inactive engine still rotates and reports a manual restart warning", async () => {
  const fixture = setup({ engineRestarted: false });
  const result = await fixture.service.rotate();
  assert.deepEqual(result.rotated, KEYS);
  assert.deepEqual(result.restarted.engine, { restarted: false });
  assert.match(result.warning, /not active/);
  assert.match(result.warning, /pi-kit serve|pi-kit restart/);
  assert.equal(fixture.calls.includes("recreateServices:web,searxng"), true);
});

test("generates distinct 64-character hex secrets by default", async () => {
  let written;
  const service = new SecretRotationService({
    envFile: "/state/.env",
    store: {
      readEnv: () => new Map(KEYS.map((key) => [key, "old"])),
      writeEnv: (values) => { written = values; },
    },
    sessions: { revokeAll: () => ({ sessionsRevoked: 0 }) },
    services: {
      restartEngine: async () => ({ restarted: true }),
      recreateServices: async () => ({}),
    },
    isInEngineScope: () => false,
  });
  const result = await service.rotate();
  assert.deepEqual(result.rotated, KEYS);
  const values = KEYS.map((key) => written.get(key));
  for (const value of values) {
    assert.match(value, /^[a-f0-9]{64}$/);
  }
  assert.equal(new Set(values).size, 3);
});

test("rejects non-distinct generated secrets without writing", async () => {
  for (const generated of [
    () => "old-engine-secret",
    () => "same-secret",
  ]) {
    const fixture = setup({ generateSecret: generated });
    await assert.rejects(
      () => fixture.service.rotate(),
      (error) => error.code === "secret_generation_failed" && /no changes were written/.test(error.message),
    );
    assert.deepEqual(fixture.calls, ["readEnv"]);
  }
});

test("wraps write, revocation, and restart failures with actionable errors without leaking secrets", async () => {
  const cases = [
    {
      overrides: { writeError: new Error("disk full old-engine-secret") },
      code: "env_write_failed",
      pattern: /No secrets were changed/,
      expectedCalls: ["readEnv", "writeEnv"],
    },
    {
      overrides: { revokeError: new Error("database locked old-web-secret") },
      code: "session_revocation_failed",
      pattern: /Secrets were rotated.*could not be revoked.*Fix the database.*re-run pi-kit rotate-secrets.*explicitly clear web_sessions.*Restarting does not clear sessions/,
      expectedCalls: ["readEnv", "writeEnv", "revokeAll"],
    },
    {
      overrides: { restartError: new Error("systemctl failed new-engine-secret") },
      code: "secret_rotation_restart_failed",
      pattern: /Secrets were rotated.*Retry with pi-kit restart/,
      expectedCalls: ["readEnv", "writeEnv", "revokeAll", "restartEngine"],
    },
    {
      overrides: { recreateError: new Error("docker compose failed new-web-secret") },
      code: "secret_rotation_restart_failed",
      pattern: /recreating web, searxng failed.*Retry with pi-kit restart/,
      expectedCalls: ["readEnv", "writeEnv", "revokeAll", "restartEngine", "recreateServices:web,searxng"],
    },
  ];
  for (const testCase of cases) {
    const fixture = setup(testCase.overrides);
    await assert.rejects(
      () => fixture.service.rotate(),
      (error) => {
        assert.equal(error.code, testCase.code);
        assert.match(error.message, testCase.pattern);
        assert.match(error.message, /\.env/);
        for (const secret of [
          "old-engine-secret",
          "old-web-secret",
          "old-searxng-secret",
          "new-engine-secret",
          "new-web-secret",
          "new-searxng-secret",
          "new-searxng-secret",
        ]) {
          assert.equal(error.message.includes(secret), false, `error must not contain ${secret}`);
        }
        return true;
      },
    );
    assert.deepEqual(fixture.calls, testCase.expectedCalls);
  }
});
