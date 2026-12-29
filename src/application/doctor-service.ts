import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
import { inspectSqliteIntegrity } from "../infrastructure/sqlite-database.js";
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

const MAX_DOCTOR_CHECK_DETAIL_CHARS = 1024;

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function sqliteIntegrityCheck(paths: RuntimePaths): DoctorCheck {
  const databasePath = paths.databaseFile;
  let stats;
  try {
    stats = lstatSync(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        name: "sqlite-integrity",
        required: false,
        ok: true,
        detail: `no database yet (${databasePath})`,
      };
    }
    return {
      name: "sqlite-integrity",
      required: false,
      ok: false,
      detail: boundDiagnostic(
        `could not inspect database ${databasePath}: ${errorMessage(error)}`,
        MAX_DOCTOR_CHECK_DETAIL_CHARS,
      ),
    };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      name: "sqlite-integrity",
      required: false,
      ok: false,
      detail: boundDiagnostic(
        `database is not a regular file: ${databasePath}`,
        MAX_DOCTOR_CHECK_DETAIL_CHARS,
      ),
    };
  }
  const inspection = inspectSqliteIntegrity(databasePath);
  return {
    name: "sqlite-integrity",
    required: false,
    ok: inspection.ok,
    detail: boundDiagnostic(
      inspection.ok
        ? `quick_check ok (${databasePath})`
        : `quick_check failed for ${databasePath}: ${inspection.detail}`,
      MAX_DOCTOR_CHECK_DETAIL_CHARS,
    ),
  };
}

function homePermissionsCheck(paths: RuntimePaths): DoctorCheck {
  const issues: string[] = [];
  let checked = 0;
  const directories = [
    paths.home,
    paths.sessionsDirectory,
    paths.agentRunsDirectory,
    paths.memoryDirectory,
    paths.artifactsDirectory,
    paths.tasksDirectory,
    paths.archiveDirectory,
    paths.stateDirectory,
    paths.runDirectory,
    dirname(paths.delegationBaseFile),
  ];
  for (const directory of new Set(directories)) {
    let stats;
    try {
      stats = lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      issues.push(`${directory} could not be inspected: ${errorMessage(error)}`);
      continue;
    }
    checked += 1;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      issues.push(`${directory} is not a regular directory`);
      continue;
    }
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      issues.push(`${directory} mode ${formatMode(mode)} (expected 0700 or stricter)`);
    }
  }
  const files = [paths.envFile, paths.databaseFile, paths.delegationCredentialFile];
  for (const file of new Set(files)) {
    let stats;
    try {
      stats = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      issues.push(`${file} could not be inspected: ${errorMessage(error)}`);
      continue;
    }
    checked += 1;
    if (stats.isSymbolicLink() || !stats.isFile()) {
      issues.push(`${file} is not a regular file`);
      continue;
    }
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      issues.push(`${file} mode ${formatMode(mode)} (expected 0600 or stricter)`);
    }
  }
  return {
    name: "home-permissions",
    required: false,
    ok: issues.length === 0,
    detail: boundDiagnostic(
      issues.length === 0
        ? `runtime permissions ok (${checked} path(s) checked)`
        : issues.join("; "),
      MAX_DOCTOR_CHECK_DETAIL_CHARS,
    ),
  };
}

function retentionCheck(paths: RuntimePaths): DoctorCheck {
  try {
    const stats = new RetentionService(paths).stats();
    const detail = [
      `delegated-sessions ${stats.delegatedSessions.files} files/${stats.delegatedSessions.bytes}B`,
      `agent-runs ${stats.agentRuns.directories} dirs/${stats.agentRuns.bytes}B`,
      ...stats.rejectedRoots.map((root) => (
        `${root.category} root rejected (not a regular directory): ${root.path}`
      )),
    ].join("; ");
    return {
      name: "retention",
      required: false,
      ok: stats.rejectedRoots.length === 0,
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
    checks.push(retentionCheck(this.paths));
    checks.push(sqliteIntegrityCheck(this.paths));
    checks.push(homePermissionsCheck(this.paths));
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
