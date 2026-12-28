import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DirectoryLocks } from "../application/directory-locks.js";
import {
  resolveProgressIntervalMs,
  resolveSupervisionConfig,
} from "../application/pi-child.js";
import type {
  PiChildProgress,
  PiChildRunner,
  PiChildSupervisionConfig,
  PiChildSupervisionEvent,
  PiChildSupervisionInput,
} from "../application/pi-child.js";
import { buildRoleRunRequest } from "../application/role-spec.js";
import type { DelegationBaseStore, ProcessRunner } from "../application/ports.js";
import {
  buildReviewDecision,
  type ReviewDecision,
} from "../application/review.js";
import type { RuntimePaths } from "../domain/config.js";
import {
  delegatedSessionDirectory,
  delegationBaseContextKey,
  delegationSessionId,
  delegationTaskFingerprint,
  validateDelegationBaseRecord,
  type DelegationBaseRecord,
} from "../domain/delegation-base.js";
import { AppError } from "../domain/errors.js";
import {
  DELEGATED_ROLES,
  isDelegatedRoleId,
  type DelegatedRoleId,
  type RoleDefinition,
  type RoleRegistry,
} from "../domain/role.js";
import { FileDelegationBaseStore } from "./delegation-base-store.js";
import { RpcPiChildRunner } from "./pi-child-runner.js";
import { loadRoleRegistry, requireRoleDefinition } from "./role-registry.js";
import { TERMINATE_GRACE_MS } from "./subprocess.js";

export type DelegationRole = DelegatedRoleId;

export interface DelegationProgressMeta {
  kind?: string;
  elapsedMs?: number;
}

export interface DelegationRequest {
  role: DelegationRole;
  directory: string;
  task: string;
  feedback: string;
  baseSha: string | null;
}

export interface DelegationResult {
  runId: string;
  role: DelegationRole;
  directory: string;
  baseSha: string | null;
  artifactDirectory: string;
  output: string;
  review: ReviewDecision | null;
  supervision?: PiChildSupervisionEvent[];
}

export function parseDelegationRequest(input: unknown, home: string): DelegationRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AppError("invalid_delegation", "Delegation request must be a JSON object", 400);
  }
  const record = input as Record<string, unknown>;
  if (Object.hasOwn(record, "mode")) {
    throw new AppError(
      "invalid_delegation_mode",
      "mode is no longer supported; developer has no plan or build mode",
      400,
    );
  }
  if (Object.hasOwn(record, "plan")) {
    throw new AppError(
      "invalid_plan",
      "plan is no longer supported; include requirements and acceptance criteria in task",
      400,
    );
  }
  if (!isDelegatedRoleId(record.role)) {
    throw new AppError("invalid_delegation_role", "role must be a delegated role", 400);
  }
  const role: DelegationRole = record.role;
  if (typeof record.directory !== "string" || record.directory.trim() === "") {
    throw new AppError("invalid_directory", "directory must be a non-empty string", 400);
  }
  const directory = resolve(home, record.directory.trim());
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new AppError("invalid_directory", `Delegation target must be an existing directory: ${directory}`, 400);
  }
  if (typeof record.task !== "string" || record.task.trim() === "") {
    throw new AppError("invalid_task", "task must be a non-empty string", 400);
  }
  const task = record.task.trim();
  const rawFeedback = record.feedback;
  if (rawFeedback !== undefined && typeof rawFeedback !== "string") {
    throw new AppError("invalid_feedback", "feedback must be a string when present", 400);
  }
  const feedback = typeof rawFeedback === "string" ? rawFeedback.trim() : "";
  const rawBaseSha = record.baseSha;
  if (rawBaseSha !== undefined && typeof rawBaseSha !== "string") {
    throw new AppError("invalid_base_sha", "baseSha must be a string when present", 400);
  }
  const baseSha = typeof rawBaseSha === "string" && rawBaseSha.trim() !== "" ? rawBaseSha.trim() : null;
  if (baseSha !== null && !/^[0-9a-fA-F]{7,64}$/.test(baseSha)) {
    throw new AppError("invalid_base_sha", "baseSha must be a hexadecimal git revision", 400);
  }
  return { role, directory, task, feedback, baseSha };
}

interface ActiveDelegation {
  runId: string;
  artifactRunId: string | null;
  chatId: string;
  directory: string;
  sessionId: string | null;
  controller: AbortController | null;
  cancelled: boolean;
  closed: Promise<void>;
  resolveClosed: () => void;
}

interface InvocationResult {
  runId: string;
  artifactDirectory: string;
  output: string;
  supervision: PiChildSupervisionEvent[];
}

interface RunMeta {
  id: string;
  chatId: string;
  role: DelegationRole;
  directory: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  baseSha: string | null;
  error: string | null;
  origin: string | null;
}

export class PiDelegationRuntime {
  readonly #activeByDirectory = new Map<string, ActiveDelegation>();
  readonly #activeByChat = new Map<string, Set<ActiveDelegation>>();
  readonly #chatTokens = new Map<string, string>();
  readonly #tokensToChat = new Map<string, string>();
  readonly #locks: DirectoryLocks;
  readonly #roles: RoleRegistry;
  readonly #timeoutOverrideMs: number | undefined;
  readonly #progressIntervalMs: number;
  readonly #supervision: PiChildSupervisionConfig;
  readonly #now: () => Date;
  readonly #baseEnv: NodeJS.ProcessEnv;
  readonly #childRunner: PiChildRunner;
  readonly #baseStore: DelegationBaseStore;
  readonly #chatExists: (chatId: string) => boolean;

  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    options: {
      timeoutMs?: number;
      progressIntervalMs?: number;
      supervision?: PiChildSupervisionInput;
      now?: () => Date;
      baseEnv?: NodeJS.ProcessEnv;
      locks?: DirectoryLocks;
      childRunner?: PiChildRunner;
      baseStore?: DelegationBaseStore;
      chatExists?: (chatId: string) => boolean;
    } = {},
  ) {
    this.#roles = loadRoleRegistry(packageRoot);
    this.#locks = options.locks ?? new DirectoryLocks();
    this.#timeoutOverrideMs = options.timeoutMs;
    this.#progressIntervalMs = resolveProgressIntervalMs(options.progressIntervalMs);
    this.#supervision = resolveSupervisionConfig(options.supervision);
    this.#now = options.now ?? (() => new Date());
    this.#baseEnv = options.baseEnv ?? process.env;
    this.#childRunner = options.childRunner ?? new RpcPiChildRunner(runner, { now: this.#now });
    this.#baseStore = options.baseStore ?? new FileDelegationBaseStore(paths.delegationBaseFile);
    this.#chatExists = options.chatExists ?? (() => true);
  }

  public issueChatToken(chatId: string): string {
    const previous = this.#chatTokens.get(chatId);
    if (previous !== undefined) this.#tokensToChat.delete(previous);
    const token = randomBytes(32).toString("hex");
    this.#chatTokens.set(chatId, token);
    this.#tokensToChat.set(token, chatId);
    return token;
  }

  public revokeChat(chatId: string): void {
    const token = this.#chatTokens.get(chatId);
    this.#chatTokens.delete(chatId);
    if (token !== undefined) this.#tokensToChat.delete(token);
  }

  public authorizeToken(token: string): string | undefined {
    const chatId = this.#tokensToChat.get(token);
    if (chatId === undefined) return undefined;
    if (!this.#chatExists(chatId)) {
      this.revokeChat(chatId);
      return undefined;
    }
    return chatId;
  }

  public validate(input: unknown): DelegationRequest {
    return parseDelegationRequest(input, this.paths.home);
  }

  public isDirectoryBusy(directory: string): boolean {
    return this.#locks.isLocked(directory);
  }

  public isRunActive(runId: string): boolean {
    for (const entry of this.#activeByDirectory.values()) {
      if (entry.artifactRunId === runId) return true;
    }
    return false;
  }

  public isSessionActive(sessionId: string): boolean {
    for (const entry of this.#activeByDirectory.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  public async run(
    chatId: string,
    request: DelegationRequest,
    onProgress: (message: string, progress?: DelegationProgressMeta) => void = () => {},
    origin: string | null = null,
  ): Promise<DelegationResult> {
    const directory = request.directory;
    if (!this.#locks.tryAcquire(directory)) {
      throw new AppError(
        "delegation_busy",
        `A delegated run is already active for directory ${directory}`,
        409,
      );
    }
    const runId = randomUUID();
    let resolveClosed = (): void => {};
    const closed = new Promise<void>((resolvePromise) => { resolveClosed = resolvePromise; });
    const entry: ActiveDelegation = {
      runId,
      artifactRunId: null,
      chatId,
      directory,
      sessionId: null,
      controller: null,
      cancelled: false,
      closed,
      resolveClosed,
    };
    this.#activeByDirectory.set(directory, entry);
    const chatEntries = this.#activeByChat.get(chatId) ?? new Set<ActiveDelegation>();
    chatEntries.add(entry);
    this.#activeByChat.set(chatId, chatEntries);
    try {
      if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      const baseSha = await this.#resolveTaskBase(entry, chatId, request);
      if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      const invocation = await this.#invoke(entry, chatId, request, baseSha, onProgress, origin);
      const review = DELEGATED_ROLES[request.role].resultKind === "review"
        ? buildReviewDecision(invocation.output)
        : null;
      return {
        runId: invocation.runId,
        role: request.role,
        directory,
        baseSha,
        artifactDirectory: invocation.artifactDirectory,
        output: invocation.output,
        review,
        ...(invocation.supervision.length > 0 ? { supervision: invocation.supervision } : {}),
      };
    } catch (error) {
      if (entry.controller !== null) entry.controller.abort();
      throw error;
    } finally {
      this.#activeByDirectory.delete(directory);
      const remaining = this.#activeByChat.get(chatId);
      remaining?.delete(entry);
      if (remaining !== undefined && remaining.size === 0) this.#activeByChat.delete(chatId);
      this.#locks.release(directory);
      entry.resolveClosed();
    }
  }

  async #invoke(
    entry: ActiveDelegation,
    chatId: string,
    request: DelegationRequest,
    baseSha: string | null,
    onProgress: (message: string, progress?: DelegationProgressMeta) => void,
    origin: string | null,
  ): Promise<InvocationResult> {
    const runId = randomUUID();
    entry.artifactRunId = runId;
    const artifactDirectory = join(this.paths.agentRunsDirectory, runId);
    const prompt = this.#prompt(request, baseSha);
    const definition = this.#definitionFor(request);
    const session = definition.context.session === "per-task"
      ? {
        sessionId: delegationSessionId({
          role: request.role,
          chatId,
          directory: request.directory,
          task: request.task,
        }),
        sessionDir: delegatedSessionDirectory(this.paths.sessionsDirectory, request.role),
      }
      : null;
    entry.sessionId = session?.sessionId ?? null;
    const label = definition.label;
    const meta: RunMeta = {
      id: runId,
      chatId,
      role: request.role,
      directory: request.directory,
      status: "running",
      startedAt: this.#now().toISOString(),
      finishedAt: null,
      exitCode: null,
      baseSha,
      error: null,
      origin,
    };
    const controller = new AbortController();
    if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
    entry.controller = controller;
    const childRequest = buildRoleRunRequest(definition, {
      runId,
      prompt,
      artifactDirectory,
      cwd: request.directory,
      ...(session === null ? {} : session),
      meta: meta as unknown as Record<string, unknown>,
      packageRoot: this.packageRoot,
      runtimeHome: this.paths.home,
      baseEnv: this.#baseEnv,
      supervision: this.#supervision,
      progressIntervalMs: this.#progressIntervalMs,
      onProgress: (progress: PiChildProgress) => {
        onProgress(progress.message, { kind: progress.kind, elapsedMs: progress.elapsedMs });
      },
      signal: controller.signal,
      now: this.#now,
      baseSha,
      ...(this.#timeoutOverrideMs === undefined ? {} : { timeoutMs: this.#timeoutOverrideMs }),
    });
    let outcome;
    try {
      outcome = await this.#childRunner.run(childRequest);
    } finally {
      if (entry.controller === controller) entry.controller = null;
    }
    if (outcome.status === "cancelled") {
      throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
    }
    if (outcome.status === "timed_out") {
      const detail = outcome.stderr.trim();
      const message = `${label} timed out after ${childRequest.timeoutMs}ms${detail.length > 0 ? `: ${detail}` : ""}`;
      throw new AppError("delegation_timeout", message, 500);
    }
    if (outcome.status === "failed") {
      if (outcome.failureReason === "stalled") {
        throw new AppError("delegation_stalled", outcome.error ?? `${label} stalled`, 500);
      }
      if (outcome.failureReason === "drift") {
        throw new AppError("delegation_drift", outcome.error ?? `${label} aborted for drift`, 500);
      }
      let message: string;
      if (outcome.failureReason === "empty_output") {
        message = `${label} returned empty output`;
      } else if (outcome.failureReason === "spawn") {
        message = outcome.error ?? `${label} failed to start`;
      } else if (outcome.failureReason === "rpc") {
        message = outcome.error ?? `${label} failed`;
      } else if (outcome.failureReason === "post_run") {
        message = outcome.error ?? `${label} failed`;
      } else {
        const failure = outcome.error
          ?? (outcome.stderr.trim()
            || (outcome.exitCode !== null ? `exit ${outcome.exitCode}` : "child exited without an exit code"));
        message = `${label} failed: ${failure}`;
      }
      throw new AppError("delegation_failed", message, 500);
    }
    return {
      runId,
      artifactDirectory,
      output: outcome.output,
      supervision: outcome.supervision,
    };
  }

  public cancelChat(chatId: string): void {
    const entries = this.#activeByChat.get(chatId);
    if (entries === undefined) return;
    for (const entry of [...entries]) this.#cancelEntry(entry);
  }

  public async dispose(): Promise<void> {
    const entries = [...this.#activeByDirectory.values()];
    for (const entry of entries) this.#cancelEntry(entry);
    if (entries.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(entries.map((entry) => entry.closed)),
      new Promise<void>((resolvePromise) => {
        timer = setTimeout(resolvePromise, TERMINATE_GRACE_MS * 3);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  #cancelEntry(entry: ActiveDelegation): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    entry.controller?.abort();
  }

  async #resolveTaskBase(
    entry: ActiveDelegation,
    chatId: string,
    request: DelegationRequest,
  ): Promise<string | null> {
    const contextKey = delegationBaseContextKey({
      chatId,
      directory: request.directory,
      task: request.task,
    });
    const taskFingerprint = delegationTaskFingerprint(request.task);
    if (request.baseSha !== null) {
      this.#persistBase(contextKey, taskFingerprint, request.baseSha);
      return request.baseSha;
    }
    const persisted = this.#loadPersistedBase(contextKey, taskFingerprint);
    if (persisted !== null) return persisted;
    if (DELEGATED_ROLES[request.role].basePolicy === "capture") {
      const head = await this.#resolveHead(request.directory);
      if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      // Intentional fail-closed behavior: non-git directories have no captured base, so the
      // capturing role returns null and records no base; required-base roles never assume HEAD.
      if (head === null) return null;
      this.#persistBase(contextKey, taskFingerprint, head);
      return head;
    }
    throw new AppError(
      "delegation_base_required",
      `No base commit is recorded for this ${request.role} task. Pass the task's base commit as baseSha or run developer for the same chat, directory, and task first; delegated review never assumes HEAD.`,
      400,
    );
  }

  #loadPersistedBase(contextKey: string, taskFingerprint: string): string | null {
    const stored = this.#baseStore.get(contextKey);
    if (stored === null) return null;
    const record = validateDelegationBaseRecord(stored);
    if (
      record === null
      || record.contextKey !== contextKey
      || record.taskFingerprint !== taskFingerprint
    ) {
      return null;
    }
    return record.baseSha;
  }

  #persistBase(contextKey: string, taskFingerprint: string, baseSha: string): void {
    const record: DelegationBaseRecord = {
      contextKey,
      taskFingerprint,
      baseSha,
      updatedAt: this.#now().toISOString(),
    };
    const validated = validateDelegationBaseRecord(record);
    if (validated === null) {
      throw new AppError("invalid_delegation_base", "Delegation base record is invalid", 500);
    }
    this.#baseStore.put(validated);
  }

  #definitionFor(request: DelegationRequest): RoleDefinition {
    return requireRoleDefinition(this.#roles, request.role);
  }

  #prompt(request: DelegationRequest, baseSha: string | null): string {
    const lines = [
      `Task:`,
      request.task,
      "",
      `Working directory: ${request.directory}`,
    ];
    if (baseSha !== null) lines.push("", `Base commit: ${baseSha}`);
    if (request.feedback.length > 0) {
      lines.push("", "Feedback:", request.feedback);
    }
    return lines.join("\n");
  }

  async #resolveHead(directory: string): Promise<string | null> {
    try {
      const inside = await this.runner.run("git", ["rev-parse", "--is-inside-work-tree"], 120_000, { cwd: directory });
      if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;
      const head = await this.runner.run("git", ["rev-parse", "HEAD"], 120_000, { cwd: directory });
      if (head.code !== 0) return null;
      const sha = head.stdout.trim();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }
}
