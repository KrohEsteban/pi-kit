import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS,
  DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES,
  DEFAULT_DELEGATION_MAX_CHANGED_FILES,
  DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS,
  DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER,
  DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS,
  DEFAULT_AGENT_RUN_RETENTION_DAYS,
  DEFAULT_ARTIFACT_RETENTION_DAYS,
  DEFAULT_JOB_RUN_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESIDENT_CHATS,
  DEFAULT_MEMORY_HISTORY_RETENTION_DAYS,
  DEFAULT_SESSION_RETENTION_DAYS,
  MAX_PROGRESS_INTERVAL_MS,
  type ChatLifecycleConfig,
  type DelegationRuntimeConfig,
  type EngineSettings,
  type RetentionConfig,
  type RuntimePaths,
} from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_MEMORY_CONTEXT_SECTION_CHARS,
  MEMORY_CONTEXT_SECTION_SPECS,
  resolveMemoryContextSectionBudgets,
  type MemoryContextSectionBudgets,
} from "../domain/memory.js";
import { DEFAULT_LOCALE, isLocale, type Locale } from "../i18n/catalogs.js";
import {
  DEFAULT_MEMORY_CONTEXT_CHARS,
  MIN_MEMORY_CONTEXT_CHARS,
} from "../application/memory-service.js";
import { resolveSupervisionConfig } from "../application/pi-child.js";
import { parseEnvValues, updateEnvFileAtomic, writeEnvFileAtomic } from "./env-file.js";
import { migrateDatabaseLocation } from "./database-migration.js";
import { MemoryStore } from "./memory-store.js";

const DEFAULT_ENGINE_PORT = 8787;

function writeAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode });
  renameSync(temporary, path);
  chmodSync(path, mode);
}

function parseEnv(content: string): Map<string, string> {
  return parseEnvValues(content);
}

function token(): string {
  return randomBytes(32).toString("hex");
}

export function resolveRuntimePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
  const home = resolve(env.PI_KIT_HOME ?? join(homedir(), ".pi-kit"));
  const userHome = resolve(env.HOME ?? homedir());
  const configuredAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  const agentDirectory = configuredAgentDir !== undefined && configuredAgentDir !== ""
    ? resolve(configuredAgentDir)
    : join(userHome, ".pi", "agent");
  return {
    home,
    userHome,
    agentDirectory,
    envFile: join(home, ".env"),
    configFile: join(home, "config.json"),
    sessionsDirectory: join(home, "sessions"),
    agentRunsDirectory: join(home, "agent-runs"),
    memoryDirectory: join(home, "memory"),
    artifactsDirectory: join(home, "artifacts"),
    tasksDirectory: join(home, "tasks"),
    archiveDirectory: join(home, "archive"),
    stateDirectory: join(home, "state"),
    databaseFile: join(home, "state", "pi-kit.sqlite"),
    serviceFile: join(userHome, ".config", "systemd", "user", "pi-kit-engine.service"),
    launcherFile: join(userHome, ".local", "bin", "pi-kit"),
    runDirectory: join(home, "run"),
    memoryHealthStateFile: join(home, "run", "memory-health.json"),
    delegationCredentialFile: join(home, "run", "delegation.json"),
    delegationBaseFile: join(home, "delegation", "bases.json"),
  };
}

export interface DelegationCredential {
  url: string;
  token: string;
}

export function engineUrlHost(bind: string): string {
  if (bind === "0.0.0.0") return "127.0.0.1";
  if (bind === "::") return "[::1]";
  if (bind.includes(":") && !bind.startsWith("[")) return `[${bind}]`;
  return bind;
}

export function createDelegationCredential(): string {
  return token();
}

export function publishDelegationCredential(paths: RuntimePaths, url: string, value: string): void {
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  chmodSync(paths.runDirectory, 0o700);
  const content = `${JSON.stringify({
    version: 1,
    url: url.replace(/\/$/, ""),
    token: value,
    issuedAt: new Date().toISOString(),
  }, null, 2)}\n`;
  writeAtomic(paths.delegationCredentialFile, content, 0o600);
}

export function rotateDelegationCredential(paths: RuntimePaths, url: string): string {
  const value = createDelegationCredential();
  publishDelegationCredential(paths, url, value);
  return value;
}

function checkPrivatePermissions(path: string, expected: string): void {
  let target;
  try {
    target = statSync(path);
  } catch {
    return;
  }
  if ((target.mode & 0o077) !== 0) {
    throw new AppError(
      "delegation_credential_insecure",
      `Local delegation credential permissions are too broad; ${expected}. Run pi-kit doctor.`,
      500,
    );
  }
}

export function readDelegationCredential(paths: RuntimePaths): DelegationCredential {
  let raw: string;
  try {
    raw = readFileSync(paths.delegationCredentialFile, "utf8");
  } catch {
    throw new AppError(
      "delegation_credential_missing",
      `Local delegation channel is not available: no credential at ${paths.delegationCredentialFile}. Start the pi-kit engine (pi-kit start) or run pi-kit doctor.`,
      503,
    );
  }
  checkPrivatePermissions(paths.runDirectory, "expected directory mode 0700");
  checkPrivatePermissions(paths.delegationCredentialFile, "expected file mode 0600");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(
      "delegation_credential_invalid",
      `Local delegation credential at ${paths.delegationCredentialFile} is not valid JSON. Start the pi-kit engine (pi-kit start) or run pi-kit doctor.`,
      500,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError(
      "delegation_credential_invalid",
      `Local delegation credential at ${paths.delegationCredentialFile} must be a JSON object. Start the pi-kit engine (pi-kit start) or run pi-kit doctor.`,
      500,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.url !== "string" || record.url.trim() === "" || typeof record.token !== "string" || record.token.trim() === "") {
    throw new AppError(
      "delegation_credential_invalid",
      `Local delegation credential at ${paths.delegationCredentialFile} must contain url and token strings. Start the pi-kit engine (pi-kit start) or run pi-kit doctor.`,
      500,
    );
  }
  let url: URL;
  try {
    url = new URL(record.url);
  } catch {
    throw new AppError(
      "delegation_credential_invalid",
      `Local delegation credential at ${paths.delegationCredentialFile} has an invalid url. Start the pi-kit engine (pi-kit start) or run pi-kit doctor.`,
      500,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError(
      "delegation_credential_invalid",
      `Local delegation credential at ${paths.delegationCredentialFile} must use an http or https url.`,
      500,
    );
  }
  return { url: record.url.replace(/\/$/, ""), token: record.token };
}

export function delegationCredentialStatus(paths: RuntimePaths): { ok: boolean; detail: string } {
  try {
    readDelegationCredential(paths);
    return { ok: true, detail: paths.delegationCredentialFile };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function ensureRuntimeConfig(paths: RuntimePaths): void {
  for (const directory of [
    paths.home,
    paths.sessionsDirectory,
    paths.agentRunsDirectory,
    paths.memoryDirectory,
    paths.artifactsDirectory,
    paths.tasksDirectory,
    paths.stateDirectory,
    dirname(paths.delegationBaseFile),
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  new MemoryStore().ensureSeed(paths);
  if (!existsSync(paths.configFile)) {
    writeAtomic(
      paths.configFile,
      `${JSON.stringify({
        version: 1,
        locale: DEFAULT_LOCALE,
        memory_context_max_chars: DEFAULT_MEMORY_CONTEXT_CHARS,
        memory_context_section_chars: DEFAULT_MEMORY_CONTEXT_SECTION_CHARS,
        chat_idle_timeout_seconds: DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
        max_resident_chats: DEFAULT_MAX_RESIDENT_CHATS,
        delegation_progress_interval_seconds: DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS,
        delegation_stall_timeout_seconds: DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS,
        delegation_stall_abort_multiplier: DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER,
        delegation_max_changed_files: DEFAULT_DELEGATION_MAX_CHANGED_FILES,
        delegation_drift_grace_seconds: DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS,
        delegation_drift_hard_max_changed_files: DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES,
        job_run_timeout_seconds: DEFAULT_JOB_RUN_TIMEOUT_SECONDS,
        session_retention_days: DEFAULT_SESSION_RETENTION_DAYS,
        agent_run_retention_days: DEFAULT_AGENT_RUN_RETENTION_DAYS,
        memory_history_retention_days: DEFAULT_MEMORY_HISTORY_RETENTION_DAYS,
        artifact_retention_days: DEFAULT_ARTIFACT_RETENTION_DAYS,
      }, null, 2)}\n`,
      0o600,
    );
  }
  const envFileExists = existsSync(paths.envFile);
  const values = envFileExists ? parseEnv(readFileSync(paths.envFile, "utf8")) : new Map<string, string>();
  const defaults: Record<string, string> = {
    PI_KIT_WEB_BIND: "127.0.0.1",
    PI_KIT_WEB_PORT: "7777",
    PI_KIT_ENGINE_BIND: "10.102.0.1",
    PI_KIT_ENGINE_PORT: String(DEFAULT_ENGINE_PORT),
    PI_KIT_ENGINE_TOKEN: token(),
    PI_KIT_WEB_TOKEN: token(),
    PI_KIT_WEB_SECURE_COOKIES: "",
    PI_KIT_WEB_TRUST_PROXY: "",
    PI_KIT_SEARXNG_BIND: "127.0.0.1",
    PI_KIT_SEARXNG_PORT: "8888",
    PI_KIT_SUBNET: "10.102.0.0/24",
    SEARXNG_SECRET: token(),
    CLOUDFLARED_TOKEN: "",
  };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (values.has(key)) continue;
    // Existing env files missing PI_KIT_WEB_TOKEN must fail loudly in loadEngineSettings
    // instead of being silently healed with a new credential.
    if (key === "PI_KIT_WEB_TOKEN" && envFileExists) continue;
    values.set(key, fallback);
  }
  if (envFileExists) {
    updateEnvFileAtomic(paths.envFile, values);
  } else {
    writeEnvFileAtomic(paths.envFile, values);
  }
}

export function readSearxngBaseUrl(paths: RuntimePaths, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_KIT_SEARXNG_URL?.trim();
  if (override !== undefined && override !== "") return override.replace(/\/$/, "");
  const values = existsSync(paths.envFile) ? parseEnv(readFileSync(paths.envFile, "utf8")) : new Map<string, string>();
  const rawBind = values.get("PI_KIT_SEARXNG_BIND") || "127.0.0.1";
  const bind = rawBind === "0.0.0.0" || rawBind === "::" ? "127.0.0.1" : rawBind;
  const port = values.get("PI_KIT_SEARXNG_PORT") || "8888";
  return `http://${bind}:${port}`;
}

export function readConfiguredLocale(paths: RuntimePaths): Locale {
  if (!existsSync(paths.configFile)) return DEFAULT_LOCALE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const value = (parsed as Record<string, unknown>).locale;
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

interface MemoryContextConfig {
  maxChars: number;
  sectionBudgets: MemoryContextSectionBudgets;
}

function readMemoryContextConfig(paths: RuntimePaths): MemoryContextConfig {
  let config: Record<string, unknown> = {};
  if (existsSync(paths.configFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
    } catch {
      throw new AppError("invalid_config", "config.json is not valid JSON", 500);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new AppError("invalid_config", "config.json must contain an object", 500);
    }
    config = parsed as Record<string, unknown>;
  }
  const rawMax = config.memory_context_max_chars;
  let maxChars = DEFAULT_MEMORY_CONTEXT_CHARS;
  if (rawMax !== undefined) {
    if (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < MIN_MEMORY_CONTEXT_CHARS) {
      throw new AppError(
        "invalid_memory_context_budget",
        `memory_context_max_chars must be a positive integer of at least ${MIN_MEMORY_CONTEXT_CHARS}`,
        500,
      );
    }
    maxChars = rawMax;
  }
  const sectionBudgets = resolveMemoryContextSectionBudgets(config.memory_context_section_chars);
  const nonPinnedTotal = MEMORY_CONTEXT_SECTION_SPECS.reduce(
    (total, spec) => total + (spec.pinned === true ? 0 : sectionBudgets[spec.key]),
    0,
  );
  const minimumTotal = nonPinnedTotal + MIN_MEMORY_CONTEXT_CHARS;
  if (maxChars < minimumTotal) {
    throw new AppError(
      "invalid_memory_context_budget",
      `memory_context_max_chars (${maxChars}) is too small for memory_context_section_chars: non-pinned section budgets total ${nonPinnedTotal} and minimum context overhead is ${MIN_MEMORY_CONTEXT_CHARS}, so at least ${minimumTotal} is required. Raise memory_context_max_chars to at least ${minimumTotal} or lower/remove memory_context_section_chars overrides.`,
      500,
    );
  }
  return { maxChars, sectionBudgets };
}

export function readMemoryContextBudget(paths: RuntimePaths): number {
  return readMemoryContextConfig(paths).maxChars;
}

export function readMemoryContextSectionBudgets(paths: RuntimePaths): MemoryContextSectionBudgets {
  return readMemoryContextConfig(paths).sectionBudgets;
}

export function readChatLifecycleConfig(paths: RuntimePaths): ChatLifecycleConfig {
  let config: Record<string, unknown> = {};
  if (existsSync(paths.configFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
    } catch {
      throw new AppError("invalid_config", "config.json is not valid JSON", 500);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new AppError("invalid_config", "config.json must contain an object", 500);
    }
    config = parsed as Record<string, unknown>;
  }
  const timeoutSeconds = config.chat_idle_timeout_seconds ?? DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS;
  if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new AppError(
      "invalid_chat_idle_timeout",
      "chat_idle_timeout_seconds must be a positive number",
      500,
    );
  }
  const maxResidentChats = config.max_resident_chats ?? DEFAULT_MAX_RESIDENT_CHATS;
  if (typeof maxResidentChats !== "number" || !Number.isInteger(maxResidentChats) || maxResidentChats < 1) {
    throw new AppError("invalid_max_resident_chats", "max_resident_chats must be a positive integer", 500);
  }
  return {
    idleTimeoutMs: Math.round(timeoutSeconds * 1000),
    maxResidentChats,
  };
}

export function readJobRunTimeoutMs(paths: RuntimePaths): number {
  if (!existsSync(paths.configFile)) return DEFAULT_JOB_RUN_TIMEOUT_SECONDS * 1000;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const value = (parsed as Record<string, unknown>).job_run_timeout_seconds;
  if (value === undefined) return DEFAULT_JOB_RUN_TIMEOUT_SECONDS * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new AppError(
      "invalid_job_run_timeout",
      "job_run_timeout_seconds must be a positive number",
      500,
    );
  }
  const ms = Math.round(value * 1000);
  if (!Number.isFinite(ms) || ms < 1 || ms > MAX_PROGRESS_INTERVAL_MS) {
    throw new AppError(
      "invalid_job_run_timeout",
      "job_run_timeout_seconds must be a positive number no greater than 2147483.647 (Node timer limit)",
      500,
    );
  }
  return ms;
}

function secondsToMilliseconds(
  raw: unknown,
  code: string,
  key: string,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new AppError(code, `${key} must be a finite non-negative number`, 500);
  }
  if (raw === 0) return 0;
  const ms = Math.round(raw * 1000);
  if (!Number.isFinite(ms)) {
    throw new AppError(code, `${key} must be a finite non-negative number`, 500);
  }
  return Math.max(1, ms);
}

function fileCountOption(raw: unknown, code: string, key: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new AppError(code, `${key} must be a non-negative integer`, 500);
  }
  return raw;
}

export function readDelegationRuntimeConfig(paths: RuntimePaths): DelegationRuntimeConfig {
  const defaultProgressMs = Math.round(DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS * 1000);
  const defaults = {
    progressIntervalMs: defaultProgressMs,
    stallTimeoutMs: DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS * 1000,
    stallAbortMultiplier: DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER,
    maxChangedFiles: DEFAULT_DELEGATION_MAX_CHANGED_FILES,
    driftGraceMs: DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS * 1000,
    driftHardMaxChangedFiles: DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES,
  };
  if (!existsSync(paths.configFile)) return defaults;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const record = parsed as Record<string, unknown>;
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

  const rawProgress = has("delegation_progress_interval_seconds")
    ? record.delegation_progress_interval_seconds
    : DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS;
  const progressIntervalMs = typeof rawProgress === "number" ? Math.round(rawProgress * 1000) : Number.NaN;
  if (
    typeof rawProgress !== "number"
    || !Number.isFinite(rawProgress)
    || rawProgress <= 0
    || !Number.isFinite(progressIntervalMs)
    || progressIntervalMs > MAX_PROGRESS_INTERVAL_MS
  ) {
    throw new AppError(
      "invalid_delegation_progress_interval",
      "delegation_progress_interval_seconds must be a positive number",
      500,
    );
  }

  const rawStall = has("delegation_stall_timeout_seconds")
    ? record.delegation_stall_timeout_seconds
    : DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS;
  const stallTimeoutMs = secondsToMilliseconds(
    rawStall,
    "invalid_delegation_stall_timeout",
    "delegation_stall_timeout_seconds",
  );
  const rawMultiplier = has("delegation_stall_abort_multiplier")
    ? record.delegation_stall_abort_multiplier
    : DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER;
  if (
    typeof rawMultiplier !== "number"
    || !Number.isFinite(rawMultiplier)
    || rawMultiplier < 1
  ) {
    throw new AppError(
      "invalid_delegation_stall_abort_multiplier",
      "delegation_stall_abort_multiplier must be a finite number >= 1",
      500,
    );
  }
  const rawMaxChanged = has("delegation_max_changed_files")
    ? record.delegation_max_changed_files
    : DEFAULT_DELEGATION_MAX_CHANGED_FILES;
  const maxChangedFiles = fileCountOption(
    rawMaxChanged,
    "invalid_delegation_max_changed_files",
    "delegation_max_changed_files",
  );
  const rawDriftGrace = has("delegation_drift_grace_seconds")
    ? record.delegation_drift_grace_seconds
    : DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS;
  const driftGraceMs = secondsToMilliseconds(
    rawDriftGrace,
    "invalid_delegation_drift_grace",
    "delegation_drift_grace_seconds",
  );
  const rawHardMax = has("delegation_drift_hard_max_changed_files")
    ? record.delegation_drift_hard_max_changed_files
    : DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES;
  const driftHardMaxChangedFiles = fileCountOption(
    rawHardMax,
    "invalid_delegation_drift_hard_max_changed_files",
    "delegation_drift_hard_max_changed_files",
  );

  const resolved = resolveSupervisionConfig({
    stallTimeoutMs,
    stallAbortMultiplier: rawMultiplier,
    maxChangedFiles,
    driftGraceMs,
    driftHardMaxChangedFiles,
  });
  return {
    progressIntervalMs: Math.max(1, progressIntervalMs),
    stallTimeoutMs: resolved.stallTimeoutMs,
    stallAbortMultiplier: resolved.stallAbortMultiplier,
    maxChangedFiles: resolved.maxChangedFiles,
    driftGraceMs: resolved.driftGraceMs,
    driftHardMaxChangedFiles: resolved.driftHardMaxChangedFiles,
  };
}

function retentionDays(
  config: Record<string, unknown>,
  key: string,
  fallback: number,
  code: string,
): number {
  const value = config[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new AppError(code, `${key} must be a finite non-negative number`, 500);
  }
  if (value > 0 && !Number.isFinite(value * 86_400_000)) {
    throw new AppError(code, `${key} must be a finite non-negative number`, 500);
  }
  return value;
}

export function readRetentionConfig(paths: RuntimePaths): RetentionConfig {
  if (!existsSync(paths.configFile)) {
    return {
      sessionRetentionDays: DEFAULT_SESSION_RETENTION_DAYS,
      agentRunRetentionDays: DEFAULT_AGENT_RUN_RETENTION_DAYS,
      memoryHistoryRetentionDays: DEFAULT_MEMORY_HISTORY_RETENTION_DAYS,
      artifactRetentionDays: DEFAULT_ARTIFACT_RETENTION_DAYS,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const config = parsed as Record<string, unknown>;
  return {
    sessionRetentionDays: retentionDays(
      config,
      "session_retention_days",
      DEFAULT_SESSION_RETENTION_DAYS,
      "invalid_session_retention",
    ),
    agentRunRetentionDays: retentionDays(
      config,
      "agent_run_retention_days",
      DEFAULT_AGENT_RUN_RETENTION_DAYS,
      "invalid_agent_run_retention",
    ),
    memoryHistoryRetentionDays: retentionDays(
      config,
      "memory_history_retention_days",
      DEFAULT_MEMORY_HISTORY_RETENTION_DAYS,
      "invalid_memory_history_retention",
    ),
    artifactRetentionDays: retentionDays(
      config,
      "artifact_retention_days",
      DEFAULT_ARTIFACT_RETENTION_DAYS,
      "invalid_artifact_retention",
    ),
  };
}

export interface EngineSettingsLoadOptions {
  migrateDatabase?: boolean;
}

export function loadEngineSettings(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv = process.env,
  options: EngineSettingsLoadOptions = {},
): EngineSettings {
  if (options.migrateDatabase !== false) migrateDatabaseLocation(paths);
  ensureRuntimeConfig(paths);
  readMemoryContextConfig(paths);
  const fileValues = parseEnv(readFileSync(paths.envFile, "utf8"));
  const value = (key: string): string => env[key] ?? fileValues.get(key) ?? "";
  const port = Number(value("PI_KIT_ENGINE_PORT") || DEFAULT_ENGINE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AppError("invalid_engine_port", "PI_KIT_ENGINE_PORT must be a valid TCP port", 500);
  }
  const engineToken = value("PI_KIT_ENGINE_TOKEN");
  if (engineToken.length < 32) {
    throw new AppError("invalid_engine_token", "PI_KIT_ENGINE_TOKEN is missing or too short", 500);
  }
  const webToken = value("PI_KIT_WEB_TOKEN");
  if (webToken.trim().length === 0) {
    throw new AppError("invalid_web_token", "PI_KIT_WEB_TOKEN is missing or empty", 500);
  }
  return {
    bind: value("PI_KIT_ENGINE_BIND") || "10.102.0.1",
    port,
    token: engineToken,
    webToken,
    home: paths.home,
  };
}
