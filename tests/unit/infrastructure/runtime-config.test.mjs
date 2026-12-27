import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  delegationCredentialStatus,
  ensureRuntimeConfig,
  loadEngineSettings,
  readChatLifecycleConfig,
  readConfiguredLocale,
  readDelegationCredential,
  readDelegationRuntimeConfig,
  readJobRunTimeoutMs,
  readMemoryContextBudget,
  readMemoryContextSectionBudgets,
  readRetentionConfig,
  readSearxngBaseUrl,
  resolveRuntimePaths,
  rotateDelegationCredential,
} from "../../../dist/infrastructure/runtime-config.js";

const DEFAULT_DELEGATION_CONFIG = {
  progressIntervalMs: 180_000,
  stallTimeoutMs: 600_000,
  stallAbortMultiplier: 2,
  maxChangedFiles: 0,
  driftGraceMs: 120_000,
  driftHardMaxChangedFiles: 0,
};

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
  assert.equal(paths.delegationBaseFile, join(paths.home, "delegation", "bases.json"));
  assert.equal(statSync(dirname(paths.delegationBaseFile)).mode & 0o777, 0o700);
  assert.equal(existsSync(join(paths.home, "projects.json")), false, "task project allowlist is no longer seeded");
  for (const file of ["SOUL.md", "USER.md", "AGENTS.md", "memory/MEMORY.md", "memory/wiki/index.md", "memory/history.jsonl"]) {
    assert.ok(existsSync(join(paths.home, file)), `expected ${file}`);
  }
  assert.equal(statSync(join(paths.home, "SOUL.md")).mode & 0o777, 0o600);
  assert.equal(readMemoryContextBudget(paths), 8000);
  assert.equal(readJobRunTimeoutMs(paths), 600_000);
  assert.deepEqual(readDelegationRuntimeConfig(paths), DEFAULT_DELEGATION_CONFIG);
  const config = JSON.parse(readFileSync(paths.configFile, "utf8"));
  assert.equal(config.locale, "es");
  assert.deepEqual(config.memory_context_section_chars, {
    identity: 1000,
    user: 1200,
    rules: 1500,
    memory: 3800,
    wiki: 160,
  });
  assert.equal(config.delegation_progress_interval_seconds, 180);
  assert.equal(config.delegation_stall_timeout_seconds, 600);
  assert.equal(config.delegation_stall_abort_multiplier, 2);
  assert.equal(config.delegation_max_changed_files, 0);
  assert.equal(config.delegation_drift_grace_seconds, 120);
  assert.equal(config.delegation_drift_hard_max_changed_files, 0);
  assert.equal(config.job_run_timeout_seconds, 600);
  assert.equal(config.session_retention_days, 0);
  assert.equal(config.agent_run_retention_days, 0);
  assert.equal(config.memory_history_retention_days, 0);
  assert.equal(config.artifact_retention_days, 0);
  assert.equal(paths.artifactsDirectory, join(paths.home, "artifacts"));
  assert.equal(paths.archiveDirectory, join(paths.home, "archive"));
  assert.equal(paths.stateDirectory, join(paths.home, "state"));
  assert.equal(paths.databaseFile, join(paths.home, "state", "pi-kit.sqlite"));
  assert.equal(statSync(paths.stateDirectory).mode & 0o777, 0o700);
  assert.equal(paths.tasksDirectory, join(paths.home, "tasks"));
  assert.equal(existsSync(paths.tasksDirectory), true);
  assert.equal(statSync(paths.tasksDirectory).mode & 0o777, 0o700);
  assert.equal("review_rework_rounds" in config, false, "retired review_rework_rounds is not seeded");
});

test("rejects incoherent memory context section budgets at config load", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  writeFileSync(paths.configFile, JSON.stringify({
    version: 1,
    memory_context_max_chars: 8000,
    memory_context_section_chars: {
      identity: 800,
      user: 600,
      rules: 2500,
      memory: 3800,
      wiki: 160,
    },
  }));
  for (const read of [readMemoryContextBudget, readMemoryContextSectionBudgets, (value) => loadEngineSettings(value)]) {
    assert.throws(
      () => read(paths),
      (error) => error.code === "invalid_memory_context_budget"
        && /memory_context_max_chars \(8000\)/.test(error.message)
        && /non-pinned section budgets total 7700/.test(error.message)
        && /at least 8005/.test(error.message)
        && /memory_context_section_chars/.test(error.message),
    );
  }
  writeFileSync(paths.configFile, JSON.stringify({
    version: 1,
    memory_context_max_chars: 8000,
    memory_context_section_chars: {
      identity: 1000,
      user: 1200,
      rules: 1500,
      memory: 3800,
      wiki: 160,
    },
  }));
  assert.equal(readMemoryContextBudget(paths), 8000);
  assert.equal(readMemoryContextSectionBudgets(paths).rules, 1500);
});

test("preserves existing tokens on repeated initialization", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const original = readFileSync(paths.envFile, "utf8");
  ensureRuntimeConfig(paths);
  assert.equal(readFileSync(paths.envFile, "utf8"), original);
});

test("preserves operator comments, blank lines, non-standard keys, and unrelated keys", (t) => {
  const paths = temporaryHome(t);
  const engineToken = "a".repeat(64);
  writeFileSync(paths.envFile, [
    "# operator note",
    "",
    `PI_KIT_ENGINE_TOKEN=${engineToken}`,
    "PI_KIT_WEB_TOKEN=web-token",
    "lowercase_key=preserved",
    "CUSTOM_OPERATOR_KEY=keep-me-too",
    "",
  ].join("\n"), { mode: 0o644 });

  ensureRuntimeConfig(paths);

  const env = readFileSync(paths.envFile, "utf8");
  const lines = env.split("\n");
  assert.equal(lines[0], "# operator note");
  assert.equal(lines[1], "");
  assert.equal(lines[2], `PI_KIT_ENGINE_TOKEN=${engineToken}`);
  assert.equal(lines[3], "PI_KIT_WEB_TOKEN=web-token");
  assert.equal(lines[4], "lowercase_key=preserved");
  assert.equal(lines[5], "CUSTOM_OPERATOR_KEY=keep-me-too");
  assert.match(env, /^PI_KIT_ENGINE_BIND=10\.102\.0\.1$/m);
  assert.match(env, /^PI_KIT_WEB_PORT=7777$/m);
  assert.match(env, /^SEARXNG_SECRET=[a-f0-9]{64}$/m);
  assert.equal(statSync(paths.envFile).mode & 0o777, 0o600);

  ensureRuntimeConfig(paths);
  assert.equal(readFileSync(paths.envFile, "utf8"), env);
});

test("does not silently heal a missing web token in an existing env file", (t) => {
  const paths = temporaryHome(t);
  writeFileSync(paths.envFile, [
    "# keep me",
    `PI_KIT_ENGINE_TOKEN=${"a".repeat(64)}`,
    "lowercase_key=preserved",
    "",
  ].join("\n"));

  assert.throws(
    () => loadEngineSettings(paths),
    (error) => error.code === "invalid_web_token" && /PI_KIT_WEB_TOKEN/.test(error.message),
  );
  const env = readFileSync(paths.envFile, "utf8");
  assert.doesNotMatch(env, /^PI_KIT_WEB_TOKEN=/m);
  assert.match(env, /^# keep me$/m);
  assert.match(env, /^lowercase_key=preserved$/m);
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
  assert.equal(settings.webToken.length, 64);
  assert.equal(settings.home, paths.home);
});

test("engine settings fail loudly when the web token is empty or missing", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  const original = readFileSync(paths.envFile, "utf8");
  writeFileSync(paths.envFile, original.replace(/^PI_KIT_WEB_TOKEN=.*$/m, "PI_KIT_WEB_TOKEN="));
  assert.throws(
    () => loadEngineSettings(paths),
    (error) => error.code === "invalid_web_token" && /PI_KIT_WEB_TOKEN/.test(error.message),
  );
  writeFileSync(paths.envFile, original.replace(/^PI_KIT_WEB_TOKEN=.*\n/m, ""));
  assert.throws(
    () => loadEngineSettings(paths),
    (error) => error.code === "invalid_web_token" && /PI_KIT_WEB_TOKEN/.test(error.message),
  );
  writeFileSync(paths.envFile, original);
  assert.throws(
    () => loadEngineSettings(paths, { PI_KIT_WEB_TOKEN: "" }),
    (error) => error.code === "invalid_web_token",
  );
  assert.throws(
    () => loadEngineSettings(paths, { PI_KIT_WEB_TOKEN: "   " }),
    (error) => error.code === "invalid_web_token",
  );
  const shortToken = loadEngineSettings(paths, { PI_KIT_WEB_TOKEN: "fixture-web-token" });
  assert.equal(shortToken.webToken, "fixture-web-token");
});

test("reads and validates chat lifecycle configuration", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.deepEqual(readChatLifecycleConfig(paths), {
    idleTimeoutMs: 900_000,
    maxResidentChats: 8,
  });
  writeFileSync(paths.configFile, JSON.stringify({ chat_idle_timeout_seconds: 0.5, max_resident_chats: 3 }));
  assert.deepEqual(readChatLifecycleConfig(paths), {
    idleTimeoutMs: 500,
    maxResidentChats: 3,
  });
  writeFileSync(paths.configFile, JSON.stringify({ auto_compaction: false }));
  assert.deepEqual(readChatLifecycleConfig(paths), {
    idleTimeoutMs: 900_000,
    maxResidentChats: 8,
  }, "retired auto_compaction key is ignored");
  writeFileSync(paths.configFile, JSON.stringify({ chat_idle_timeout_seconds: 0 }));
  assert.throws(() => readChatLifecycleConfig(paths), /chat_idle_timeout_seconds must be a positive number/);
  writeFileSync(paths.configFile, JSON.stringify({ max_resident_chats: 0 }));
  assert.throws(() => readChatLifecycleConfig(paths), /max_resident_chats must be a positive integer/);
  writeFileSync(paths.configFile, JSON.stringify({ max_resident_chats: 1.5 }));
  assert.throws(() => readChatLifecycleConfig(paths), /max_resident_chats must be a positive integer/);
});


test("reads and validates the job run timeout in fractional seconds", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.equal(readJobRunTimeoutMs(paths), 600_000);
  writeFileSync(paths.configFile, JSON.stringify({ locale: "es" }));
  assert.equal(readJobRunTimeoutMs(paths), 600_000);
  writeFileSync(paths.configFile, JSON.stringify({ job_run_timeout_seconds: 0.05 }));
  assert.equal(readJobRunTimeoutMs(paths), 50);
  writeFileSync(paths.configFile, JSON.stringify({ job_run_timeout_seconds: 12.5 }));
  assert.equal(readJobRunTimeoutMs(paths), 12_500);
  for (const invalid of [0, -1, "600", null, true]) {
    writeFileSync(paths.configFile, JSON.stringify({ job_run_timeout_seconds: invalid }));
    assert.throws(
      () => readJobRunTimeoutMs(paths),
      (error) => error.code === "invalid_job_run_timeout"
        && /job_run_timeout_seconds must be a positive number/.test(error.message),
    );
  }
  for (const invalid of [1e308, 2_147_483.648, 1e15]) {
    writeFileSync(paths.configFile, JSON.stringify({ job_run_timeout_seconds: invalid }));
    assert.throws(
      () => readJobRunTimeoutMs(paths),
      (error) => error.code === "invalid_job_run_timeout"
        && /job_run_timeout_seconds must be a positive number/.test(error.message),
      String(invalid),
    );
  }
  writeFileSync(paths.configFile, JSON.stringify({ job_run_timeout_seconds: 2_147_483.647 }));
  assert.equal(readJobRunTimeoutMs(paths), 2_147_483_647);
  writeFileSync(paths.configFile, "{ not json");
  assert.throws(() => readJobRunTimeoutMs(paths), /config\.json is not valid JSON/);
});

test("reads the configured locale and falls back to es", (t) => {
  const paths = temporaryHome(t);
  assert.equal(readConfiguredLocale(paths), "es");
  ensureRuntimeConfig(paths);
  assert.equal(readConfiguredLocale(paths), "es");

  writeFileSync(paths.configFile, JSON.stringify({ locale: "en" }));
  assert.equal(readConfiguredLocale(paths), "en");
  writeFileSync(paths.configFile, JSON.stringify({ locale: "es" }));
  assert.equal(readConfiguredLocale(paths), "es");
  writeFileSync(paths.configFile, JSON.stringify({}));
  assert.equal(readConfiguredLocale(paths), "es");

  for (const invalid of ["fr", "EN", null, true, 1, "", [], {}]) {
    writeFileSync(paths.configFile, JSON.stringify({ locale: invalid }));
    assert.equal(readConfiguredLocale(paths), "es", `locale=${JSON.stringify(invalid)} must fall back to es`);
  }

  writeFileSync(paths.configFile, "{ not json");
  assert.throws(
    () => readConfiguredLocale(paths),
    (error) => error.code === "invalid_config" && /config\.json is not valid JSON/.test(error.message),
  );
  writeFileSync(paths.configFile, "[]");
  assert.throws(
    () => readConfiguredLocale(paths),
    (error) => error.code === "invalid_config" && /config\.json must contain an object/.test(error.message),
  );
});

test("reads and validates the delegation progress interval in fractional seconds", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);
  assert.deepEqual(readDelegationRuntimeConfig(paths), DEFAULT_DELEGATION_CONFIG);

  writeFileSync(paths.configFile, JSON.stringify({ locale: "es" }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), DEFAULT_DELEGATION_CONFIG);

  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 0.05 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, progressIntervalMs: 50 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 2.5 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, progressIntervalMs: 2_500 });

  for (const invalid of [0, -1, "180", null, true, 1e308, 1e15, 2_147_483.648]) {
    writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: invalid }));
    assert.throws(
      () => readDelegationRuntimeConfig(paths),
      (error) => error.code === "invalid_delegation_progress_interval"
        && /delegation_progress_interval_seconds must be a positive number/.test(error.message),
    );
  }
  writeFileSync(paths.configFile, JSON.stringify({ delegation_progress_interval_seconds: 2_147_483.647 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, progressIntervalMs: 2_147_483_647 });
  writeFileSync(paths.configFile, "{ not json");
  assert.throws(() => readDelegationRuntimeConfig(paths), /config\.json is not valid JSON/);
});

test("reads and validates delegation supervision configuration", (t) => {
  const paths = temporaryHome(t);
  ensureRuntimeConfig(paths);

  writeFileSync(paths.configFile, JSON.stringify({
    delegation_stall_timeout_seconds: 0.2,
    delegation_stall_abort_multiplier: 1.5,
    delegation_max_changed_files: 0,
    delegation_drift_grace_seconds: 0.25,
    delegation_drift_hard_max_changed_files: 0,
  }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), {
    progressIntervalMs: 180_000,
    stallTimeoutMs: 200,
    stallAbortMultiplier: 1.5,
    maxChangedFiles: 0,
    driftGraceMs: 250,
    driftHardMaxChangedFiles: 0,
  });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_stall_timeout_seconds: 0 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, stallTimeoutMs: 0 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_max_changed_files: 30 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, maxChangedFiles: 30 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_drift_hard_max_changed_files: 60 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), { ...DEFAULT_DELEGATION_CONFIG, driftHardMaxChangedFiles: 60 });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_max_changed_files: 30, delegation_drift_hard_max_changed_files: 60 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), {
    ...DEFAULT_DELEGATION_CONFIG,
    maxChangedFiles: 30,
    driftHardMaxChangedFiles: 60,
  });

  writeFileSync(paths.configFile, JSON.stringify({ delegation_max_changed_files: 0, delegation_drift_hard_max_changed_files: 20 }));
  assert.deepEqual(readDelegationRuntimeConfig(paths), {
    ...DEFAULT_DELEGATION_CONFIG,
    maxChangedFiles: 0,
    driftHardMaxChangedFiles: 20,
  });

  const invalidCases = [
    ["delegation_stall_timeout_seconds", ["1", null, true, -1, 1e308], "invalid_delegation_stall_timeout"],
    ["delegation_stall_abort_multiplier", ["2", null, true, 0, 0.5, 1e308], "invalid_delegation_stall_abort_multiplier"],
    ["delegation_max_changed_files", ["30", null, true, -1, 1.5, 1e308], "invalid_delegation_max_changed_files"],
    ["delegation_drift_grace_seconds", ["120", null, true, -1, 1e308], "invalid_delegation_drift_grace"],
    ["delegation_drift_hard_max_changed_files", ["60", null, true, -1, 1.5, 1e308], "invalid_delegation_drift_hard_max_changed_files"],
  ];
  for (const [key, values, code] of invalidCases) {
    for (const value of values) {
      writeFileSync(paths.configFile, JSON.stringify({ [key]: value }));
      assert.throws(
        () => readDelegationRuntimeConfig(paths),
        (error) => error.code === code,
        `${key}=${JSON.stringify(value)} must fail with ${code}`,
      );
    }
  }

  for (const [soft, hard] of [[30, 30], [30, 20], [1, 1]]) {
    writeFileSync(paths.configFile, JSON.stringify({
      delegation_max_changed_files: soft,
      delegation_drift_hard_max_changed_files: hard,
    }));
    assert.throws(
      () => readDelegationRuntimeConfig(paths),
      (error) => error.code === "invalid_delegation_drift_limits",
    );
  }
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

test("reads and validates retention configuration with disabled defaults", (t) => {
  const paths = temporaryHome(t);
  assert.deepEqual(readRetentionConfig(paths), {
    sessionRetentionDays: 0,
    agentRunRetentionDays: 0,
    memoryHistoryRetentionDays: 0,
    artifactRetentionDays: 0,
  });
  ensureRuntimeConfig(paths);
  assert.deepEqual(readRetentionConfig(paths), {
    sessionRetentionDays: 0,
    agentRunRetentionDays: 0,
    memoryHistoryRetentionDays: 0,
    artifactRetentionDays: 0,
  });
  writeFileSync(paths.configFile, JSON.stringify({
    session_retention_days: 30,
    agent_run_retention_days: 0.5,
    memory_history_retention_days: 7,
    artifact_retention_days: 1.5,
  }));
  assert.deepEqual(readRetentionConfig(paths), {
    sessionRetentionDays: 30,
    agentRunRetentionDays: 0.5,
    memoryHistoryRetentionDays: 7,
    artifactRetentionDays: 1.5,
  });
  for (const [key, code] of [
    ["session_retention_days", "invalid_session_retention"],
    ["agent_run_retention_days", "invalid_agent_run_retention"],
    ["memory_history_retention_days", "invalid_memory_history_retention"],
    ["artifact_retention_days", "invalid_artifact_retention"],
  ]) {
    for (const invalid of [-1, "30", null, true, 1e308]) {
      writeFileSync(paths.configFile, JSON.stringify({ [key]: invalid }));
      assert.throws(
        () => readRetentionConfig(paths),
        (error) => error.code === code && new RegExp(`${key} must be a finite non-negative number`).test(error.message),
        `${key}=${JSON.stringify(invalid)}`,
      );
    }
  }
  writeFileSync(paths.configFile, "{ not json");
  assert.throws(() => readRetentionConfig(paths), /config\.json is not valid JSON/);
});
