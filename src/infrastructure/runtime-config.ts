import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS,
  DEFAULT_MAX_RESIDENT_CHATS,
  DEFAULT_REVIEW_REWORK_ROUNDS,
  MAX_PROGRESS_INTERVAL_MS,
  type ChatLifecycleConfig,
  type DelegationRuntimeConfig,
  type EngineSettings,
  type RuntimePaths,
} from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { DEFAULT_MEMORY_CONTEXT_CHARS } from "../application/memory-service.js";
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
  const values = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined) values.set(match[1], match[2] ?? "");
  }
  return values;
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
    databaseFile: join(home, "tasks", "pi-kit.sqlite"),
    currentLink: join(home, "current"),
    serviceFile: join(userHome, ".config", "systemd", "user", "pi-kit-engine.service"),
    launcherFile: join(userHome, ".local", "bin", "pi-kit"),
    runDirectory: join(home, "run"),
    delegationCredentialFile: join(home, "run", "delegation.json"),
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
  for (const directory of [paths.home, paths.sessionsDirectory, paths.agentRunsDirectory, paths.memoryDirectory, dirname(paths.databaseFile)]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  new MemoryStore().ensureSeed(paths);
  if (!existsSync(paths.configFile)) {
    writeAtomic(
      paths.configFile,
      `${JSON.stringify({
        version: 1,
        locale: "es",
        memory_context_max_chars: DEFAULT_MEMORY_CONTEXT_CHARS,
        chat_idle_timeout_seconds: DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
        max_resident_chats: DEFAULT_MAX_RESIDENT_CHATS,
        review_rework_rounds: DEFAULT_REVIEW_REWORK_ROUNDS,
        delegation_progress_interval_seconds: DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS,
      }, null, 2)}\n`,
      0o600,
    );
  }
  const values = existsSync(paths.envFile) ? parseEnv(readFileSync(paths.envFile, "utf8")) : new Map<string, string>();
  const defaults: Record<string, string> = {
    PI_KIT_WEB_BIND: "127.0.0.1",
    PI_KIT_WEB_PORT: "7777",
    PI_KIT_ENGINE_BIND: "10.102.0.1",
    PI_KIT_ENGINE_PORT: String(DEFAULT_ENGINE_PORT),
    PI_KIT_ENGINE_TOKEN: token(),
    PI_KIT_WEB_TOKEN: token(),
    PI_KIT_SEARXNG_BIND: "127.0.0.1",
    PI_KIT_SEARXNG_PORT: "8888",
    PI_KIT_SUBNET: "10.102.0.0/24",
    SEARXNG_SECRET: token(),
    CLOUDFLARED_TOKEN: "",
  };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!values.has(key)) values.set(key, fallback);
  }
  const content = [...values.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  writeAtomic(paths.envFile, `${content}\n`, 0o600);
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

export function readMemoryContextBudget(paths: RuntimePaths): number {
  if (!existsSync(paths.configFile)) return DEFAULT_MEMORY_CONTEXT_CHARS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const value = (parsed as Record<string, unknown>).memory_context_max_chars;
  if (value === undefined) return DEFAULT_MEMORY_CONTEXT_CHARS;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new AppError("invalid_memory_context_budget", "memory_context_max_chars must be a positive integer", 500);
  }
  return value;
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

export function readReviewReworkRounds(paths: RuntimePaths): number {
  if (!existsSync(paths.configFile)) return DEFAULT_REVIEW_REWORK_ROUNDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch {
    throw new AppError("invalid_config", "config.json is not valid JSON", 500);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AppError("invalid_config", "config.json must contain an object", 500);
  }
  const value = (parsed as Record<string, unknown>).review_rework_rounds;
  if (value === undefined) return DEFAULT_REVIEW_REWORK_ROUNDS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new AppError("invalid_review_rework_rounds", "review_rework_rounds must be a positive integer", 500);
  }
  return value;
}

export function readDelegationRuntimeConfig(paths: RuntimePaths): DelegationRuntimeConfig {
  if (!existsSync(paths.configFile)) {
    return { progressIntervalMs: Math.round(DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS * 1000) };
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
  const record = parsed as Record<string, unknown>;
  const value = Object.prototype.hasOwnProperty.call(record, "delegation_progress_interval_seconds")
    ? record.delegation_progress_interval_seconds
    : DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS;
  const progressIntervalMs = typeof value === "number" ? Math.round(value * 1000) : Number.NaN;
  if (
    typeof value !== "number"
    || !Number.isFinite(value)
    || value <= 0
    || !Number.isFinite(progressIntervalMs)
    || progressIntervalMs > MAX_PROGRESS_INTERVAL_MS
  ) {
    throw new AppError(
      "invalid_delegation_progress_interval",
      "delegation_progress_interval_seconds must be a positive number",
      500,
    );
  }
  return { progressIntervalMs: Math.max(1, progressIntervalMs) };
}

export function loadEngineSettings(paths: RuntimePaths, env: NodeJS.ProcessEnv = process.env): EngineSettings {
  ensureRuntimeConfig(paths);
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
  return {
    bind: value("PI_KIT_ENGINE_BIND") || "10.102.0.1",
    port,
    token: engineToken,
    home: paths.home,
  };
}
