export const ROLE_IDS = ["developer", "reviewer", "dream"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export const PI_CHILD_ROLES = ["developer", "reviewer", "dream"] as const;
export type PiChildRole = (typeof PI_CHILD_ROLES)[number];

export const DELEGATED_ROLE_IDS = ["developer", "reviewer"] as const satisfies readonly RoleId[];
export type DelegatedRoleId = (typeof DELEGATED_ROLE_IDS)[number];

export type DelegatedBasePolicy = "capture" | "require";
export type DelegatedResultKind = "text" | "review";

export interface DelegatedRolePolicy {
  readonly basePolicy: DelegatedBasePolicy;
  readonly resultKind: DelegatedResultKind;
}

export const DELEGATED_ROLES: Readonly<Record<DelegatedRoleId, DelegatedRolePolicy>> = Object.freeze({
  developer: Object.freeze({ basePolicy: "capture", resultKind: "text" }),
  reviewer: Object.freeze({ basePolicy: "require", resultKind: "review" }),
});

export function isDelegatedRoleId(value: unknown): value is DelegatedRoleId {
  return typeof value === "string" && (DELEGATED_ROLE_IDS as readonly string[]).includes(value);
}

export const ROLE_TOOL_NAMES = [
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
  "bash",
  "web_search",
  "web_fetch",
  "git_read",
  "gh_read",
  "run_checks",
  "memory_search",
] as const;
export type RoleToolName = (typeof ROLE_TOOL_NAMES)[number];

export const GUARD_PROFILES = ["none", "developer", "reviewer", "dream"] as const;
export type GuardProfile = (typeof GUARD_PROFILES)[number];

export const ROLE_WORKSPACES = ["git", "none"] as const;
export type RoleWorkspace = (typeof ROLE_WORKSPACES)[number];

export const ROLE_SESSION_POLICIES = ["none", "per-task"] as const;
export type RoleSessionPolicy = (typeof ROLE_SESSION_POLICIES)[number];

export interface RoleContextPolicy {
  readonly mode: "clean";
  readonly session: RoleSessionPolicy;
  readonly appendSystemPromptFiles: readonly string[];
}

export interface RoleArtifactPolicy {
  readonly requireOutput: boolean;
  readonly files: readonly string[];
}

export interface RoleDefinition {
  readonly id: RoleId;
  readonly role: PiChildRole;
  readonly label: string;
  readonly prompt: string;
  readonly tools: readonly RoleToolName[];
  readonly guardProfile: GuardProfile;
  readonly context: RoleContextPolicy;
  readonly timeoutMs: number;
  readonly workspace: RoleWorkspace;
  readonly driftSupervision: boolean;
  readonly artifacts: RoleArtifactPolicy;
}

export type RoleRegistry = ReadonlyMap<RoleId, RoleDefinition>;

export function guardProfileEnv(profile: GuardProfile, directory?: string): Record<string, string> {
  switch (profile) {
    case "none":
      return {};
    case "developer":
      return {
        PI_KIT_DEVELOPER_MODE: "1",
        ...(directory === undefined ? {} : { PI_KIT_DELEGATION_CWD: directory }),
      };
    case "reviewer":
      return { PI_KIT_REVIEWER_MODE: "1" };
    case "dream":
      return { PI_KIT_DREAM_MODE: "1" };
  }
}

// Single-profile invariant: a child process carries at most one guard profile flag because the
// role builder sets exactly one *_MODE env var per invocation (see guardProfileEnv). If several
// flags were ever present, precedence is developer > reviewer > dream, and only that one guard
// registers instead of accumulating handlers.
export function guardProfileFromEnv(env: NodeJS.ProcessEnv = process.env): GuardProfile {
  if (env.PI_KIT_DEVELOPER_MODE === "1") return "developer";
  if (env.PI_KIT_REVIEWER_MODE === "1") return "reviewer";
  if (env.PI_KIT_DREAM_MODE === "1") return "dream";
  return "none";
}
