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
  PiChildRunRequest,
  PiChildRunner,
  PiChildSupervisionConfig,
  PiChildSupervisionEvent,
  PiChildSupervisionInput,
} from "../application/pi-child.js";
import type { ProcessRunner } from "../application/ports.js";
import {
  escalationQuestion,
  evaluateReview,
  parseReview,
  reworkFeedback,
  type ReviewDecision,
} from "../application/review.js";
import {
  DEFAULT_REVIEW_REWORK_ROUNDS,
  type RuntimePaths,
} from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { RpcPiChildRunner } from "./pi-child-runner.js";
import { TERMINATE_GRACE_MS } from "./subprocess.js";

export const DELEGATION_TIMEOUT_MS = 20 * 60_000;
export const DEVELOPER_PLAN_TOOLS = "read,grep,find,ls,web_search,web_fetch";
export const DEVELOPER_BUILD_TOOLS = "read,write,edit,grep,find,ls,bash,web_search,web_fetch";
export const REVIEWER_TOOLS = "read,grep,find,ls,bash,web_search,web_fetch";

export type DelegationRole = "developer" | "reviewer";
export type DelegationMode = "plan" | "build";

export interface DelegationProgressMeta {
  kind?: string;
  elapsedMs?: number;
}

export interface DelegationRequest {
  role: DelegationRole;
  directory: string;
  task: string;
  mode: DelegationMode | null;
  plan: string;
  feedback: string;
  baseSha: string | null;
}

export interface DelegationResult {
  runId: string;
  role: DelegationRole;
  mode: DelegationMode | null;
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
  if (record.role !== "developer" && record.role !== "reviewer") {
    throw new AppError("invalid_delegation_role", "role must be developer or reviewer", 400);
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
  const rawPlan = record.plan;
  if (rawPlan !== undefined && typeof rawPlan !== "string") {
    throw new AppError("invalid_plan", "plan must be a string when present", 400);
  }
  const plan = typeof rawPlan === "string" ? rawPlan.trim() : "";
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

  let mode: DelegationMode | null = null;
  if (role === "developer") {
    if (record.mode !== "plan" && record.mode !== "build") {
      throw new AppError("invalid_delegation_mode", "developer mode must be plan or build", 400);
    }
    mode = record.mode;
    if (mode === "build" && plan === "") {
      throw new AppError("plan_required", "developer build requires the approved plan in plan", 400);
    }
  } else if (plan === "") {
    throw new AppError("plan_required", "reviewer requires the approved plan in plan", 400);
  }
  return { role, directory, task, mode, plan, feedback, baseSha };
}

interface ActiveDelegation {
  runId: string;
  chatId: string;
  directory: string;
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
  mode: DelegationMode | null;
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
  readonly #baseShas = new Map<string, string>();
  readonly #locks: DirectoryLocks;
  readonly #timeoutMs: number;
  readonly #maxReworkRounds: number;
  readonly #progressIntervalMs: number;
  readonly #supervision: PiChildSupervisionConfig;
  readonly #now: () => Date;
  readonly #baseEnv: NodeJS.ProcessEnv;
  readonly #childRunner: PiChildRunner;

  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    options: {
      timeoutMs?: number;
      maxReworkRounds?: number;
      progressIntervalMs?: number;
      supervision?: PiChildSupervisionInput;
      now?: () => Date;
      baseEnv?: NodeJS.ProcessEnv;
      locks?: DirectoryLocks;
      childRunner?: PiChildRunner;
    } = {},
  ) {
    this.#locks = options.locks ?? new DirectoryLocks();
    this.#timeoutMs = options.timeoutMs ?? DELEGATION_TIMEOUT_MS;
    const maxReworkRounds = options.maxReworkRounds ?? DEFAULT_REVIEW_REWORK_ROUNDS;
    if (!Number.isInteger(maxReworkRounds) || maxReworkRounds < 1) {
      throw new AppError("invalid_review_rework_rounds", "review_rework_rounds must be a positive integer", 500);
    }
    this.#maxReworkRounds = maxReworkRounds;
    this.#progressIntervalMs = resolveProgressIntervalMs(options.progressIntervalMs);
    this.#supervision = resolveSupervisionConfig(options.supervision);
    this.#now = options.now ?? (() => new Date());
    this.#baseEnv = options.baseEnv ?? process.env;
    this.#childRunner = options.childRunner ?? new RpcPiChildRunner(runner, { now: this.#now });
  }

  public issueChatToken(chatId: string): string {
    const previous = this.#chatTokens.get(chatId);
    if (previous !== undefined) this.#tokensToChat.delete(previous);
    const token = randomBytes(32).toString("hex");
    this.#chatTokens.set(chatId, token);
    this.#tokensToChat.set(token, chatId);
    return token;
  }

  public authorizeToken(token: string): string | undefined {
    return this.#tokensToChat.get(token);
  }

  public validate(input: unknown): DelegationRequest {
    return parseDelegationRequest(input, this.paths.home);
  }

  public isDirectoryBusy(directory: string): boolean {
    return this.#locks.isLocked(directory);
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
      chatId,
      directory,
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
      const key = `${chatId}\0${directory}`;
      let baseSha = request.baseSha;
      if (request.role === "developer") {
        if (!this.#baseShas.has(key)) {
          const head = await this.#resolveHead(directory);
          if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
          if (head !== null) this.#baseShas.set(key, head);
        }
        baseSha = this.#baseShas.get(key) ?? null;
      } else {
        baseSha = request.baseSha ?? this.#baseShas.get(key) ?? await this.#resolveHead(directory);
        if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      }
      if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      if (request.role === "developer") {
        const invocation = await this.#invoke(entry, chatId, request, baseSha, onProgress, origin);
        return {
          runId: invocation.runId,
          role: request.role,
          mode: request.mode,
          directory,
          baseSha,
          artifactDirectory: invocation.artifactDirectory,
          output: invocation.output,
          review: null,
          ...(invocation.supervision.length > 0 ? { supervision: invocation.supervision } : {}),
        };
      }
      return await this.#runReviewLoop(entry, chatId, request, baseSha, onProgress, origin);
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

  async #runReviewLoop(
    entry: ActiveDelegation,
    chatId: string,
    request: DelegationRequest,
    baseSha: string | null,
    onProgress: (message: string, progress?: DelegationProgressMeta) => void,
    origin: string | null,
  ): Promise<DelegationResult> {
    const reviewRunIds: string[] = [];
    const reworkRunIds: string[] = [];
    const supervision: PiChildSupervisionEvent[] = [];
    let reworkRounds = 0;
    for (let reviewRound = 1; ; reviewRound += 1) {
      if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
      const reviewRun = await this.#invoke(entry, chatId, request, baseSha, onProgress, origin);
      reviewRunIds.push(reviewRun.runId);
      supervision.push(...reviewRun.supervision);
      const parsed = parseReview(reviewRun.output);
      const evaluation = evaluateReview(parsed, {
        reworkRounds,
        maxReworkRounds: this.#maxReworkRounds,
      });
      if (evaluation.action === "rework") {
        if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
        reworkRounds += 1;
        onProgress(
          `developer (build) rework round ${reworkRounds} for review findings`,
          { kind: "rework" },
        );
        const developerRequest: DelegationRequest = {
          role: "developer",
          directory: request.directory,
          task: request.task,
          mode: "build",
          plan: request.plan,
          feedback: reworkFeedback(parsed),
          baseSha: null,
        };
        const reworkRun = await this.#invoke(entry, chatId, developerRequest, baseSha, onProgress, origin);
        reworkRunIds.push(reworkRun.runId);
        supervision.push(...reworkRun.supervision);
        continue;
      }
      const escalationReason = evaluation.action === "escalate" ? evaluation.reason : null;
      const question = escalationReason === null
        ? null
        : escalationQuestion(escalationReason, this.#maxReworkRounds);
      const review: ReviewDecision = {
        verdict: parsed.verdict.status === "valid" ? parsed.verdict.verdict : null,
        parseStatus: parsed.verdict.status,
        verdictLine: parsed.verdict.line,
        blocking: parsed.blocking,
        nonBlocking: parsed.nonBlocking,
        outOfScope: parsed.outOfScope,
        action: evaluation.action === "approved" ? "approved" : "escalate",
        escalationReason,
        question,
        rounds: reviewRound,
        reworkRounds,
        maxReworkRounds: this.#maxReworkRounds,
        reviewRunIds,
        reworkRunIds,
      };
      return {
        runId: reviewRun.runId,
        role: "reviewer",
        mode: null,
        directory: request.directory,
        baseSha,
        artifactDirectory: reviewRun.artifactDirectory,
        output: reviewRun.output,
        review,
        ...(supervision.length > 0 ? { supervision } : {}),
      };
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
    const artifactDirectory = join(this.paths.agentRunsDirectory, runId);
    const prompt = this.#prompt(request, baseSha);
    const label = request.role === "developer" ? `developer (${request.mode ?? "plan"})` : "reviewer";
    const meta: RunMeta = {
      id: runId,
      chatId,
      role: request.role,
      mode: request.mode,
      directory: request.directory,
      status: "running",
      startedAt: this.#now().toISOString(),
      finishedAt: null,
      exitCode: null,
      baseSha,
      error: null,
      origin,
    };
    const tools = request.role === "developer"
      ? (request.mode === "build" ? DEVELOPER_BUILD_TOOLS : DEVELOPER_PLAN_TOOLS)
      : REVIEWER_TOOLS;
    const extraEnv: Record<string, string> = {};
    if (request.role === "developer" && request.mode === "build") {
      extraEnv.PI_KIT_DEVELOPER_MODE = "1";
      extraEnv.PI_KIT_DELEGATION_CWD = resolve(request.directory);
    } else if (request.role === "reviewer") {
      extraEnv.PI_KIT_REVIEWER_MODE = "1";
    }
    const rolePath = resolve(
      this.packageRoot,
      "roles",
      request.role === "developer" ? "developer.md" : "reviewer.md",
    );
    const controller = new AbortController();
    if (entry.cancelled) throw new AppError("delegation_cancelled", "Delegated run cancelled", 409);
    entry.controller = controller;
    const writing = request.role === "developer" && request.mode === "build";
    const workspace = baseSha !== null ? { git: true, baseSha } : undefined;
    const childRequest: PiChildRunRequest = {
      runId,
      role: request.role,
      label,
      artifactDirectory,
      prompt,
      systemPromptPaths: [rolePath],
      tools,
      cwd: request.directory,
      extraEnv,
      timeoutMs: this.#timeoutMs,
      requireOutput: true,
      outputArtifactFiles: ["output.md"],
      meta: meta as unknown as Record<string, unknown>,
      extensionPath: resolve(this.packageRoot, "extensions", "index.ts"),
      baseEnv: this.#baseEnv,
      progressIntervalMs: this.#progressIntervalMs,
      onProgress: (progress: PiChildProgress) => {
        onProgress(progress.message, { kind: progress.kind, elapsedMs: progress.elapsedMs });
      },
      signal: controller.signal,
      ...(workspace === undefined ? {} : { workspace }),
      supervision: {
        stallTimeoutMs: this.#supervision.stallTimeoutMs,
        stallAbortMultiplier: this.#supervision.stallAbortMultiplier,
        maxChangedFiles: writing ? this.#supervision.maxChangedFiles : 0,
        driftGraceMs: this.#supervision.driftGraceMs,
        driftHardMaxChangedFiles: writing ? this.#supervision.driftHardMaxChangedFiles : 0,
      },
      now: this.#now,
    };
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
      const message = `${label} timed out after ${this.#timeoutMs}ms${detail.length > 0 ? `: ${detail}` : ""}`;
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
        const failure = outcome.error ?? (outcome.stderr.trim() || outcome.output || `exit ${outcome.exitCode ?? -1}`);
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

  #prompt(request: DelegationRequest, baseSha: string | null): string {
    const lines = [
      `Task:`,
      request.task,
      "",
      `Working directory: ${request.directory}`,
    ];
    if (request.role === "developer" && request.mode === "plan") {
      lines.push(
        "",
        "Produce one concrete implementation plan as Markdown. Name the files to change, the verification commands, and measurable success criteria. Do not edit files.",
      );
      if (request.feedback.length > 0) {
        lines.push(
          "",
          "Operator feedback on the previous plan (include any previous plan details in this feedback):",
          request.feedback,
        );
      }
      return lines.join("\n");
    }
    if (request.role === "developer") {
      lines.push(
        "",
        "Approved plan:",
        request.plan,
        "",
        "Implement the approved plan in the working tree. Run the relevant checks and fix failures. Do not commit, push, switch branches, or call gh.",
      );
      if (request.feedback.length > 0) {
        lines.push("", "Review findings to address:", request.feedback);
      }
      return lines.join("\n");
    }
    lines.push(
      "",
      "Approved plan:",
      request.plan,
      "",
      `Base commit: ${baseSha ?? "not available (directory may not be a git repository)"}`,
      "Inspect the working-tree changes against the base commit and the approved plan using read-only commands.",
      "Start your answer with exactly one verdict line: VERDICT: APPROVE, VERDICT: REQUEST CHANGES, or VERDICT: COMMENT.",
      "Then list Blocking findings and Non-blocking findings with file and line references, and list out-of-scope findings separately. Do not edit files.",
    );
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
