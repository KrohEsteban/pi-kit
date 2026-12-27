import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { AppError } from "./errors.js";

export const TASK_SCHEMA_VERSION = 1;
export const MAX_TASK_BODY_BYTES = 1_000_000;

export const TASK_STATUSES = [
  "draft",
  "ready",
  "in-progress",
  "review",
  "blocked",
  "done",
  "dropped",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_ORIGIN_KINDS = ["issue", "chat", "brief", "manual"] as const;
export type TaskOriginKind = (typeof TASK_ORIGIN_KINDS)[number];

export interface TaskOrigin {
  kind: TaskOriginKind;
  ref?: string;
}

export interface TaskScope {
  in: string[];
  out: string[];
}

export interface TaskLinks {
  pr?: string;
  branch?: string;
  issueUrl?: string;
  chatIds?: string[];
}

export interface TaskRecord {
  version: typeof TASK_SCHEMA_VERSION;
  id: string;
  title: string;
  directory: string;
  origin: TaskOrigin;
  status: TaskStatus;
  objective: string;
  acceptanceCriteria: string[];
  scope: TaskScope;
  decisions: string[];
  threatModel: string;
  verification: string[];
  deliverable: string;
  links: TaskLinks;
  parentTaskId: string | null;
  followups: string[];
  briefSha256: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  directory: string;
  origin: TaskOrigin;
  status: TaskStatus;
  parentTaskId: string | null;
  followups: string[];
  links: TaskLinks;
  briefSha256: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDetail {
  task: TaskRecord;
  brief: string | null;
}

export interface TaskScopePatch {
  in?: string[];
  out?: string[];
}

export interface TaskPatch {
  title?: string;
  directory?: string;
  origin?: TaskOrigin;
  status?: TaskStatus;
  objective?: string;
  acceptanceCriteria?: string[];
  scope?: TaskScopePatch;
  decisions?: string[];
  threatModel?: string;
  verification?: string[];
  deliverable?: string;
  links?: TaskLinks;
  parentTaskId?: string | null;
  followups?: string[];
}

export const FROZEN_TASK_FIELDS = [
  "title",
  "directory",
  "origin",
  "objective",
  "acceptanceCriteria",
  "scope",
  "decisions",
  "threatModel",
  "verification",
  "deliverable",
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const RECORD_FIELDS = [
  "version",
  "id",
  "title",
  "directory",
  "origin",
  "status",
  "objective",
  "acceptanceCriteria",
  "scope",
  "decisions",
  "threatModel",
  "verification",
  "deliverable",
  "links",
  "parentTaskId",
  "followups",
  "briefSha256",
  "createdAt",
  "updatedAt",
] as const;

const CREATE_FIELDS = [
  "version",
  "id",
  "title",
  "directory",
  "origin",
  "status",
  "objective",
  "acceptanceCriteria",
  "scope",
  "decisions",
  "threatModel",
  "verification",
  "deliverable",
  "links",
  "parentTaskId",
  "followups",
] as const;

const PATCH_FIELDS = [
  "title",
  "directory",
  "origin",
  "status",
  "objective",
  "acceptanceCriteria",
  "scope",
  "decisions",
  "threatModel",
  "verification",
  "deliverable",
  "links",
  "parentTaskId",
  "followups",
] as const;

export const TASK_CREATE_FIELDS = CREATE_FIELDS;
export const TASK_UPDATE_FIELDS = PATCH_FIELDS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function invalid(message: string): AppError {
  return new AppError("invalid_task", message, 400);
}

function corrupt(path: string | undefined, message: string): AppError {
  const prefix = path === undefined ? "Task record" : `Task file ${path}`;
  return new AppError("task_corrupt", `${prefix} is invalid: ${message}`, 500);
}

function assertAllowedFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  error: (message: string) => AppError,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw error(`unknown field ${key}`);
  }
}

export function isValidTaskId(raw: unknown): raw is string {
  return typeof raw === "string" && UUID_PATTERN.test(raw);
}

export function validateTaskId(raw: unknown): string {
  if (!isValidTaskId(raw)) {
    throw new AppError("invalid_task_id", "Task id must be a UUID", 400);
  }
  return raw;
}

export function isValidTaskStatus(raw: unknown): raw is TaskStatus {
  return typeof raw === "string" && (TASK_STATUSES as readonly string[]).includes(raw);
}

function parseStatus(raw: unknown, error: (message: string) => AppError): TaskStatus {
  if (!isValidTaskStatus(raw)) {
    throw error(`status must be one of ${TASK_STATUSES.join(", ")}`);
  }
  return raw;
}

function parseString(raw: unknown, field: string, error: (message: string) => AppError): string {
  if (typeof raw !== "string") throw error(`${field} must be a string`);
  return raw;
}

function parseDirectory(raw: unknown, error: (message: string) => AppError): string {
  const directory = parseString(raw, "directory", error);
  if (directory.includes("\0")) throw error("directory must not contain NUL characters");
  if (directory.length > 0 && !isAbsolute(directory)) {
    throw error("directory must be an absolute project path");
  }
  return directory;
}

function parseStringArray(raw: unknown, field: string, error: (message: string) => AppError): string[] {
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "string")) {
    throw error(`${field} must be an array of strings`);
  }
  return [...(raw as string[])];
}

function parseTaskIdReference(raw: unknown, field: string, error: (message: string) => AppError): string {
  if (!isValidTaskId(raw)) throw error(`${field} must be a UUID`);
  return raw as string;
}

function parseParentTaskId(raw: unknown, error: (message: string) => AppError): string | null {
  if (raw === null) return null;
  return parseTaskIdReference(raw, "parentTaskId", error);
}

function parseFollowups(raw: unknown, error: (message: string) => AppError): string[] {
  if (!Array.isArray(raw)) throw error("followups must be an array of task ids");
  return raw.map((value, index) => parseTaskIdReference(value, `followups[${index}]`, error));
}

function parseOrigin(raw: unknown, error: (message: string) => AppError): TaskOrigin {
  if (!isRecord(raw)) throw error("origin must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== "kind" && key !== "ref") throw error(`origin has unknown field ${key}`);
  }
  const kind = raw.kind;
  if (typeof kind !== "string" || !(TASK_ORIGIN_KINDS as readonly string[]).includes(kind)) {
    throw error(`origin.kind must be one of ${TASK_ORIGIN_KINDS.join(", ")}`);
  }
  const origin: TaskOrigin = { kind: kind as TaskOriginKind };
  if (has(raw, "ref")) {
    origin.ref = parseString(raw.ref, "origin.ref", error);
  }
  return origin;
}

function parseLinks(raw: unknown, error: (message: string) => AppError): TaskLinks {
  if (!isRecord(raw)) throw error("links must be an object");
  for (const key of Object.keys(raw)) {
    if (!["pr", "branch", "issueUrl", "chatIds"].includes(key)) {
      throw error(`links has unknown field ${key}`);
    }
  }
  const links: TaskLinks = {};
  if (has(raw, "pr")) links.pr = parseString(raw.pr, "links.pr", error);
  if (has(raw, "branch")) links.branch = parseString(raw.branch, "links.branch", error);
  if (has(raw, "issueUrl")) links.issueUrl = parseString(raw.issueUrl, "links.issueUrl", error);
  if (has(raw, "chatIds")) links.chatIds = parseStringArray(raw.chatIds, "links.chatIds", error);
  return links;
}

function parseScopeRequired(raw: unknown, error: (message: string) => AppError): TaskScope {
  if (!isRecord(raw)) throw error("scope must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== "in" && key !== "out") throw error(`scope has unknown field ${key}`);
  }
  if (!has(raw, "in") || !has(raw, "out")) {
    throw error("scope must include in and out arrays");
  }
  return {
    in: parseStringArray(raw.in, "scope.in", error),
    out: parseStringArray(raw.out, "scope.out", error),
  };
}

function parseScopePatch(raw: unknown, error: (message: string) => AppError): TaskScopePatch {
  if (!isRecord(raw)) throw error("scope must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== "in" && key !== "out") throw error(`scope has unknown field ${key}`);
  }
  const scope: TaskScopePatch = {};
  if (has(raw, "in")) scope.in = parseStringArray(raw.in, "scope.in", error);
  if (has(raw, "out")) scope.out = parseStringArray(raw.out, "scope.out", error);
  return scope;
}

function parseTimestamp(raw: unknown, field: string, error: (message: string) => AppError): string {
  const timestamp = parseString(raw, field, error);
  if (timestamp.length === 0 || Number.isNaN(Date.parse(timestamp))) {
    throw error(`${field} must be an ISO timestamp`);
  }
  return timestamp;
}

function parseBriefSha256(raw: unknown, error: (message: string) => AppError): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || !SHA256_PATTERN.test(raw)) {
    throw error("briefSha256 must be null or a lowercase SHA-256 hex digest");
  }
  return raw;
}

function cloneOrigin(origin: TaskOrigin): TaskOrigin {
  return origin.ref === undefined ? { kind: origin.kind } : { kind: origin.kind, ref: origin.ref };
}

function cloneLinks(links: TaskLinks): TaskLinks {
  const copy: TaskLinks = {};
  if (links.pr !== undefined) copy.pr = links.pr;
  if (links.branch !== undefined) copy.branch = links.branch;
  if (links.issueUrl !== undefined) copy.issueUrl = links.issueUrl;
  if (links.chatIds !== undefined) copy.chatIds = [...links.chatIds];
  return copy;
}

function cloneTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    origin: cloneOrigin(task.origin),
    acceptanceCriteria: [...task.acceptanceCriteria],
    scope: { in: [...task.scope.in], out: [...task.scope.out] },
    decisions: [...task.decisions],
    verification: [...task.verification],
    links: cloneLinks(task.links),
    followups: [...task.followups],
  };
}

function validateTaskRecordId(raw: unknown, error: (message: string) => AppError): string {
  if (!isValidTaskId(raw)) throw error("id must be a UUID");
  return raw as string;
}

export function validateTaskRecord(
  raw: unknown,
  options: { id?: string; path?: string } = {},
): TaskRecord {
  const error = (message: string): AppError => corrupt(options.path, message);
  if (!isRecord(raw)) throw error("record must be a JSON object");
  if (!has(raw, "version") || typeof raw.version !== "number") {
    throw error("version must be 1");
  }
  if (raw.version !== TASK_SCHEMA_VERSION) {
    throw new AppError(
      "unsupported_task_version",
      `Task file ${options.path ?? "(unknown path)"} has unsupported schema version ${raw.version}`,
      500,
    );
  }
  assertAllowedFields(raw, RECORD_FIELDS, error);
  const missing = RECORD_FIELDS.filter((field) => (
    field !== "threatModel" && field !== "deliverable" && !has(raw, field)
  ));
  if (missing.length > 0) throw error(`missing fields ${missing.join(", ")}`);

  const id = validateTaskRecordId(raw.id, error);
  if (options.id !== undefined && id !== options.id) {
    throw error(`id ${id} does not match directory ${options.id}`);
  }
  return {
    version: TASK_SCHEMA_VERSION,
    id,
    title: parseString(raw.title, "title", error),
    directory: parseDirectory(raw.directory, error),
    origin: parseOrigin(raw.origin, error),
    status: parseStatus(raw.status, error),
    objective: parseString(raw.objective, "objective", error),
    acceptanceCriteria: parseStringArray(raw.acceptanceCriteria, "acceptanceCriteria", error),
    scope: parseScopeRequired(raw.scope, error),
    decisions: parseStringArray(raw.decisions, "decisions", error),
    threatModel: has(raw, "threatModel") ? parseString(raw.threatModel, "threatModel", error) : "",
    verification: parseStringArray(raw.verification, "verification", error),
    deliverable: has(raw, "deliverable") ? parseString(raw.deliverable, "deliverable", error) : "",
    links: parseLinks(raw.links, error),
    parentTaskId: parseParentTaskId(raw.parentTaskId, error),
    followups: parseFollowups(raw.followups, error),
    briefSha256: parseBriefSha256(raw.briefSha256, error),
    createdAt: parseTimestamp(raw.createdAt, "createdAt", error),
    updatedAt: parseTimestamp(raw.updatedAt, "updatedAt", error),
  };
}

export function createTaskRecord(
  raw: unknown,
  options: { id: string; now: string },
): TaskRecord {
  const id = validateTaskId(options.id);
  const error = (message: string): AppError => invalid(message);
  if (!isRecord(raw)) throw invalid("Task body must be a JSON object");
  assertAllowedFields(raw, CREATE_FIELDS, error);
  if (has(raw, "version") && raw.version !== TASK_SCHEMA_VERSION) {
    throw invalid("version must be 1");
  }
  if (has(raw, "id") && raw.id !== id) {
    throw invalid("id does not match the task id");
  }
  if (has(raw, "status") && raw.status !== "draft") {
    throw invalid("A new task must be created in draft status");
  }
  const scopeRaw = has(raw, "scope") ? raw.scope : { in: [], out: [] };
  return {
    version: TASK_SCHEMA_VERSION,
    id,
    title: has(raw, "title") ? parseString(raw.title, "title", error) : "",
    directory: has(raw, "directory") ? parseDirectory(raw.directory, error) : "",
    origin: has(raw, "origin") ? parseOrigin(raw.origin, error) : { kind: "manual" },
    status: "draft",
    objective: has(raw, "objective") ? parseString(raw.objective, "objective", error) : "",
    acceptanceCriteria: has(raw, "acceptanceCriteria")
      ? parseStringArray(raw.acceptanceCriteria, "acceptanceCriteria", error)
      : [],
    scope: parseScopeRequired(scopeRaw, error),
    decisions: has(raw, "decisions")
      ? parseStringArray(raw.decisions, "decisions", error)
      : [],
    threatModel: has(raw, "threatModel") ? parseString(raw.threatModel, "threatModel", error) : "",
    verification: has(raw, "verification")
      ? parseStringArray(raw.verification, "verification", error)
      : [],
    deliverable: has(raw, "deliverable") ? parseString(raw.deliverable, "deliverable", error) : "",
    links: has(raw, "links") ? parseLinks(raw.links, error) : {},
    parentTaskId: has(raw, "parentTaskId") ? parseParentTaskId(raw.parentTaskId, error) : null,
    followups: has(raw, "followups") ? parseFollowups(raw.followups, error) : [],
    briefSha256: null,
    createdAt: options.now,
    updatedAt: options.now,
  };
}

export function parseTaskPatch(raw: unknown): TaskPatch {
  const error = (message: string): AppError => invalid(message);
  if (!isRecord(raw)) throw invalid("Task update body must be a JSON object");
  assertAllowedFields(raw, PATCH_FIELDS, error);
  const patch: TaskPatch = {};
  if (has(raw, "title")) patch.title = parseString(raw.title, "title", error);
  if (has(raw, "directory")) patch.directory = parseDirectory(raw.directory, error);
  if (has(raw, "origin")) patch.origin = parseOrigin(raw.origin, error);
  if (has(raw, "status")) patch.status = parseStatus(raw.status, error);
  if (has(raw, "objective")) patch.objective = parseString(raw.objective, "objective", error);
  if (has(raw, "acceptanceCriteria")) {
    patch.acceptanceCriteria = parseStringArray(raw.acceptanceCriteria, "acceptanceCriteria", error);
  }
  if (has(raw, "scope")) patch.scope = parseScopePatch(raw.scope, error);
  if (has(raw, "decisions")) patch.decisions = parseStringArray(raw.decisions, "decisions", error);
  if (has(raw, "threatModel")) patch.threatModel = parseString(raw.threatModel, "threatModel", error);
  if (has(raw, "verification")) patch.verification = parseStringArray(raw.verification, "verification", error);
  if (has(raw, "deliverable")) patch.deliverable = parseString(raw.deliverable, "deliverable", error);
  if (has(raw, "links")) patch.links = parseLinks(raw.links, error);
  if (has(raw, "parentTaskId")) patch.parentTaskId = parseParentTaskId(raw.parentTaskId, error);
  if (has(raw, "followups")) patch.followups = parseFollowups(raw.followups, error);
  return patch;
}

export function applyTaskPatch(current: TaskRecord, patch: TaskPatch, updatedAt: string): TaskRecord {
  const next = cloneTask(current);
  next.updatedAt = updatedAt;
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.directory !== undefined) next.directory = patch.directory;
  if (patch.origin !== undefined) next.origin = cloneOrigin(patch.origin);
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.objective !== undefined) next.objective = patch.objective;
  if (patch.acceptanceCriteria !== undefined) next.acceptanceCriteria = [...patch.acceptanceCriteria];
  if (patch.scope !== undefined) {
    next.scope = {
      in: patch.scope.in === undefined ? [...next.scope.in] : [...patch.scope.in],
      out: patch.scope.out === undefined ? [...next.scope.out] : [...patch.scope.out],
    };
  }
  if (patch.decisions !== undefined) next.decisions = [...patch.decisions];
  if (patch.threatModel !== undefined) next.threatModel = patch.threatModel;
  if (patch.verification !== undefined) next.verification = [...patch.verification];
  if (patch.deliverable !== undefined) next.deliverable = patch.deliverable;
  if (patch.links !== undefined) next.links = cloneLinks(patch.links);
  if (patch.parentTaskId !== undefined) next.parentTaskId = patch.parentTaskId;
  if (patch.followups !== undefined) next.followups = [...patch.followups];
  return next;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => sameValue(value, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => has(right, key) && sameValue(left[key], right[key]));
  }
  return Object.is(left, right);
}

export function frozenTaskPatchFields(current: TaskRecord, patch: TaskPatch): string[] {
  const changed: string[] = [];
  for (const field of FROZEN_TASK_FIELDS) {
    if (patch[field] === undefined) continue;
    if (field === "scope" && patch.scope !== undefined) {
      const scope = patch.scope;
      if (
        (scope.in !== undefined && !sameValue(current.scope.in, scope.in))
        || (scope.out !== undefined && !sameValue(current.scope.out, scope.out))
      ) {
        changed.push("scope");
      }
      continue;
    }
    if (!sameValue(current[field], patch[field])) changed.push(field);
  }
  return changed;
}

export function validateReadyTask(task: TaskRecord): void {
  const problems: string[] = [];
  if (task.title.trim().length === 0) problems.push("title must not be empty");
  if (task.objective.trim().length === 0) problems.push("objective must not be empty");
  if (
    task.acceptanceCriteria.length === 0
    || task.acceptanceCriteria.every((criterion) => criterion.trim().length === 0)
  ) {
    problems.push("at least one acceptance criterion is required");
  }
  if (!Array.isArray(task.scope.in) || !Array.isArray(task.scope.out)) {
    problems.push("scope.in and scope.out must be arrays");
  }
  if (
    task.verification.length === 0
    || task.verification.every((entry) => entry.trim().length === 0)
  ) {
    problems.push("at least one verification entry is required");
  }
  if (problems.length > 0) {
    throw new AppError(
      "invalid_task",
      `Task ${task.id} cannot become ready: ${problems.join("; ")}`,
      400,
    );
  }
}

function markdownList(items: readonly string[]): string[] {
  if (items.length === 0) return ["None."];
  return items.map((item) => `- ${item}`);
}

export function renderTaskBrief(task: Pick<TaskRecord, "title" | "objective" | "acceptanceCriteria" | "scope" | "decisions" | "threatModel" | "verification" | "deliverable">): string {
  const lines: string[] = [];
  lines.push(`# ${task.title}`, "");
  lines.push("## Objective", "", task.objective, "");
  lines.push("## Acceptance criteria", "");
  if (task.acceptanceCriteria.length === 0) {
    lines.push("None.");
  } else {
    task.acceptanceCriteria.forEach((criterion, index) => {
      lines.push(`${index + 1}. AC-${index + 1}: ${criterion}`);
    });
  }
  lines.push("", "## Scope In", "", ...markdownList(task.scope.in));
  lines.push("", "## Scope Out", "", ...markdownList(task.scope.out));
  lines.push("", "## Decisions", "", ...markdownList(task.decisions));
  if (task.threatModel.trim().length > 0) {
    lines.push("", "## Threat model", "", task.threatModel);
  }
  lines.push("", "## Verification", "", ...markdownList(task.verification));
  if (task.deliverable.trim().length > 0) {
    lines.push("", "## Deliverable", "", task.deliverable);
  }
  return `${lines.join("\n")}\n`;
}

export function taskBriefSha256(brief: string): string {
  return createHash("sha256").update(brief, "utf8").digest("hex");
}

export function toTaskSummary(task: TaskRecord): TaskSummary {
  return {
    id: task.id,
    title: task.title,
    directory: task.directory,
    origin: cloneOrigin(task.origin),
    status: task.status,
    parentTaskId: task.parentTaskId,
    followups: [...task.followups],
    links: cloneLinks(task.links),
    briefSha256: task.briefSha256,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function serializeTaskRecord(task: TaskRecord): string {
  return `${JSON.stringify(task, null, 2)}\n`;
}

export function cloneTaskRecord(task: TaskRecord): TaskRecord {
  return cloneTask(task);
}
