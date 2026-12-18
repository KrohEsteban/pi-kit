import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  delegationCredentialStatus,
  ensureRuntimeConfig,
  loadEngineSettings,
  readChatLifecycleConfig,
  readDelegationCredential,
  readDelegationRuntimeConfig,
  readMemoryContextBudget,
  readReviewReworkRounds,
  readSearxngBaseUrl,
  resolveRuntimePaths,
  rotateDelegationCredential,
} from "../../../dist/infrastructure/runtime-config.js";

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-config-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return resolveRuntimePaths({ PI_KIT_HOME: home });
}

test("creates only runtime state and owner-only secrets", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const env = readFileSync(paths.envFile, "utf8");
  assert.match(env, /PI_KIT_ENGINE_TOKEN=[a-f0-9]{64}/);
  assert.match(env, /PI_KIT_WEB_TOKEN=[a-f0-9]{64}/);
  assert.equal(statSync(paths.envFile).mode & 0o777, 0o600);
  assert.equal(statSync(paths.agentRunsDirectory).mode & 0o777, 0o700);
  assert.equal(existsSync(join(paths.home, "projects.json")), false, "task project allowlist is no longer seeded");
  for (const file of ["SOUL.md", "USER.md", "AGENTS.md", "memory/MEMORY.md", "memory/wiki/index.md", "memory/history.jsonl"]) {
    assert.ok(existsSync(join(paths.home, file)), `expected ${file}`);
  }
  assert.equal(statSync(join(paths.home, "SOUL.md")).mode & 0o777, 0o600);
  assert.equal(readMemoryContextBudget(paths), 8000);
  assert.equal(readReviewReworkRounds(paths), 3);
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 180_000 });
  const config = JSON.parse(readFileSync(paths.configFile, "utf8"));
  assert.equal(config.delegation_progress_interval_seconds, 180);
});

test("preserves existing tokens on repeated initialization", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const original = readFileSync(paths.envFile, "utf8");
  ensureRuntimeConfig(paths);
  assert.equal(readFileSync(paths.envFile, "utf8"), original);
});

test("resolves the SearXNG base URL from env or runtime env file", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.equal(readSearxngBaseUrl(paths, {}), "http://127.0.0.1:8888");
  assert.equal(readSearxngBaseUrl(paths, { PI_KIT_SEARXNG_URL: "http://example.test:9999/" }), "http://example.test:9999");
  const env = readFileSync(paths.envFile, "utf8")
    .replace(/^PI_KIT_SEARXNG_BIND=.*/m, "PI_KIT_SEARXNG_BIND=0.0.0.0")
    .replace(/^PI_KIT_SEARXNG_PORT=.*/m, "PI_KIT_SEARXNG_PORT=9999");
  writeFileSync(paths.envFile, env);
  assert.equal(readSearxngBaseUrl(paths, {}), "http://127.0.0.1:9999");
});

test("loads engine settings without exposing tokens in paths", (t) => {
  const paths = temporaryHome(t);
  const settings = loadEngineSettings(paths);
  assert.equal(settings.port, 8787);
  assert.equal(settings.bind, "10.102.0.1");
  assert.equal(settings.token.length, 64);
  assert.equal(settings.home, paths.home);
});

test("reads and validates chat lifecycle configuration", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.deepEqual(readChatLifecycleConfig(paths), { idleTimeoutMs: 900_000, maxResidentChats: 8 });
  writeFileSync(paths.configFile, JSON.stringify({ chat_idle_timeout_seconds: 0.5, max_resident_chats: 3 }));
  assert.deepEqual(readChatLifecycleConfig(paths), { idleTimeoutMs: 500, maxResidentChats: 3 });
  writeFileSync(paths.configFile, JSON.stringify({ chat_idle_timeout_seconds: 0 }));
  assert.throws(() => readChatLifecycleConfig(paths), /chat_idle_timeout_seconds must be a positive number/);
  writeFileSync(paths.configFile, JSON.stringify({ max_resident_chats: 0 }));
  assert.throws(() => readChatLifecycleConfig(paths), /max_resident_chats must be a positive integer/);
  writeFileSync(paths.configFile, JSON.stringify({ max_resident_chats: 1.5 }));
  assert.throws(() => readChatLifecycleConfig(paths), /max_resident_chats must be a positive integer/);

  writeFileSync(paths.configFile, JSON.stringify({ review_rework_rounds: 5 }));
  assert.equal(readReviewReworkRounds(paths), 5);
  writeFileSync(paths.configFile, JSON.stringify({ review_rework_rounds: 0 }));
  assert.throws(() => readReviewReworkRounds(paths), /review_rework_rounds must be a positive integer/);
  writeFileSync(paths.configFile, JSON.stringify({ review_rework_rounds: 1.5 }));
  assert.throws(() => readReviewReworkRounds(paths), /review_rework_rounds must be a positive integer/);
});


test("reads and validates the delegation progress interval in fractional seconds", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 180_000 });

  writeFileSync(paths.configFile, JSON.stringify({ locale: "es" }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 180_000 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 0.05 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 50 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 2.5 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 2_500 });

  for (const invalid of [0, -1, "180", null, true, 1e308, 1e15, 2_147_483.648]) {
    writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: invalid }));
    assert.throws(
      () => readDelegationRuntimeConfig(paths),
      (error) => error.code === "invalid_delegation_progress_interval"
        && /delegation_progress_interval_seconds must be a positive number/.test(error.message),
    );
  }
  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 2_147_483.647 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { progressIntervalMs: 2_147_483_647 });
  writeFileSync(paths.configFile, "{ not json");
  assert.throws(() => readDelegationRuntimeConfig(paths), /config\.json is not valid JSON/);
});

test("rotates and reads the local delegation credential with owner-only permissions", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const first = rotateDelegationCredential(paths, "http://127.0.0.1:9999/");
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(statSync(paths.runDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(paths.delegationCredentialFile).mode & 0o777, 0o600);
  const credential = readDelegationCredential(paths);
  assert.equal(credential.url, "http://127.0.0.1:9999");
  assert.equal(credential.token, first);
  assert.equal(delegationCredentialStatus(paths).ok, true);

  const second = rotateDelegationCredential(paths, "http://127.0.0.1:9999");
  assert.notEqual(second, first);
  assert.equal(readDelegationCredential(paths).token, second);

  chmodSync(paths.delegationCredentialFile, 0o644);
  assert.throws(() => readDelegationCredential(paths), /permissions are too broad/);
  assert.equal(delegationCredentialStatus(paths).ok, false);
  chmodSync(paths.delegationCredentialFile, 0o600);

  chmodSync(paths.runDirectory, 0o755);
  assert.throws(() => readDelegationCredential(paths), /permissions are too broad/);
  assert.equal(delegationCredentialStatus(paths).ok, false);
  chmodSync(paths.runDirectory, 0o700);

  writeFileSync(paths.delegationCredentialFile, "not json\n", { mode: 0o600 });
  assert.throws(() => readDelegationCredential(paths), /not valid JSON/);
  assert.equal(delegationCredentialStatus(paths).ok, false);
});

test("missing delegation credential reports an actionable error", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.throws(() => readDelegationCredential(paths), /Start the pi-kit engine \(pi-kit start\) or run pi-kit doctor/);
  const status = delegationCredentialStatus(paths);
  assert.equal(status.ok, false);
  assert.match(status.detail, /pi-kit start/);
});
