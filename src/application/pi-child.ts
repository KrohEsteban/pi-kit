import {
  DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS,
  DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES,
  DEFAULT_DELEGATION_MAX_CHANGED_FILES,
  DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS,
  DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER,
  DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS,
  MAX_PROGRESS_INTERVAL_MS,
  type DelegationRuntimeConfig,
} from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { PiChildRole } from "../domain/role.js";

export type { PiChildRole } from "../domain/role.js";

export type PiChildOutcomeStatus = "completed" | "failed" | "cancelled" | "timed_out";

export type PiChildFailureReason =
  | "spawn"
  | "rpc"
  | "exit"
  | "timeout"
  | "cancelled"
  | "stalled"
  | "drift"
  | "empty_output"
  | "post_run";

export interface PiChildSupervisionEvent {
  kind: string;
  at: string;
  detail: string;
  inactiveMs?: number;
  changedFiles?: number;
  limit?: number;
  tool?: string;
}

export interface PiChildProgress {
  kind: string;
  message: string;
  elapsedMs: number;
  lastActivityAt: string;
  currentTool: string | null;
  lastAssistantText: string;
  lastThinking: string;
  filesTouched: string[];
}

export interface PiChildPostRunContext {
  output: string;
  meta: Record<string, unknown>;
  request: PiChildRunRequest;
}

export interface PiChildSupervisionInput {
  stallTimeoutMs?: number;
  stallAbortMultiplier?: number;
  maxChangedFiles?: number;
  driftGraceMs?: number;
  driftHardMaxChangedFiles?: number;
}

export interface PiChildSupervisionConfig {
  stallTimeoutMs: number;
  stallAbortMultiplier: number;
  stallAbortMs: number;
  maxChangedFiles: number;
  driftGraceMs: number;
  driftHardMaxChangedFiles: number;
}

export interface PiChildRunRequest {
  runId: string;
  role: PiChildRole;
  label: string;
  artifactDirectory: string;
  prompt: string;
  systemPromptPaths: string[];
  tools: string;
  cwd: string;
  extraEnv?: Record<string, string>;
  timeoutMs: number;
  requireOutput?: boolean;
  outputArtifactFiles?: string[];
  meta: Record<string, unknown>;
  extensionPath: string;
  baseEnv?: NodeJS.ProcessEnv;
  progressIntervalMs?: number;
  onProgress?: (progress: PiChildProgress) => void;
  onSpawn?: (pid: number) => void;
  postRun?: (context: PiChildPostRunContext) => void | Promise<void>;
  signal?: AbortSignal;
  workspace?: { git: boolean; baseSha?: string | null };
  driftSupervision?: boolean;
  supervision?: PiChildSupervisionInput;
  now?: () => Date;
}

export interface PiChildOutcome {
  status: PiChildOutcomeStatus;
  output: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
  failureReason: PiChildFailureReason | null;
  startedAt: string;
  finishedAt: string;
  supervision: PiChildSupervisionEvent[];
}

export interface PiChildRunner {
  run(request: PiChildRunRequest): Promise<PiChildOutcome>;
}

export const PROGRESS_SNIPPET_CHARS = 160;
export const PROGRESS_MAX_CHARS = 600;

const PI_CHILD_RPC_RECORD_TYPES = new Set([
  "response",
  "extension_ui_request",
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "queue_update",
  "compaction_start",
  "compaction_end",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
  "extension_error",
]);

export interface PiChildRpcRecord extends Record<string, unknown> {
  type: string;
}

export function isPiChildRpcRecord(value: unknown): value is PiChildRpcRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && PI_CHILD_RPC_RECORD_TYPES.has(type);
}

export function resolveProgressIntervalMs(progressIntervalMs: number | undefined): number {
  const value = progressIntervalMs ?? DEFAULT_DELEGATION_PROGRESS_INTERVAL_SECONDS * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_PROGRESS_INTERVAL_MS) {
    throw new AppError(
      "invalid_delegation_progress_interval",
      "progress interval must be a positive finite number of milliseconds",
      500,
    );
  }
  return Math.max(1, value);
}

const SUPERVISION_TICK_MAX_MS = 1_000;
const SUPERVISION_TICK_MIN_MS = 50;
const DRIFT_STEER_MESSAGE_MAX_CHARS = 400;

export function resolveSupervisionConfig(input: PiChildSupervisionInput = {}): PiChildSupervisionConfig {
  const rawTimeout = input.stallTimeoutMs ?? DEFAULT_DELEGATION_STALL_TIMEOUT_SECONDS * 1000;
  if (
    typeof rawTimeout !== "number"
    || !Number.isFinite(rawTimeout)
    || rawTimeout < 0
    || (rawTimeout > 0 && rawTimeout < 1)
  ) {
    throw new AppError(
      "invalid_delegation_stall_timeout",
      "delegation_stall_timeout_seconds must be a finite non-negative number",
      500,
    );
  }
  const stallTimeoutMs = rawTimeout === 0 ? 0 : Math.round(rawTimeout);
  if (!Number.isFinite(stallTimeoutMs)) {
    throw new AppError(
      "invalid_delegation_stall_timeout",
      "delegation_stall_timeout_seconds must be a finite non-negative number",
      500,
    );
  }
  const rawMultiplier = input.stallAbortMultiplier ?? DEFAULT_DELEGATION_STALL_ABORT_MULTIPLIER;
  if (typeof rawMultiplier !== "number" || !Number.isFinite(rawMultiplier) || rawMultiplier < 1) {
    throw new AppError(
      "invalid_delegation_stall_abort_multiplier",
      "delegation_stall_abort_multiplier must be a finite number >= 1",
      500,
    );
  }
  const stallAbortMs = stallTimeoutMs === 0 ? 0 : stallTimeoutMs * rawMultiplier;
  if (!Number.isFinite(stallAbortMs)) {
    throw new AppError(
      "invalid_delegation_stall_abort_multiplier",
      "delegation_stall_abort_multiplier produces a non-finite abort timeout",
      500,
    );
  }
  const rawMaxChanged = input.maxChangedFiles ?? DEFAULT_DELEGATION_MAX_CHANGED_FILES;
  if (typeof rawMaxChanged !== "number" || !Number.isSafeInteger(rawMaxChanged) || rawMaxChanged < 0) {
    throw new AppError(
      "invalid_delegation_max_changed_files",
      "delegation_max_changed_files must be a non-negative integer",
      500,
    );
  }
  const rawDriftGrace = input.driftGraceMs ?? DEFAULT_DELEGATION_DRIFT_GRACE_SECONDS * 1000;
  if (
    typeof rawDriftGrace !== "number"
    || !Number.isFinite(rawDriftGrace)
    || rawDriftGrace < 0
    || (rawDriftGrace > 0 && rawDriftGrace < 1)
  ) {
    throw new AppError(
      "invalid_delegation_drift_grace",
      "delegation_drift_grace_seconds must be a finite non-negative number",
      500,
    );
  }
  const driftGraceMs = rawDriftGrace === 0 ? 0 : Math.round(rawDriftGrace);
  if (!Number.isFinite(driftGraceMs)) {
    throw new AppError(
      "invalid_delegation_drift_grace",
      "delegation_drift_grace_seconds must be a finite non-negative number",
      500,
    );
  }
  const rawHardMax = input.driftHardMaxChangedFiles ?? DEFAULT_DELEGATION_DRIFT_HARD_MAX_CHANGED_FILES;
  if (typeof rawHardMax !== "number" || !Number.isSafeInteger(rawHardMax) || rawHardMax < 0) {
    throw new AppError(
      "invalid_delegation_drift_hard_max_changed_files",
      "delegation_drift_hard_max_changed_files must be a non-negative integer",
      500,
    );
  }
  if (rawMaxChanged > 0 && rawHardMax > 0 && rawHardMax <= rawMaxChanged) {
    throw new AppError(
      "invalid_delegation_drift_limits",
      "delegation_drift_hard_max_changed_files must be greater than delegation_max_changed_files when both are enabled",
      500,
    );
  }
  return {
    stallTimeoutMs,
    stallAbortMultiplier: rawMultiplier,
    stallAbortMs,
    maxChangedFiles: rawMaxChanged,
    driftGraceMs,
    driftHardMaxChangedFiles: rawHardMax,
  };
}

export function resolveSupervisionTickMs(
  supervision: PiChildSupervisionConfig,
  requested?: number,
): number {
  if (requested !== undefined) {
    if (
      typeof requested !== "number"
      || !Number.isFinite(requested)
      || requested <= 0
      || requested > MAX_PROGRESS_INTERVAL_MS
    ) {
      throw new AppError(
        "invalid_supervision_tick",
        "supervision tick must be a positive finite number of milliseconds",
        500,
      );
    }
    return Math.max(1, Math.round(requested));
  }
  const candidates = [SUPERVISION_TICK_MAX_MS];
  if (supervision.stallTimeoutMs > 0) candidates.push(supervision.stallTimeoutMs / 4);
  if (supervision.driftGraceMs > 0) candidates.push(supervision.driftGraceMs / 4);
  const scaled = Math.min(...candidates);
  return Math.max(SUPERVISION_TICK_MIN_MS, Math.min(SUPERVISION_TICK_MAX_MS, Math.round(scaled)));
}

export function supervisionInputFromDelegationConfig(
  config: DelegationRuntimeConfig,
): PiChildSupervisionInput {
  return {
    stallTimeoutMs: config.stallTimeoutMs,
    stallAbortMultiplier: config.stallAbortMultiplier,
    maxChangedFiles: config.maxChangedFiles,
    driftGraceMs: config.driftGraceMs,
    driftHardMaxChangedFiles: config.driftHardMaxChangedFiles,
  };
}

export function isValidGitRevision(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]{7,64}$/.test(value);
}

export function mergeChangedPaths(...pathLists: ReadonlyArray<readonly string[]>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of pathLists) {
    for (const path of list) {
      if (path === "" || seen.has(path)) continue;
      seen.add(path);
      merged.push(path);
    }
  }
  return merged;
}

export function buildDriftSteerMessage(input: { changedFiles: number; maxChangedFiles: number }): string {
  return boundText(
    `Scope supervision: ${input.changedFiles} files changed since the base commit (limit ${input.maxChangedFiles}). Stop expanding scope: do not start new work or touch additional files, wrap up the current change, and report what you completed and what remains.`,
    DRIFT_STEER_MESSAGE_MAX_CHARS,
  );
}

export function boundText(value: string, limit = 2000): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (limit <= 0) return "";
  if (collapsed.length <= limit) return collapsed;
  if (limit === 1) return "…";
  return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export interface PiChildProgressFormatInput {
  label: string;
  kind: string;
  elapsedMs: number;
  status?: PiChildOutcomeStatus;
  directory?: string;
  runId?: string;
  supervisionDetail?: string;
  currentTool?: string | null;
  lastAssistantText?: string;
  lastThinking?: string;
  filesTouched?: readonly string[];
}

const SUPERVISION_PROGRESS_KINDS: Record<string, string> = {
  stall_warning: "stall warning",
  stall_abort: "stalled and aborted",
  drift_warning: "drift warning",
  drift_steer: "steer sent",
  drift_steer_failed: "steer failed",
  drift_abort: "aborted for drift",
};

export function formatPiChildProgress(input: PiChildProgressFormatInput): string {
  const supervisionHead = SUPERVISION_PROGRESS_KINDS[input.kind];
  if (supervisionHead !== undefined) {
    const parts = [
      `${input.label} ${supervisionHead}`,
      `elapsed ${formatElapsed(input.elapsedMs)}`,
    ];
    if (input.supervisionDetail !== undefined && input.supervisionDetail.trim() !== "") {
      parts.push(boundText(input.supervisionDetail, PROGRESS_SNIPPET_CHARS));
    }
    return boundText(parts.join("; "), PROGRESS_MAX_CHARS);
  }
  let head: string;
  if (input.kind === "start") {
    const location = input.directory === undefined ? "" : ` in ${input.directory}`;
    const run = input.runId === undefined ? "" : ` (run ${input.runId})`;
    head = `${input.label} started${location}${run}`;
  } else if (input.kind === "end") {
    const verb = input.status === "cancelled"
      ? "cancelled"
      : input.status === "timed_out"
        ? "timed out"
        : input.status === "failed"
          ? "failed"
          : "finished";
    head = `${input.label} ${verb}`;
  } else if (input.kind === "rework") {
    head = `${input.label} rework`;
  } else {
    head = `${input.label} running`;
  }
  const parts = [head, `elapsed ${formatElapsed(input.elapsedMs)}`];
  if (input.supervisionDetail !== undefined && input.supervisionDetail.trim() !== "") {
    parts.push(boundText(input.supervisionDetail, PROGRESS_SNIPPET_CHARS));
  }
  if (input.currentTool !== undefined && input.currentTool !== null && input.currentTool !== "") {
    parts.push(`tool: ${boundText(input.currentTool, 80)}`);
  }
  const touched = input.filesTouched ?? [];
  if (touched.length > 0) {
    const shown = touched.slice(0, 5).map((file) => boundText(file, 80));
    const extra = touched.length > shown.length ? ` (+${touched.length - shown.length})` : "";
    parts.push(`files: ${shown.join(", ")}${extra}`);
  }
  const recent = (input.lastAssistantText ?? "").trim() || (input.lastThinking ?? "").trim();
  if (recent !== "") {
    parts.push(`last: ${boundText(recent, PROGRESS_SNIPPET_CHARS)}`);
  }
  return boundText(parts.join("; "), PROGRESS_MAX_CHARS);
}

export function shouldEmitProgress(
  lastEmittedAt: number | null,
  now: number,
  intervalMs: number,
  milestone = false,
): boolean {
  if (milestone) return true;
  if (lastEmittedAt === null) return true;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return true;
  return now - lastEmittedAt >= intervalMs;
}

function splitGitEntries(raw: string): string[] {
  if (raw.includes("\0")) return raw.split("\0");
  return raw.split(/\r?\n/);
}

export function parseGitStatusPorcelain(raw: string): string[] {
  const entries = splitGitEntries(raw);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path.length === 0) continue;
    paths.push(path);
    if (status[0] === "R" || status[0] === "C") {
      index += 1;
    }
  }
  return [...new Set(paths)];
}

export function parseGitNameOnly(raw: string): string[] {
  const paths = splitGitEntries(raw)
    .map((entry) => entry.replace(/\r$/, ""))
    .filter((entry) => entry.length > 0);
  return [...new Set(paths)];
}

export function resolveOutputArtifactFiles(outputArtifactFiles: readonly string[] = []): string[] {
  const names = ["output.md"];
  for (const name of outputArtifactFiles) {
    const trimmed = name.trim();
    if (trimmed.length > 0 && !names.includes(trimmed)) names.push(trimmed);
  }
  return names;
}
