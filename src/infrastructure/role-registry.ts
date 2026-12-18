import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import {
  GUARD_PROFILES,
  LOOP_POLICIES,
  PI_CHILD_ROLES,
  ROLE_IDS,
  ROLE_TOOL_NAMES,
  ROLE_WORKSPACES,
  type GuardProfile,
  type LoopPolicy,
  type PiChildRole,
  type RoleArtifactPolicy,
  type RoleContextPolicy,
  type RoleDefinition,
  type RoleId,
  type RoleMode,
  type RoleRegistry,
  type RoleToolName,
  type RoleWorkspace,
} from "../domain/role.js";
import { AppError, errorMessage } from "../domain/errors.js";

const MAX_ROLE_TIMEOUT_MS = 2_147_483_647;
const ROOT_FIELDS = ["version", "roles"] as const;
const COMMON_ROLE_FIELDS = [
  "id",
  "role",
  "label",
  "prompt",
  "tools",
  "guardProfile",
  "context",
  "timeoutMs",
  "loop",
  "workspace",
  "driftSupervision",
  "artifacts",
] as const;
const CONTEXT_FIELDS = ["mode", "session", "appendSystemPromptFiles"] as const;
const ARTIFACT_FIELDS = ["requireOutput", "files"] as const;

const EXPECTED_ROLES: Record<RoleId, PiChildRole> = {
  "developer-plan": "developer",
  "developer-build": "developer",
  reviewer: "reviewer",
  dream: "dream",
};

const EXPECTED_GUARD_PROFILES: Record<RoleId, GuardProfile> = {
  "developer-plan": "none",
  "developer-build": "developer",
  reviewer: "reviewer",
  dream: "dream",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRoleId(value: unknown): value is RoleId {
  return typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);
}

function manifestError(manifestPath: string, message: string): AppError {
  return new AppError("invalid_role_manifest", `Invalid role manifest ${manifestPath}: ${message}`, 500);
}

function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (isAbsolute(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isSafeArtifactFilename(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) return false;
  if (value.includes("/") || value.includes("\\") || value.includes("\0")) return false;
  if (value === "." || value.includes("..")) return false;
  return true;
}

function assertPromptFile(
  rolesDirectory: string,
  prompt: string,
  roleId: string,
  manifestPath: string,
): void {
  if (!isSafeRelativePath(prompt)) {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt must be a safe relative path inside roles/: ${JSON.stringify(prompt)} (${manifestPath})`,
      500,
    );
  }
  const resolved = resolve(rolesDirectory, prompt);
  if (!resolved.startsWith(`${rolesDirectory}${sep}`)) {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt escapes roles/: ${prompt} (${manifestPath})`,
      500,
    );
  }
  let realRoles: string;
  try {
    realRoles = realpathSync(rolesDirectory);
  } catch (error) {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt directory is unreadable: ${rolesDirectory} (${errorMessage(error)})`,
      500,
    );
  }
  let realPrompt: string;
  try {
    realPrompt = realpathSync(resolved);
  } catch {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt file is missing: ${prompt} (${manifestPath})`,
      500,
    );
  }
  if (!realPrompt.startsWith(`${realRoles}${sep}`)) {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt symlink escapes roles/: ${prompt} (${manifestPath})`,
      500,
    );
  }
  let isFile = false;
  try {
    isFile = statSync(realPrompt).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new AppError(
      "missing_role_prompt",
      `Role ${roleId} prompt is not a regular file: ${prompt} (${manifestPath})`,
      500,
    );
  }
}

function validateContext(value: unknown, roleId: string, manifestPath: string): RoleContextPolicy {
  const invalid = (message: string): AppError => new AppError(
    "invalid_role_context",
    `Role ${roleId} has invalid context: ${message} (${manifestPath})`,
    500,
  );
  if (!isPlainObject(value)) throw invalid("context must be an object");
  for (const key of Object.keys(value)) {
    if (!(CONTEXT_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`unknown field ${key}`);
    }
  }
  if (value.mode !== "clean") throw invalid("mode must be clean");
  if (value.session !== "none") throw invalid("session must be none");
  if (!Array.isArray(value.appendSystemPromptFiles)) {
    throw invalid("appendSystemPromptFiles must be an array");
  }
  const appendSystemPromptFiles: string[] = [];
  for (const file of value.appendSystemPromptFiles) {
    if (typeof file !== "string" || !isSafeRelativePath(file)) {
      throw invalid(`appendSystemPromptFiles entry must be a safe relative path: ${JSON.stringify(file)}`);
    }
    appendSystemPromptFiles.push(file);
  }
  return { mode: "clean", session: "none", appendSystemPromptFiles };
}

function validateArtifacts(value: unknown, roleId: string, manifestPath: string): RoleArtifactPolicy {
  const invalid = (message: string): AppError => new AppError(
    "invalid_role_artifact_policy",
    `Role ${roleId} has invalid artifact policy: ${message} (${manifestPath})`,
    500,
  );
  if (!isPlainObject(value)) throw invalid("artifacts must be an object");
  for (const key of Object.keys(value)) {
    if (!(ARTIFACT_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`unknown field ${key}`);
    }
  }
  if (typeof value.requireOutput !== "boolean") {
    throw invalid("requireOutput must be a boolean");
  }
  if (!Array.isArray(value.files)) throw invalid("files must be an array");
  const files: string[] = [];
  const seen = new Set<string>();
  for (const file of value.files) {
    if (typeof file !== "string" || !isSafeArtifactFilename(file)) {
      throw invalid(`files entry must be a safe filename: ${JSON.stringify(file)}`);
    }
    if (seen.has(file)) throw invalid(`duplicate file ${file}`);
    seen.add(file);
    files.push(file);
  }
  if (files.length === 0) throw invalid("files must not be empty");
  if (!files.includes("output.md")) throw invalid("files must include output.md");
  return { requireOutput: value.requireOutput, files };
}

function validateRole(
  value: unknown,
  rolesDirectory: string,
  manifestPath: string,
): RoleDefinition {
  if (!isPlainObject(value)) throw manifestError(manifestPath, "role definition must be an object");
  const rawId = value.id;
  if (!isRoleId(rawId)) {
    throw manifestError(manifestPath, `unknown or missing role id: ${JSON.stringify(rawId)}`);
  }
  const id = rawId;
  const expectedFields = new Set<string>(COMMON_ROLE_FIELDS);
  if (id === "developer-plan" || id === "developer-build") expectedFields.add("mode");
  for (const key of Object.keys(value)) {
    if (!expectedFields.has(key)) {
      throw manifestError(manifestPath, `role ${id} has unknown field ${key}`);
    }
  }

  const role = value.role;
  if (
    typeof role !== "string"
    || !(PI_CHILD_ROLES as readonly string[]).includes(role)
    || role !== EXPECTED_ROLES[id]
  ) {
    throw manifestError(manifestPath, `role ${id} has invalid role ${JSON.stringify(role)}`);
  }

  let mode: RoleMode | undefined;
  if (id === "developer-plan" || id === "developer-build") {
    const expectedMode = id === "developer-plan" ? "plan" : "build";
    if (value.mode !== expectedMode) {
      throw manifestError(manifestPath, `role ${id} requires mode ${expectedMode}`);
    }
    mode = expectedMode;
  }

  const label = value.label;
  if (typeof label !== "string" || label.trim() === "") {
    throw manifestError(manifestPath, `role ${id} requires a non-empty label`);
  }

  if (!("prompt" in value)) throw manifestError(manifestPath, `role ${id} is missing field prompt`);
  if (typeof value.prompt !== "string") {
    throw manifestError(manifestPath, `role ${id} prompt must be a string`);
  }
  assertPromptFile(rolesDirectory, value.prompt, id, manifestPath);

  const rawTools = value.tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    throw manifestError(manifestPath, `role ${id} tools must be a non-empty array`);
  }
  const tools: RoleToolName[] = [];
  const seenTools = new Set<string>();
  for (const tool of rawTools) {
    if (typeof tool !== "string") {
      throw manifestError(manifestPath, `role ${id} tool names must be strings`);
    }
    if (seenTools.has(tool)) {
      throw manifestError(manifestPath, `role ${id} has duplicate tool ${tool}`);
    }
    seenTools.add(tool);
    if (!(ROLE_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new AppError(
        "unknown_role_tool",
        `Role ${id} uses unknown tool ${JSON.stringify(tool)} (${manifestPath})`,
        500,
      );
    }
    tools.push(tool as RoleToolName);
  }

  const rawGuardProfile = value.guardProfile;
  if (
    typeof rawGuardProfile !== "string"
    || !(GUARD_PROFILES as readonly string[]).includes(rawGuardProfile)
  ) {
    throw new AppError(
      "unknown_guard_profile",
      `Role ${id} has unknown guard profile ${JSON.stringify(rawGuardProfile)} (${manifestPath})`,
      500,
    );
  }
  const guardProfile = rawGuardProfile as GuardProfile;
  if (guardProfile !== EXPECTED_GUARD_PROFILES[id]) {
    throw manifestError(
      manifestPath,
      `role ${id} requires guardProfile ${EXPECTED_GUARD_PROFILES[id]} (got ${guardProfile})`,
    );
  }

  const context = validateContext(value.context, id, manifestPath);

  const timeoutMs = value.timeoutMs;
  if (
    typeof timeoutMs !== "number"
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0
    || timeoutMs > MAX_ROLE_TIMEOUT_MS
  ) {
    throw new AppError(
      "invalid_role_timeout",
      `Role ${id} timeoutMs must be a positive safe integer no greater than ${MAX_ROLE_TIMEOUT_MS}: ${JSON.stringify(timeoutMs)} (${manifestPath})`,
      500,
    );
  }

  const rawLoop = value.loop;
  if (typeof rawLoop !== "string" || !(LOOP_POLICIES as readonly string[]).includes(rawLoop)) {
    throw new AppError(
      "invalid_role_loop",
      `Role ${id} loop must be none or review-rework: ${JSON.stringify(rawLoop)} (${manifestPath})`,
      500,
    );
  }
  const loop = rawLoop as LoopPolicy;
  if (loop === "review-rework" && id !== "reviewer") {
    throw new AppError(
      "invalid_role_loop",
      `Role ${id} cannot use review-rework loop (${manifestPath})`,
      500,
    );
  }

  const rawWorkspace = value.workspace;
  if (
    typeof rawWorkspace !== "string"
    || !(ROLE_WORKSPACES as readonly string[]).includes(rawWorkspace)
  ) {
    throw manifestError(
      manifestPath,
      `role ${id} workspace must be git or none: ${JSON.stringify(rawWorkspace)}`,
    );
  }
  const workspace = rawWorkspace as RoleWorkspace;

  if (typeof value.driftSupervision !== "boolean") {
    throw manifestError(manifestPath, `role ${id} driftSupervision must be a boolean`);
  }

  const artifacts = validateArtifacts(value.artifacts, id, manifestPath);

  return Object.freeze({
    id,
    role: role as PiChildRole,
    ...(mode === undefined ? {} : { mode }),
    label,
    prompt: value.prompt,
    tools: Object.freeze([...tools]),
    guardProfile,
    context: Object.freeze({
      mode: context.mode,
      session: context.session,
      appendSystemPromptFiles: Object.freeze([...context.appendSystemPromptFiles]),
    }),
    timeoutMs,
    loop,
    workspace,
    driftSupervision: value.driftSupervision,
    artifacts: Object.freeze({
      requireOutput: artifacts.requireOutput,
      files: Object.freeze([...artifacts.files]),
    }),
  });
}

export function validateRoleManifest(
  manifest: unknown,
  options: { manifestPath: string; rolesDirectory: string },
): RoleRegistry {
  const { manifestPath, rolesDirectory } = options;
  if (!isPlainObject(manifest)) throw manifestError(manifestPath, "root must be an object");
  for (const key of Object.keys(manifest)) {
    if (!(ROOT_FIELDS as readonly string[]).includes(key)) {
      throw manifestError(manifestPath, `unknown root field ${key}`);
    }
  }
  if (manifest.version !== 1) {
    throw manifestError(manifestPath, `version must be 1 (got ${JSON.stringify(manifest.version)})`);
  }
  if (!Array.isArray(manifest.roles)) throw manifestError(manifestPath, "roles must be an array");

  const registry = new Map<RoleId, RoleDefinition>();
  for (const rawRole of manifest.roles) {
    if (isPlainObject(rawRole) && isRoleId(rawRole.id) && registry.has(rawRole.id)) {
      throw manifestError(manifestPath, `duplicate role id ${rawRole.id}`);
    }
    const definition = validateRole(rawRole, rolesDirectory, manifestPath);
    registry.set(definition.id, definition);
  }
  for (const id of ROLE_IDS) {
    if (!registry.has(id)) throw manifestError(manifestPath, `missing required role ${id}`);
  }
  return Object.freeze(registry) as RoleRegistry;
}

export function loadRoleRegistry(packageRoot: string): RoleRegistry {
  const rolesDirectory = resolve(packageRoot, "roles");
  const manifestPath = resolve(rolesDirectory, "roles.json");
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (error) {
    throw new AppError(
      "invalid_role_manifest",
      `Unable to read role manifest ${manifestPath}: ${errorMessage(error)}`,
      500,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError(
      "invalid_role_manifest",
      `Role manifest ${manifestPath} is not valid JSON: ${errorMessage(error)}`,
      500,
    );
  }
  return validateRoleManifest(parsed, { manifestPath, rolesDirectory });
}

export function requireRoleDefinition(registry: RoleRegistry, id: RoleId): RoleDefinition {
  const definition = registry.get(id);
  if (definition === undefined) {
    throw new AppError(
      "invalid_role_manifest",
      `Role registry is missing required role definition: ${id}`,
      500,
    );
  }
  return definition;
}
