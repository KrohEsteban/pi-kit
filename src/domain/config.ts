export const DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS = 900;
export const DEFAULT_MAX_RESIDENT_CHATS = 8;
export const DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS = 180;
export const DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS = 300;
export const DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER = 2;
export const DEFAULT_DELEGATION_MAX_CHANGED_FILES = 30;
export const DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS = 120;
export const DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES = 60;
export const DEFAULT_JOB_RUN_TIMEOUT_SECONDS = 600;
export const DEFAULT_SESSION_RETENTION_DAYS = 0;
export const DEFAULT_AGENT_RUN_RETENTION_DAYS = 0;
export const DEFAULT_MEMORY_HISTORY_RETENTION_DAYS = 0;
export const DEFAULT_ARTIFACT_RETENTION_DAYS = 0;
export const DEFAULT_DOCTOR_COMMAND_TIMEOUT_MS = 5_000;
export const DEFAULT_DOCTOR_CACHE_TTL_MS = 10_000;
export const MAX_PROGRESS_INTERVAL_MS = 2_147_483_647;
export const ENGINE_SERVICE_UNIT = "pi-kit-engine.service";

export interface ChatLifecycleConfig {
  idleTimeoutMs: number;
  maxResidentChats: number;
}

export interface DelegationRuntimeConfig {
  progressIntervalMs: number;
  stallTimeoutMs: number;
  stallAbortMultiplier: number;
  maxChangedFiles: number;
  driftGraceMs: number;
  driftHardMaxChangedFiles: number;
}

export interface RetentionConfig {
  sessionRetentionDays: number;
  agentRunRetentionDays: number;
  memoryHistoryRetentionDays: number;
  artifactRetentionDays: number;
}

export interface RuntimePaths {
  home: string;
  userHome: string;
  agentDirectory: string;
  envFile: string;
  configFile: string;
  sessionsDirectory: string;
  agentRunsDirectory: string;
  memoryDirectory: string;
  artifactsDirectory: string;
  tasksDirectory: string;
  archiveDirectory: string;
  stateDirectory: string;
  databaseFile: string;
  serviceFile: string;
  launcherFile: string;
  runDirectory: string;
  memoryHealthStateFile: string;
  delegationCredentialFile: string;
  delegationBaseFile: string;
}

export interface EngineSettings {
  bind: string;
  port: number;
  token: string;
  webToken: string;
  home: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  ok: boolean;
  checkedAt: string;
  cached: boolean;
}
