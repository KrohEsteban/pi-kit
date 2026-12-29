import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
import type { NotificationPublisher } from "../domain/notification.js";
import type { RoleDefinition } from "../domain/role.js";
import { DreamLockRepository } from "../infrastructure/dream-lock-repository.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";
import { SystemProcessLiveness } from "../infrastructure/process-liveness.js";
import { loadRoleRegistry, requireRoleDefinition } from "../infrastructure/role-registry.js";
import {
  DreamLease,
  DreamLockManager,
  dreamLockUnavailableError,
  type DreamLockRecoveryResult,
} from "./dream-lock.js";
import {
  DreamCompletionProducer,
  DreamFailureProducer,
  type DreamFailureCode,
} from "./dream-notification-producer.js";
import type { MemoryService, MemoryCompactionResult, MemoryHealthSummary } from "./memory-service.js";
import { MEMORY_FILE_MAX_CHARS, WIKI_INDEX_MAX_CHARS } from "./memory-service.js";
import {
  MemoryHealthNotificationProducer,
  memoryHealthDedupeKey,
  memoryHealthSignature,
} from "./memory-health-notification-producer.js";
import type { ProcessLiveness } from "./ports.js";
import {
  resolveProgressIntervalMs,
  resolveSupervisionConfig,
  type PiChildProgress,
  type PiChildRunner,
  type PiChildSupervisionConfig,
  type PiChildSupervisionEvent,
  type PiChildSupervisionInput,
} from "./pi-child.js";
import { buildRoleRunRequest } from "./role-spec.js";

export interface DreamResult {
  ran: boolean;
  processed: number;
  cursor: number;
  output?: string;
}

export interface DreamServiceOptions {
  timeoutMs?: number;
  now?: () => Date;
  progressIntervalMs?: number;
  supervision?: PiChildSupervisionInput;
  notifications?: NotificationPublisher;
  liveness?: ProcessLiveness;
  /** Caller-owned lock manager; DreamService never closes an injected/shared manager. */
  lockManager?: DreamLockManager;
}


interface DreamRunMeta {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  startedAt: string;
  finishedAt: string | null;
  processed: number;
  proposals: number;
  cursorBefore: number;
  cursorAfter: number | null;
  exitCode: number | null;
  error: string | null;
  slice: string | null;
  sliceRemoved: boolean;
  report: string | null;
  failureReason?: string | null;
  supervision?: PiChildSupervisionEvent[];
}

function writeRunFile(runDirectory: string, name: string, content: string): void {
  const target = join(runDirectory, name);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
  chmodSync(target, 0o600);
}

export class DreamService {
  readonly #role: RoleDefinition;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #progressIntervalMs: number | undefined;
  readonly #supervision: PiChildSupervisionConfig;
  readonly #notifications: NotificationPublisher | undefined;
  readonly #liveness: ProcessLiveness;
  readonly #providedLockManager: DreamLockManager | undefined;
  #lockManager: DreamLockManager | undefined;
  readonly #activeRunIds = new Set<string>();
  #closed = false;
  readonly #failureProducer = new DreamFailureProducer();
  readonly #completionProducer = new DreamCompletionProducer();
  readonly #memoryHealthProducer = new MemoryHealthNotificationProducer();

  public constructor(
    private readonly memory: MemoryService,
    private readonly store: MemoryStore,
    private readonly paths: RuntimePaths,
    private readonly childRunner: PiChildRunner,
    private readonly packageRoot: string,
    options: DreamServiceOptions = {},
  ) {
    this.#role = requireRoleDefinition(loadRoleRegistry(packageRoot), "dream");
    this.#timeoutMs = options.timeoutMs ?? this.#role.timeoutMs;
    this.#now = options.now ?? (() => new Date());
    this.#progressIntervalMs = options.progressIntervalMs === undefined
      ? undefined
      : resolveProgressIntervalMs(options.progressIntervalMs);
    this.#supervision = resolveSupervisionConfig(options.supervision);
    this.#notifications = options.notifications;
    this.#liveness = options.liveness ?? new SystemProcessLiveness();
    this.#providedLockManager = options.lockManager;
  }

  #dreamLockManager(): DreamLockManager {
    if (this.#providedLockManager !== undefined) return this.#providedLockManager;
    if (this.#closed) {
      throw new AppError("dream_service_closed", "Dream service is closed", 500);
    }
    if (this.#lockManager === undefined) {
      const store = new DreamLockRepository(this.paths.databaseFile);
      this.#lockManager = new DreamLockManager(store, this.#liveness, {
        now: this.#now,
        timeoutMs: this.#timeoutMs,
      });
    }
    return this.#lockManager;
  }

  /**
   * Closes the lazily created lock manager (and its owned repository connection) idempotently.
   * An injected/shared lock manager is caller-owned and is left open.
   */
  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#providedLockManager !== undefined) return;
    const manager = this.#lockManager;
    this.#lockManager = undefined;
    manager?.close();
  }

  public dispose(): void {
    this.close();
  }

  public acquireLease(runId?: string): DreamLease {
    try {
      return this.#dreamLockManager().acquire(runId);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw dreamLockUnavailableError(error);
    }
  }

  public recoverLock(): DreamLockRecoveryResult {
    try {
      return this.#dreamLockManager().recover();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw dreamLockUnavailableError(error);
    }
  }

  #publishOutcome(
    guard: { published: boolean },
    publish: (publisher: NonNullable<DreamServiceOptions["notifications"]>) => void,
  ): void {
    if (guard.published || this.#notifications === undefined) return;
    guard.published = true;
    try {
      publish(this.#notifications);
    } catch (notifyError) {
      console.error(JSON.stringify({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(notifyError),
        stack: errorStack(notifyError),
      }));
    }
  }

  #publishFailureOutcome(
    guard: { published: boolean },
    event: { runId: string; code: DreamFailureCode; message: string; startedAt: string },
  ): void {
    this.#publishOutcome(guard, (publisher) => {
      this.#failureProducer.publish(event, publisher);
    });
  }

  #publishCompletionOutcome(
    guard: { published: boolean },
    event: { runId: string; ran: boolean; processed: number; cursor: number },
  ): void {
    this.#publishOutcome(guard, (publisher) => {
      this.#completionProducer.publish(event, publisher);
    });
  }

  public isRunActive(runId: string): boolean {
    return this.#activeRunIds.has(runId);
  }

  #healthSummary(): MemoryHealthSummary | null {
    const readHealth = (this.memory as Partial<MemoryService>).healthSummary;
    if (typeof readHealth !== "function") return null;
    try {
      return readHealth.call(this.memory);
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        code: "memory_health_check_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      }));
      return null;
    }
  }

  #memoryNeedsMaintenance(summary: MemoryHealthSummary | null): boolean {
    if (summary === null) return false;
    return !summary.healthy || summary.indexes.some((index) => !index.withinCap);
  }

  #overflowLines(summary: MemoryHealthSummary | null): string[] {
    if (summary === null) return [];
    return [
      ...summary.unhealthySections.map((section) => (
        `Section ${section.key} (${section.path}): ${section.omitted ? "omitted" : "truncated"} `
        + `${section.includedChars}/${section.rawChars} chars (budget ${section.budget})`
      )),
      ...summary.indexes
        .filter((index) => !index.withinCap)
        .map((index) => `Index ${index.path}: ${index.rawChars}/${index.maxChars} chars over cap`),
    ];
  }

  #publishEscalation(
    runId: string,
    summary: MemoryHealthSummary,
    compaction: MemoryCompactionResult | null,
  ): void {
    if (this.#notifications === undefined) return;
    const overCapIndexes = summary.overCapIndexes;
    const advisoryIndexes = summary.indexes.filter(
      (index) => index.key === "wiki" && !index.withinCap,
    );
    const signature = memoryHealthSignature({
      unhealthySections: summary.unhealthySections,
      overCapIndexes,
    });
    const baseKey = memoryHealthDedupeKey(signature.length > 0 ? signature : "dream-escalation");
    const details: string[] = advisoryIndexes.map((index) => (
      `Index ${index.path}: ${index.rawChars}/${index.maxChars} chars over cap (hygiene advisory).`
    ));
    if (compaction !== null) {
      for (const file of compaction.files) {
        if (file.status === "structure_mismatch") {
          details.push(`Compaction skipped for ${file.path}: unrecognized memory index structure.`);
        } else if (file.status === "escalated") {
          details.push(
            `Compaction escalated for ${file.path}: ${file.afterChars}/${file.maxChars} chars remain after archiving.`,
          );
        }
      }
    }
    try {
      this.#memoryHealthProducer.publishEscalation({
        contextChars: summary.context.chars,
        contextBudget: summary.context.budget,
        sections: summary.unhealthySections,
        overCapIndexes,
        dedupeKey: `${baseKey}:dream-${runId}`,
        details,
        operatorOverBudget: compaction?.operatorOverBudget ?? [],
        runId,
      }, this.#notifications);
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      }));
    }
  }

  public pendingCount(): number {
    const records = this.store.historyRecords(this.paths);
    const cursor = this.store.readDreamCursor(this.paths);
    if (cursor > records.length) {
      throw new AppError("invalid_dream_cursor", "Dream cursor is ahead of history", 500);
    }
    const maintenance = this.#memoryNeedsMaintenance(this.#healthSummary()) ? 1 : 0;
    return records.length - cursor + this.store.listStagingProposals(this.paths).length + maintenance;
  }

  public async run(
    onProgress?: (progress: PiChildProgress) => void,
    options: { signal?: AbortSignal } = {},
  ): Promise<DreamResult> {
    const lease = this.acquireLease();
    try {
      return await this.runWithLease(lease, onProgress, options);
    } finally {
      lease.release();
    }
  }

  public async runWithLease(
    lease: DreamLease,
    onProgress?: (progress: PiChildProgress) => void,
    options: { signal?: AbortSignal } = {},
  ): Promise<DreamResult> {
    const runId = lease.runId;
    this.#activeRunIds.add(runId);
    const outcomeGuard = { published: false };
    const startedAt = this.#now().toISOString();
    try {
      const records = this.store.historyRecords(this.paths);
      const cursor = this.store.readDreamCursor(this.paths);
      if (cursor > records.length) {
        throw new AppError("invalid_dream_cursor", "Dream cursor is ahead of history", 500);
      }
      const pending = records.slice(cursor);
      const proposals = this.store.listStagingProposals(this.paths);
      const healthSummary = this.#healthSummary();
      const maintenancePending = this.#memoryNeedsMaintenance(healthSummary);
      const overflowLines = this.#overflowLines(healthSummary);
      const memoryCap = healthSummary?.context.sections.find((section) => section.key === "memory")?.budget
        ?? MEMORY_FILE_MAX_CHARS;
      const wikiCap = healthSummary?.context.sections.find((section) => section.key === "wiki")?.budget
        ?? WIKI_INDEX_MAX_CHARS;
      if (pending.length === 0 && proposals.length === 0 && !maintenancePending) {
        const result: DreamResult = { ran: false, processed: 0, cursor };
        this.#publishCompletionOutcome(outcomeGuard, {
          runId,
          ran: false,
          processed: result.processed,
          cursor: result.cursor,
        });
        return result;
      }

      this.memory.seed();
      this.memory.refreshContext();

      const runDirectory = join(this.paths.agentRunsDirectory, runId);
      mkdirSync(this.paths.agentRunsDirectory, { recursive: true, mode: 0o700 });
      mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
      chmodSync(runDirectory, 0o700);
      const runRelative = `agent-runs/${runId}`;
      const sliceRelative = pending.length > 0 ? `${runRelative}/slice.jsonl` : null;
      const reportRelative = `${runRelative}/report.md`;
      if (pending.length > 0) {
        writeRunFile(
          runDirectory,
          "slice.jsonl",
          `${pending.map((record) => JSON.stringify(record)).join("\n")}\n`,
        );
      }

      const instructions: string[] = [];
      if (pending.length > 0 && sliceRelative !== null) {
        instructions.push(`Consolidate ${pending.length} pending memory history entries from ${sliceRelative}.`);
      }
      if (proposals.length > 0) {
        instructions.push(`Review these staged memory proposals and consolidate or discard them: ${proposals.join(", ")}.`);
      }
      if (pending.length === 0 && proposals.length === 0 && maintenancePending) {
        instructions.push("Run a memory maintenance pass because memory files are unhealthy or over cap.");
      }
      if (overflowLines.length > 0) {
        instructions.push(`Current memory overflow: ${overflowLines.join("; ")}.`);
        instructions.push(
          "Must compact memory/MEMORY.md and memory/wiki/index.md so every index fits its effective configured cap "
          + `(memory/MEMORY.md ${memoryCap} characters, memory/wiki/index.md ${wikiCap} characters); `
          + "finish with every index within cap; engine blocks writes above cap.",
          "Memory format contract: MEMORY.md starts with a '# Long-term memory' header, then '## Preferences', then "
          + "'## Topics' with one dated '- [slug-YYYY-MM-DD](wiki/...)' line per topic (oldest last); wiki/index.md starts "
          + "with '# Wiki index' and one dated '- [slug-YYYY-MM-DD](page.md)' line per page; keep at most one archive history pointer line.",
        );
      }
      instructions.push(
        "Update memory/MEMORY.md and memory/wiki/ only; return a concise plain-text report of what you added, updated, and discarded (the engine stores your final output as report.md).",
        "Never modify SOUL.md, USER.md, AGENTS.md, .env, config.json, sessions, memory/staging, or agent-runs.",
      );
      const prompt = instructions.join(" ");
      const meta: DreamRunMeta = {
        id: runId,
        status: "running",
        startedAt,
        finishedAt: null,
        processed: pending.length,
        proposals: proposals.length,
        cursorBefore: cursor,
        cursorAfter: null,
        exitCode: null,
        error: null,
        slice: sliceRelative,
        sliceRemoved: false,
        report: reportRelative,
      };

      const newCursor = pending.length > 0 ? records.length : cursor;
      const request = buildRoleRunRequest(this.#role, {
        runId,
        prompt,
        artifactDirectory: runDirectory,
        cwd: this.paths.home,
        meta: meta as unknown as Record<string, unknown>,
        packageRoot: this.packageRoot,
        runtimeHome: this.paths.home,
        baseEnv: process.env,
        supervision: this.#supervision,
        timeoutMs: this.#timeoutMs,
        ...(this.#progressIntervalMs === undefined ? {} : { progressIntervalMs: this.#progressIntervalMs }),
        ...(onProgress === undefined ? {} : { onProgress }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onSpawn: (pid: number) => {
          try {
            lease.recordChild(pid);
          } catch (error) {
            console.error(JSON.stringify({
              level: "error",
              code: "dream_lock_child_record_failed",
              message: errorMessage(error),
              stack: errorStack(error),
            }));
          }
        },
        now: this.#now,
        postRun: async () => {
          const compactMemory = (this.memory as Partial<MemoryService>).compactMemory;
          let compaction: MemoryCompactionResult | null = null;
          if (typeof compactMemory === "function") {
            try {
              compaction = compactMemory.call(this.memory, { respectLease: false });
            } catch (error) {
              console.error(JSON.stringify({
                level: "error",
                code: "memory_compaction_failed",
                message: errorMessage(error),
                stack: errorStack(error),
                runId,
              }));
            }
          }
          this.memory.refreshContext();
          const summary = this.#healthSummary();
          if (
            summary !== null
            && (!summary.healthy || summary.indexes.some((index) => !index.withinCap))
          ) {
            this.#publishEscalation(runId, summary, compaction);
          }
          if (pending.length > 0) {
            this.store.writeDreamCursor(this.paths, newCursor);
            meta.cursorAfter = newCursor;
          }
          if (proposals.length > 0) {
            const stamp = this.#now().toISOString().replace(/[:.]/g, "-");
            this.store.archiveStaging(this.paths, proposals, stamp);
          }
          if (sliceRelative !== null) {
            rmSync(join(runDirectory, "slice.jsonl"), { force: true });
            meta.sliceRemoved = true;
          }
        },
      });

      let outcome;
      try {
        outcome = await this.childRunner.run(request);
      } catch (error) {
        meta.status = "failed";
        meta.finishedAt = this.#now().toISOString();
        meta.error = errorMessage(error);
        try {
          writeRunFile(runDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
        } catch {
          // Preserve the original failure when the failed-state meta cannot be written.
        }
        throw error;
      }

      if (outcome.status === "cancelled" || outcome.failureReason === "cancelled") {
        const message = outcome.error ?? (outcome.stderr.trim() || "Dream process cancelled");
        this.#publishFailureOutcome(outcomeGuard, {
          runId,
          code: "dream_cancelled",
          message,
          startedAt,
        });
        throw new AppError("dream_failed", message, 500);
      }
      if (outcome.status !== "completed") {
        const message = outcome.error ?? (outcome.stderr.trim() || "Dream process failed");
        const failure = outcome.status === "timed_out"
          ? new AppError("dream_timeout", message, 500)
          : outcome.failureReason === "stalled"
            ? new AppError("dream_stalled", message, 500)
            : new AppError("dream_failed", message, 500);
        throw failure;
      }
      const result: DreamResult = {
        ran: true,
        processed: pending.length,
        cursor: newCursor,
        output: outcome.output,
      };
      this.#publishCompletionOutcome(outcomeGuard, {
        runId,
        ran: result.ran,
        processed: result.processed,
        cursor: result.cursor,
      });
      return result;
    } catch (error) {
      if (!outcomeGuard.published) {
        const code: DreamFailureCode = error instanceof AppError
          && (error.code === "dream_failed"
            || error.code === "dream_timeout"
            || error.code === "dream_stalled"
            || error.code === "dream_cancelled")
          ? error.code
          : "dream_failed";
        const message = errorMessage(error).trim() || "Dream run failed";
        this.#publishFailureOutcome(outcomeGuard, { runId, code, message, startedAt });
      }
      throw error;
    } finally {
      this.#activeRunIds.delete(runId);
    }
  }
}
