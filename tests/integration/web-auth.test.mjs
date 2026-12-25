import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SecretRotationService } from "../../dist/application/secret-rotation-service.js";
import { readEnvValues, updateEnvFileAtomic } from "../../dist/infrastructure/env-file.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { WebSessionRepository } from "../../dist/infrastructure/web-session-repository.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function createContext(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-web-auth-"));
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  mkdirSync(bin, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home, HOME: directory });
  ensureRuntimeConfig(paths);
  const initialEnv = readEnvValues(paths.envFile);
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  const context = {
    directory,
    bin,
    home,
    paths,
    port: 25_000 + Math.floor(Math.random() * 2_000),
    engineToken: initialEnv.get("PI_KIT_ENGINE_TOKEN"),
    webToken: initialEnv.get("PI_KIT_WEB_TOKEN"),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });
  return context;
}

async function startEngine(context) {
  const env = {
    ...process.env,
    PATH: `${context.bin}:${process.env.PATH}`,
    PI_KIT_HOME: context.home,
    HOME: context.directory,
    PI_KIT_ENGINE_BIND: "127.0.0.1",
    PI_KIT_ENGINE_PORT: String(context.port),
  };
  delete env.PI_KIT_ENGINE_TOKEN;
  delete env.PI_KIT_WEB_TOKEN;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => (await fetch(`${context.baseUrl}/healthz`)).ok, "engine health");
  return child;
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function headers(token, json = true) {
  const result = { authorization: `Bearer ${token}` };
  if (json) result["content-type"] = "application/json";
  return result;
}

async function postJson(context, path, token, body) {
  return fetch(`${context.baseUrl}${path}`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify(body),
  });
}

test("engine issues, validates, throttles, persists, and revokes web sessions", { timeout: 60_000 }, async (t) => {
  const context = createContext(t);
  await startEngine(context);
  let engineToken = context.engineToken;
  let webToken = context.webToken;

  for (const [path, body] of [
    ["/v1/auth/login", { token: webToken, clientKey: "client-1" }],
    ["/v1/auth/session", { sessionId: "any-session" }],
    ["/v1/auth/logout", { sessionId: "any-session" }],
  ]) {
    const unauthorized = await fetch(`${context.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(unauthorized.status, 401, `${path} requires the engine bearer token`);
    assert.equal((await unauthorized.json()).code, "unauthorized");
  }

  const login = await postJson(context, "/v1/auth/login", engineToken, {
    token: webToken,
    clientKey: "198.51.100.10",
  });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("cache-control"), "no-store");
  const loginBody = await login.json();
  assert.match(loginBody.sessionId, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(loginBody.maxAgeSeconds, 7 * 24 * 60 * 60);
  assert.ok(loginBody.expiresAt > Date.now());
  assert.equal(JSON.stringify(loginBody).includes(webToken), false);

  const rawDatabase = new DatabaseSync(context.paths.databaseFile, { readOnly: true });
  try {
    const rows = rawDatabase.prepare("SELECT id_hash FROM web_sessions").all();
    assert.ok(rows.length >= 1);
    assert.equal(rows.some((row) => row.id_hash === loginBody.sessionId), false);
  } finally {
    rawDatabase.close();
  }

  const validation = await postJson(context, "/v1/auth/session", engineToken, { sessionId: loginBody.sessionId });
  assert.equal(validation.status, 200);
  assert.equal(validation.headers.get("cache-control"), "no-store");
  assert.deepEqual(await validation.json(), { valid: true, expiresAt: loginBody.expiresAt });

  for (const invalidSession of ["unknown-session-id", "has spaces"]) {
    const response = await postJson(context, "/v1/auth/session", engineToken, { sessionId: invalidSession });
    assert.equal(response.status, 401, invalidSession);
    assert.equal((await response.json()).code, "unauthorized");
  }
  for (const path of ["/v1/auth/login", "/v1/auth/session", "/v1/auth/logout"]) {
    const missing = await postJson(context, path, engineToken, {});
    assert.equal(missing.status, 400, path);
    assert.equal((await missing.json()).code, "invalid_auth_request");
  }
  const oversized = await postJson(context, "/v1/auth/login", engineToken, {
    token: "x".repeat(5_000),
    clientKey: "client",
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, "body_too_large");

  const wrong = await postJson(context, "/v1/auth/login", engineToken, {
    token: "wrong-token",
    clientKey: "198.51.100.11",
  });
  assert.equal(wrong.status, 401);
  const wrongBody = await wrong.json();
  assert.equal(wrongBody.code, "unauthorized");
  assert.equal(wrongBody.message, "Unauthorized");

  const logout = await postJson(context, "/v1/auth/logout", engineToken, { sessionId: loginBody.sessionId });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { revoked: true });
  const revokedValidation = await postJson(context, "/v1/auth/session", engineToken, { sessionId: loginBody.sessionId });
  assert.equal(revokedValidation.status, 401);
  const repeatLogout = await postJson(context, "/v1/auth/logout", engineToken, { sessionId: loginBody.sessionId });
  assert.equal(repeatLogout.status, 200);
  assert.deepEqual(await repeatLogout.json(), { revoked: false });

  const throttledKey = "203.0.113.55";
  for (let index = 0; index < 5; index += 1) {
    const failure = await postJson(context, "/v1/auth/login", engineToken, {
      token: "wrong-token",
      clientKey: throttledKey,
    });
    assert.equal(failure.status, 401, `attempt ${index + 1}`);
  }
  const blocked = await postJson(context, "/v1/auth/login", engineToken, {
    token: webToken,
    clientKey: throttledKey,
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("cache-control"), "no-store");
  const retryAfter = Number(blocked.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 900, `retry-after=${retryAfter}`);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.code, "login_rate_limited");
  assert.equal(JSON.stringify(blockedBody).includes(webToken), false);

  const isolated = await postJson(context, "/v1/auth/login", engineToken, {
    token: webToken,
    clientKey: "203.0.113.56",
  });
  assert.equal(isolated.status, 200);
  const sessionB = (await isolated.json()).sessionId;

  // Sessions and throttle state survive an engine restart.
  const firstChild = context.children.at(-1);
  await stopEngine(firstChild);
  await startEngine(context);
  const survived = await postJson(context, "/v1/auth/session", engineToken, { sessionId: sessionB });
  assert.equal(survived.status, 200);
  assert.equal((await survived.json()).valid, true);
  const persistedThrottle = await postJson(context, "/v1/auth/login", engineToken, {
    token: webToken,
    clientKey: throttledKey,
  });
  assert.equal(persistedThrottle.status, 429);

  // Rotating secrets revokes live sessions and clears throttle state.
  const rotationService = new SecretRotationService({
    envFile: context.paths.envFile,
    store: {
      readEnv: () => readEnvValues(context.paths.envFile),
      writeEnv: (values) => updateEnvFileAtomic(context.paths.envFile, values),
    },
    sessions: {
      revokeAll: () => {
        const repository = new WebSessionRepository(context.paths.databaseFile);
        try {
          return repository.revokeAll();
        } finally {
          repository.close();
        }
      },
    },
    services: {
      restartEngine: async () => ({ restarted: false }),
      recreateServices: async () => ({ recreated: ["web", "searxng"] }),
    },
    isInEngineScope: () => false,
  });
  const rotation = await rotationService.rotate();
  assert.ok(rotation.sessionsRevoked >= 1);
  const serializedRotation = JSON.stringify(rotation);
  assert.equal(serializedRotation.includes(webToken), false);
  assert.equal(serializedRotation.includes(engineToken), false);

  const invalidated = await postJson(context, "/v1/auth/session", engineToken, { sessionId: sessionB });
  assert.equal(invalidated.status, 401);

  const newEnv = readEnvValues(context.paths.envFile);
  const newEngineToken = newEnv.get("PI_KIT_ENGINE_TOKEN");
  const newWebToken = newEnv.get("PI_KIT_WEB_TOKEN");
  assert.ok(newEngineToken && newEngineToken !== engineToken);
  assert.ok(newWebToken && newWebToken !== webToken);
  assert.equal(serializedRotation.includes(newEngineToken), false);
  assert.equal(serializedRotation.includes(newWebToken), false);

  await stopEngine(context.children.at(-1));
  await startEngine(context);

  const oldEngineAuth = await fetch(`${context.baseUrl}/v1/locale`, { headers: headers(engineToken) });
  assert.equal(oldEngineAuth.status, 401);
  const oldWebLogin = await postJson(context, "/v1/auth/login", newEngineToken, {
    token: webToken,
    clientKey: throttledKey,
  });
  assert.equal(oldWebLogin.status, 401, "throttle state was cleared and the old token is rejected");
  const newWebLogin = await postJson(context, "/v1/auth/login", newEngineToken, {
    token: newWebToken,
    clientKey: throttledKey,
  });
  assert.equal(newWebLogin.status, 200);
});
