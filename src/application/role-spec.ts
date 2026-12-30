import { join, resolve } from "node:path";
import { AppError } from "../domain/errors.js";
import { guardProfileEnv, type RoleDefinition } from "../domain/role.js";
import {
  isValidGitRevision,
  type PiChildPostRunContext,
  type PiChildProgress,
  type PiChildRunRequest,
  type PiChildSupervisionConfig,
} from "./pi-child.js";

export interface RoleRunRequestInput {
  runId: string;
  prompt: string;
  artifactDirectory: string;
  cwd: string;
  sessionDir?: string;
  sessionId?: string;
  meta: Record<string, unknown>;
  packageRoot: string;
  runtimeHome: string;
  baseEnv: NodeJS.ProcessEnv;
  supervision: PiChildSupervisionConfig;
  timeoutMs?: number;
  progressIntervalMs?: number;
  onProgress?: (progress: PiChildProgress) => void;
  onSpawn?: (pid: number) => void;
  postRun?: (context: PiChildPostRunContext) => void | Promise<void>;
  signal?: AbortSignal;
  now?: () => Date;
  baseSha?: string | null;
}

export function buildRoleRunRequest(
  definition: RoleDefinition,
  input: RoleRunRequestInput,
): PiChildRunRequest {
  const systemPromptPaths = [resolve(input.packageRoot, "roles", definition.prompt)];
  for (const file of definition.context.appendSystemPromptFiles) {
    systemPromptPaths.push(resolve(input.runtimeHome, file));
  }
  const driftActive = definition.driftSupervision;
  const workspace = definition.workspace === "git" && isValidGitRevision(input.baseSha)
    ? { git: true, baseSha: input.baseSha }
    : undefined;
  const extraEnv = {
    ...guardProfileEnv(definition.guardProfile, resolve(input.cwd)),
    ...(definition.guardProfile === "developer"
      ? {
        GIT_SSH_COMMAND: "/bin/false",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GH_CONFIG_DIR: join(input.artifactDirectory, "gh-config"),
      }
      : {}),
  };
  const hasSessionDir = input.sessionDir !== undefined;
  const hasSessionId = input.sessionId !== undefined;
  let session: { sessionDir?: string; sessionId?: string } = {};
  if (definition.context.session === "none") {
    if (hasSessionDir || hasSessionId) {
      throw new AppError(
        "invalid_role_session",
        `Role ${definition.id} session policy is none and cannot receive sessionDir/sessionId`,
        500,
      );
    }
  } else {
    const sessionDir = input.sessionDir;
    const sessionId = input.sessionId;
    if (
      typeof sessionDir !== "string"
      || sessionDir.length === 0
      || typeof sessionId !== "string"
      || sessionId.length === 0
    ) {
      throw new AppError(
        "invalid_role_session",
        `Role ${definition.id} session policy is per-task and requires sessionDir and sessionId`,
        500,
      );
    }
    session = { sessionDir, sessionId };
  }

  return {
    runId: input.runId,
    role: definition.role,
    label: definition.label,
    artifactDirectory: input.artifactDirectory,
    prompt: input.prompt,
    systemPromptPaths,
    tools: definition.tools.join(","),
    cwd: input.cwd,
    ...session,
    extraEnv,
    timeoutMs: input.timeoutMs ?? definition.timeoutMs,
    requireOutput: definition.artifacts.requireOutput,
    outputArtifactFiles: [...definition.artifacts.files],
    meta: input.meta,
    extensionPath: resolve(input.packageRoot, "extensions", "index.ts"),
    baseEnv: input.baseEnv,
    driftSupervision: definition.driftSupervision,
    supervision: {
      stallTimeoutMs: input.supervision.stallTimeoutMs,
      stallAbortMultiplier: input.supervision.stallAbortMultiplier,
      maxChangedFiles: driftActive ? input.supervision.maxChangedFiles : 0,
      driftGraceMs: input.supervision.driftGraceMs,
      driftHardMaxChangedFiles: driftActive ? input.supervision.driftHardMaxChangedFiles : 0,
    },
    ...(input.progressIntervalMs === undefined ? {} : { progressIntervalMs: input.progressIntervalMs }),
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
    ...(input.onSpawn === undefined ? {} : { onSpawn: input.onSpawn }),
    ...(input.postRun === undefined ? {} : { postRun: input.postRun }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(workspace === undefined ? {} : { workspace }),
  };
}
