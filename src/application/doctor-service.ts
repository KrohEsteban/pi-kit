import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ProcessRunner } from "./ports.js";
import {
  DEFAULT_DOCTOR_CACHE_TTL_MS,
  DEFAULT_DOCTOR_COMMAND_TIMEOUT_MS,
  type DoctorCheck,
  type DoctorReport,
  type RuntimePaths,
} from "../domain/config.js";
import { sharedAgentsStatus } from "../infrastructure/agent-instructions.js";
import { delegationCredentialStatus, readMemoryContextBudget, readMemoryContextSectionBudgets } from "../infrastructure/runtime-config.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { inspectPackageLock } from "../infrastructure/package-lock.js";
import { inspectPackagedPrompts, inspectPackagedSkills } from "../infrastructure/packaged-skills.js";
import { UpdateRepository } from "../infrastructure/update-repository.js";
import { MAX_DOCTOR_UPDATE_DETAIL_CHARS, boundDiagnostic } from "../domain/update.js";
import { errorMessage } from "../domain/errors.js";
import { MemoryService } from "./memory-service.js";
import { RetentionService } from "./retention-service.js";
import { TaskStore } from "./task-store.js";
import { isValidChatId } from "../domain/artifacts.js";

interface CommandCheck {
  command: string;
  args: string[];
  required: boolean;
}

const COMMANDS: Record<string, CommandCheck> = {
  node: { command: "node", args: ["--version"], required: true },
  pi: { command: "pi", args: ["--version"], required: true },
  docker: { command: "docker", args: ["--version"], required: true },
  "docker-daemon": { command: "docker", args: ["info", "--format", "{{.ServerVersion}}"], required: true },
  compose: { command: "docker", args: ["compose", "version"], required: true },
  git: { command: "git", args: ["--version"], required: true },
  gh: { command: "gh", args: ["--version"], required: false },
};

function memoryContextCheck(paths: RuntimePaths): DoctorCheck {
  try {
    const service = new MemoryService(new MemoryStore(), paths, {
      maxContextChars: readMemoryContextBudget(paths),
      sectionBudgets: readMemoryContextSectionBudgets(paths),
    });
    const health = service.healthSummary();
    const { context, indexes, unhealthySections: issues, overCapIndexes: overCap } = health;
    const advisory = indexes.filter((index) => index.key === "wiki" && !index.withinCap);
    const capSummary = indexes.map((index) => (
      `${index.path} ${index.rawChars}/${index.maxChars} chars`
    )).join(", ");
    const advisorySummary = advisory.map((index) => (
      `${index.path}:${index.rawChars}/${index.maxChars} chars over cap (hygiene advisory)`
    )).join(", ");
    if (health.healthy) {
      const detail = [
        `context ${context.chars}/${context.budget} chars`,
        "all sections within budgets",
        capSummary,
        advisory.length > 0 ? `advisory: ${advisorySummary}` : null,
      ].filter((part): part is string => part !== null).join("; ");
      return {
        name: "memory-context",
        required: false,
        ok: true,
        detail,
      };
    }
    const summary = [
      ...issues.map((section) => (
        `${section.key}:${section.omitted ? "omitted" : "truncated"} `
        + `${section.includedChars}/${section.rawChars} chars (budget ${section.budget})`
      )),
      ...overCap.map((index) => (
        `${index.path}:${index.rawChars}/${index.maxChars} chars over cap`
      )),
      ...(advisory.length > 0 ? [`advisory: ${advisorySummary}`] : []),
    ].join(", ");
    return {
      name: "memory-context",
      required: false,
      ok: false,
      detail: `context ${context.chars}/${context.budget} chars; prune memory sources (${summary})`,
    };
  } catch (error) {
    return {
      name: "memory-context",
      required: false,
      ok: false,
      detail: `could not compose memory context: ${errorMessage(error)}`,
    };
  }
}

function taskStoreCheck(paths: RuntimePaths): DoctorCheck {
  const directory = paths.tasksDirectory;
  let stats;
  try {
    stats = lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        name: "task-store",
        required: false,
        ok: true,
        detail: `no tasks recorded (${directory})`,
      };
    }
    return {
      name: "task-store",
      required: false,
      ok: false,
      detail: `could not inspect task store directory ${directory}: ${errorMessage(error)}`,
    };
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return {
      name: "task-store",
      required: false,
      ok: false,
      detail: `task store directory is not a regular directory: ${directory}`,
    };
  }
  if ((stats.mode & 0o400) === 0 || (stats.mode & 0o200) === 0 || (stats.mode & 0o100) === 0) {
    return {
      name: "task-store",
      required: false,
      ok: false,
      detail: `task store directory is not readable/writable/searchable (execute permission required): ${directory}`,
    };
  }
  try {
    accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    return {
      name: "task-store",
      required: false,
      ok: false,
      detail: `task store directory is not readable/writable/searchable (execute permission required): ${directory}: ${errorMessage(error)}`,
    };
  }
  try {
    const store = new TaskStore(paths);
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw new Error(`could not list task store directory ${directory}: ${errorMessage(error)}`);
    }
    let taskCount = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!isValidChatId(entry.name)) continue;
      taskCount += store.list(entry.name).length;
    }
    return {
      name: "task-store",
      required: false,
      ok: true,
      detail: `${taskCount} task(s) in ${directory}`,
    };
  } catch (error) {
    return {
      name: "task-store",
      required: false,
      ok: false,
      detail: `task store scan failed: ${errorMessage(error)}`,
    };
  }
}

interface RetentionCheckGuards {
  now?: () => Date;
  isBusy?: (chatId: string) => boolean;
  isAgentRunActive?: (runId: string) => boolean;
  isDelegatedSessionActive?: (role: string, sessionId: string) => boolean;
}

function retentionCheck(paths: RuntimePaths, guards: RetentionCheckGuards = {}): DoctorCheck {
  try {
    const service = new RetentionService(paths, guards);
    const stats = service.stats();
    const plan = service.run({ dryRun: true });
    const overdue = plan.totals.items > 0;
    const missingGuards = [
      ...(guards.isBusy === undefined ? ["busy-chat guard"] : []),
      ...(guards.isAgentRunActive === undefined ? ["active-run guard"] : []),
      ...(guards.isDelegatedSessionActive === undefined ? ["active-delegated-session guard"] : []),
    ];
    const activeChats = plan.sessions.skippedActive - plan.sessions.skippedActiveDelegated;
    const detail = [
      `sessions ${stats.sessions.files} files/${stats.sessions.bytes}B`,
      `agent-runs ${stats.agentRuns.directories} dirs/${stats.agentRuns.bytes}B`,
      `uploads ${stats.uploads.directories} dirs/${stats.uploads.bytes}B`,
      `artifacts ${stats.artifacts.directories} dirs/${stats.artifacts.bytes}B`,
      `memory-history ${stats.memoryHistory.records} records/${stats.memoryHistory.bytes}B`,
      `dry-run sessions ${plan.sessions.files} files/${plan.sessions.bytes}B (${plan.sessions.chats} chats, ${plan.sessions.orphanFiles} orphans, ${activeChats} active chats skipped, ${plan.sessions.skippedActiveDelegated} active delegated sessions skipped, ${plan.sessions.skippedBusy} busy skipped)`,
      `agent-runs ${plan.agentRuns.runs} runs/${plan.agentRuns.bytes}B`,
      `uploads ${plan.uploads.directories} dirs/${plan.uploads.bytes}B`,
      `artifacts ${plan.artifacts.files} files in ${plan.artifacts.directories} dirs/${plan.artifacts.bytes}B (${plan.artifacts.skippedBusy} busy skipped)`,
      `memory-history ${plan.memoryHistory.records} records/${plan.memoryHistory.bytes}B`,
      ...(plan.agentRuns.skippedActiveDream || plan.memoryHistory.skippedActiveDream
        ? [`live-state pruning skipped while Dream lease is active/unverifiable/corrupt: ${plan.dreamLease?.reason ?? "unknown reason"}`]
        : []),
      ...(missingGuards.length > 0
        ? [`conservative dry-run without ${missingGuards.join(", ")} may count active artifacts as overdue`]
        : []),
    ].join("; ");
    return {
      name: "retention",
      required: false,
      ok: !overdue,
      detail,
    };
  } catch (error) {
    return {
      name: "retention",
      required: false,
      ok: false,
      detail: `could not inspect retention state: ${errorMessage(error)}`,
    };
  }
}

export interface DoctorServiceOptions {
  commandTimeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => Date;
  isBusy?: (chatId: string) => boolean;
  isAgentRunActive?: (runId: string) => boolean;
  isDelegatedSessionActive?: (role: string, sessionId: string) => boolean;
}

interface CachedReport {
  checks: DoctorCheck[];
  ok: boolean;
  checkedAt: string;
  checkedAtMs: number;
}

export class DoctorService {
  readonly #commandTimeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #now: () => Date;
  readonly #retentionGuards: RetentionCheckGuards;
  #cache: CachedReport | null = null;

  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    options: DoctorServiceOptions = {},
  ) {
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_DOCTOR_COMMAND_TIMEOUT_MS;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DOCTOR_CACHE_TTL_MS;
    this.#now = options.now ?? (() => new Date());
    this.#retentionGuards = {
      ...(options.isBusy === undefined ? {} : { isBusy: options.isBusy }),
      ...(options.isAgentRunActive === undefined ? {} : { isAgentRunActive: options.isAgentRunActive }),
      ...(options.isDelegatedSessionActive === undefined
        ? {}
        : { isDelegatedSessionActive: options.isDelegatedSessionActive }),
    };
  }

  public async check(): Promise<DoctorCheck[]> {
    const commandChecks = await Promise.all(
      Object.entries(COMMANDS).map(async ([name, definition]) => {
        try {
          const result = await this.runner.run(definition.command, definition.args, this.#commandTimeoutMs);
          return {
            name,
            required: definition.required,
            ok: result.code === 0,
            detail: (result.stdout || result.stderr).split("\n")[0] ?? "unknown",
          } satisfies DoctorCheck;
        } catch (error) {
          return {
            name,
            required: definition.required,
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          } satisfies DoctorCheck;
        }
      }),
    );
    const checks = [...commandChecks];
    checks.push({
      name: "runtime-config",
      required: false,
      ok: existsSync(this.paths.envFile),
      detail: existsSync(this.paths.envFile) ? this.paths.home : "not initialized; run /pi-kit start",
    });
    const entrypoint = resolve(this.packageRoot, "bin", "pi-kit.mjs");
    checks.push({
      name: "engine-entrypoint",
      required: false,
      ok: existsSync(entrypoint),
      detail: existsSync(entrypoint) ? "present" : "missing bin/pi-kit.mjs",
    });
    const launcher = this.paths.launcherFile;
    let launcherReady = false;
    if (existsSync(launcher)) {
      launcherReady = (statSync(launcher).mode & 0o111) !== 0;
    }
    checks.push({
      name: "cli-launcher",
      required: false,
      ok: launcherReady,
      detail: launcherReady ? launcher : `not installed; run /pi-kit start or pi-kit service install (${launcher})`,
    });
    const sharedAgents = sharedAgentsStatus(this.packageRoot, this.paths);
    checks.push({
      name: "orchestrator-instructions",
      required: false,
      ok: sharedAgents.ok,
      detail: sharedAgents.detail,
    });
    const delegationCredential = delegationCredentialStatus(this.paths);
    checks.push({
      name: "delegation-credential",
      required: false,
      ok: delegationCredential.ok,
      detail: delegationCredential.detail,
    });
    const packageLock = await inspectPackageLock(
      this.runner,
      this.packageRoot,
      this.#commandTimeoutMs,
    );
    checks.push({
      name: "package-lock",
      required: false,
      ok: packageLock.ok,
      detail: packageLock.detail,
    });
    const packagedSkills = inspectPackagedSkills(this.packageRoot, this.paths);
    checks.push({
      name: "packaged-skills",
      required: false,
      ok: packagedSkills.ok,
      detail: packagedSkills.detail,
    });
    const packagedPrompts = inspectPackagedPrompts(this.packageRoot, this.paths);
    checks.push({
      name: "packaged-prompts",
      required: false,
      ok: packagedPrompts.ok,
      detail: packagedPrompts.detail,
    });
    checks.push(memoryContextCheck(this.paths));
    checks.push(taskStoreCheck(this.paths));
    checks.push(retentionCheck(this.paths, this.#retentionGuards));
    checks.push(this.updateOperationCheck());
    return checks;
  }

  private updateOperationCheck(): DoctorCheck {
    if (!existsSync(this.paths.databaseFile)) {
      return {
        name: "update-operation",
        required: false,
        ok: true,
        detail: "no host update operations recorded",
      };
    }
    let repository: UpdateRepository | null = null;
    try {
      repository = new UpdateRepository(this.paths.databaseFile);
      const latest = repository.latestOperation();
      if (latest === null) {
        return {
          name: "update-operation",
          required: false,
          ok: true,
          detail: "no host update operations recorded",
        };
      }
      const { operation, steps } = latest;
      const stepsDetail = steps.map((step) => `${step.name}:${step.status}`).join(",");
      const detail = boundDiagnostic(
        `status=${operation.status} id=${operation.id} kind=${operation.kind} finished=${operation.finishedAt ?? "-"} error=${operation.errorCode ?? "-"} previous=${operation.previousRevision ?? "-"} current=${operation.currentRevision ?? "-"} steps=${stepsDetail}`,
        MAX_DOCTOR_UPDATE_DETAIL_CHARS,
      );
      return {
        name: "update-operation",
        required: false,
        ok: operation.status !== "failed"
          && operation.status !== "interrupted"
          && operation.status !== "cancelled",
        detail,
      };
    } catch (error) {
      return {
        name: "update-operation",
        required: false,
        ok: false,
        detail: boundDiagnostic(
          `could not read update operations: ${errorMessage(error)}`,
          MAX_DOCTOR_UPDATE_DETAIL_CHARS,
        ),
      };
    } finally {
      repository?.close();
    }
  }

  public async report(options: { force?: boolean } = {}): Promise<DoctorReport> {
    const now = this.#now();
    const nowMs = now.getTime();
    if (
      options.force !== true
      && this.#cache !== null
      && nowMs - this.#cache.checkedAtMs < this.#cacheTtlMs
    ) {
      return {
        checks: this.#cache.checks,
        ok: this.#cache.ok,
        checkedAt: this.#cache.checkedAt,
        cached: true,
      };
    }
    const checks = await this.check();
    const ok = checks.every((check) => !check.required || check.ok);
    const checkedAt = now.toISOString();
    this.#cache = { checks, ok, checkedAt, checkedAtMs: nowMs };
    return { checks, ok, checkedAt, cached: false };
  }
}
