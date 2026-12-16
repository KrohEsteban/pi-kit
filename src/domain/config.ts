export const DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS = 900;
export const DEFAULT_MAX_RESIDENT_CHATS = 8;

export interface ChatLifecycleConfig {
  idleTimeoutMs: number;
  maxResidentChats: number;
}

export interface RuntimePaths {
  home: string;
  envFile: string;
  configFile: string;
  projectsFile: string;
  sessionsDirectory: string;
  tasksDirectory: string;
  memoryDirectory: string;
  databaseFile: string;
  currentLink: string;
  serviceFile: string;
  launcherFile: string;
}

export interface EngineSettings {
  bind: string;
  port: number;
  token: string;
  home: string;
}

export interface ProjectDefinition {
  id: string;
  path: string;
  repository: string | null;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}
