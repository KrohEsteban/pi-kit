import { resolve } from "node:path";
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
  const extraEnv = guardProfileEnv(definition.guardProfile, resolve(input.cwd));

  return {
    runId: input.runId,
    role: definition.role,
    label: definition.label,
    artifactDirectory: input.artifactDirectory,
    prompt: input.prompt,
    systemPromptPaths,
    tools: definition.tools.join(","),
    cwd: input.cwd,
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
