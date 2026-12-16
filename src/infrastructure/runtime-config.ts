import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESIDENT_CHATS,
  type ChatLifecycleConfig,
  type EngineSettings,
  type ProjectDefinition,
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
  const userHome = env.HOME ?? homedir();
  return {
    home,
    envFile: join(home, ".env"),
    configFile: join(home, "config.json"),
    projectsFile: join(home, "projects.json"),
    sessionsDirectory: join(home, "sessions"),
    tasksDirectory: join(home, "tasks"),
    memoryDirectory: join(home, "memory"),
    databaseFile: join(home, "tasks", "pi-kit.sqlite"),
    currentLink: join(home, "current"),
    serviceFile: join(userHome, ".config", "systemd", "user", "pi-kit-engine.service"),
    launcherFile: join(userHome, ".local", "bin", "pi-kit"),
  };
}

export function ensureRuntimeConfig(paths: RuntimePaths): void {
  for (const directory of [paths.home, paths.sessionsDirectory, paths.tasksDirectory, paths.memoryDirectory]) {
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
      }, null, 2)}\n`,
      0o600,
    );
  }
  if (!existsSync(paths.projectsFile)) {
    writeAtomic(paths.projectsFile, "[]\n", 0o600);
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

export function saveProjects(paths: RuntimePaths, projects: ProjectDefinition[]): void {
  ensureRuntimeConfig(paths);
  const serialized = projects.map((project) => (
    project.repository === null
      ? { id: project.id, path: project.path }
      : { id: project.id, path: project.path, repository: project.repository }
  ));
  writeAtomic(paths.projectsFile, `${JSON.stringify(serialized, null, 2)}\n`, 0o600);
}

export function readProjects(paths: RuntimePaths): ProjectDefinition[] {
  ensureRuntimeConfig(paths);
  const input = JSON.parse(readFileSync(paths.projectsFile, "utf8")) as unknown;
  if (!Array.isArray(input)) throw new AppError("invalid_projects", "projects.json must contain an array", 500);
  return input.map((candidate): ProjectDefinition => {
    if (typeof candidate !== "object" || candidate === null) {
      throw new AppError("invalid_project", "Every project must be an object", 500);
    }
    const project = candidate as Record<string, unknown>;
    if (typeof project.id !== "string" || typeof project.path !== "string") {
      throw new AppError("invalid_project", "Every project needs id and path strings", 500);
    }
    if (project.repository !== undefined && project.repository !== null && typeof project.repository !== "string") {
      throw new AppError("invalid_project", "Project repository must be a string when present", 500);
    }
    const repository = typeof project.repository === "string" && project.repository.trim() !== ""
      ? project.repository
      : null;
    return { id: project.id, path: resolve(project.path), repository };
  });
}
