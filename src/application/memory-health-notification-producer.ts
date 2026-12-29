import { readFileSync } from "node:fs";
import { AppError, errorMessage } from "../domain/errors.js";
import { writeFileAtomic } from "../infrastructure/atomic-file.js";
import { defaultLogger, logError } from "./logger.js";
import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  type NotificationProducer,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import type {
  MemoryContextSectionStatus,
  MemoryIndexStatus,
} from "../domain/memory.js";
import { boundDiagnostic } from "../domain/update.js";
import type {
  MemoryCompactionResult,
  MemoryHealthSummary,
  MemoryService,
} from "./memory-service.js";

export const MEMORY_HEALTH_NOTIFICATION_SOURCE = "memory";
export const MEMORY_HEALTH_NOTIFICATION_REF = "/operations";
export const MEMORY_HEALTH_REFRESH_INTERVAL_MS = 5_000;

export type MemoryHealthState = "healthy" | "unhealthy";

export interface MemoryHealthEvent {
  contextChars: number;
  contextBudget: number;
  sections: MemoryContextSectionStatus[];
  overCapIndexes: MemoryIndexStatus[];
  dedupeKey?: string;
  details?: string[];
  operatorOverBudget?: string[];
}

export interface MemoryHealthResolutionEvent {
  dedupeKey?: string;
}

export interface MemoryHealthEscalationEvent extends MemoryHealthEvent {
  runId?: string;
}

const MEMORY_HEALTH_STATE_VERSION = 2;

interface PersistedMemoryHealthState {
  version: 2;
  state: MemoryHealthState;
}

interface LoadedMemoryHealthState {
  state: MemoryHealthState;
  needsRewrite: boolean;
}

function normalizeMemoryHealthState(value: unknown): MemoryHealthState | null {
  if (value === "healthy" || value === "unhealthy") return value;
  if (typeof value === "string" && value.startsWith("unhealthy:") && value.length > "unhealthy:".length) {
    return "unhealthy";
  }
  return null;
}

function readMemoryHealthState(path: string): LoadedMemoryHealthState | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("memory health state is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("memory health state must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 && record.version !== MEMORY_HEALTH_STATE_VERSION) {
    throw new Error("memory health state version is unsupported");
  }
  const state = normalizeMemoryHealthState(record.state);
  if (state === null) {
    throw new Error("memory health state value is invalid");
  }
  const canonical = record.version === MEMORY_HEALTH_STATE_VERSION
    && Object.keys(record).every((key) => key === "version" || key === "state");
  return { state, needsRewrite: !canonical };
}

function writeMemoryHealthState(path: string, state: MemoryHealthState): void {
  const persisted: PersistedMemoryHealthState = {
    version: MEMORY_HEALTH_STATE_VERSION,
    state,
  };
  writeFileAtomic(path, `${JSON.stringify(persisted, null, 2)}\n`, {
    mode: 0o600,
    directoryMode: 0o700,
  });
}

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1)}…`;
}

function boundedTitle(title: string): string {
  return truncate(boundDiagnostic(title, MAX_NOTIFICATION_TITLE_CHARS), MAX_NOTIFICATION_TITLE_CHARS);
}

export class MemoryHealthNotificationProducer implements NotificationProducer<MemoryHealthEvent> {
  public readonly source = MEMORY_HEALTH_NOTIFICATION_SOURCE;

  #title(event: MemoryHealthEvent): string {
    if (event.sections.length > 0 || event.overCapIndexes.length > 0) return "Memory context unhealthy";
    if (event.details?.some((line) => /skipped/i.test(line)) === true) return "Memory compaction skipped";
    if (event.details?.some((line) => /escalated/i.test(line)) === true) return "Memory compaction escalated";
    return "Memory compaction warning";
  }

  #bodyLines(event: MemoryHealthEvent, lead: string): string[] {
    return [
      lead,
      ...(event.details ?? []),
      `Context: ${event.contextChars}/${event.contextBudget} chars`,
      ...event.sections.map((section) => (
        `Section ${section.key}: ${section.omitted ? "omitted" : "truncated"} `
        + `${section.includedChars}/${section.rawChars} chars (budget ${section.budget})`
      )),
      ...event.overCapIndexes.map((index) => (
        `Index ${index.path}: ${index.rawChars}/${index.maxChars} chars over cap`
      )),
      ...((event.operatorOverBudget ?? []).length > 0
        ? [`Operator-owned files over budget were not modified: ${event.operatorOverBudget?.join(", ")}`]
        : []),
    ].map((line) => boundDiagnostic(line, MAX_NOTIFICATION_BODY_CHARS));
  }

  public publish(event: MemoryHealthEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const hasContextIssues = event.sections.length > 0 || event.overCapIndexes.length > 0;
    const lead = hasContextIssues
      ? "Memory context is unhealthy; prune memory sources or review /operations."
      : "Memory maintenance requires review; inspect /operations or run Dream.";
    const body = truncate(this.#bodyLines(event, lead).join("\n"), MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: "warning",
      source: this.source,
      title: boundedTitle(this.#title(event)),
      body,
      ref: MEMORY_HEALTH_NOTIFICATION_REF,
      ...(event.dedupeKey === undefined ? {} : { dedupeKey: event.dedupeKey }),
    });
  }

  public publishResolution(
    event: MemoryHealthResolutionEvent,
    publisher: NotificationPublisher,
  ): NotificationRecord | null {
    return publisher.publish({
      level: "info",
      source: this.source,
      title: boundedTitle("Memory context healthy"),
      body: "Resolution: memory context is healthy again; the previous memory warning is resolved.",
      ref: MEMORY_HEALTH_NOTIFICATION_REF,
      ...(event.dedupeKey === undefined ? {} : { dedupeKey: event.dedupeKey }),
    });
  }

  public publishEscalation(
    event: MemoryHealthEscalationEvent,
    publisher: NotificationPublisher,
  ): NotificationRecord | null {
    const lead = "Escalation: memory remains over budget after a Dream maintenance run; "
      + "deterministic compaction did not bring it within cap and no content was truncated.";
    const body = truncate(this.#bodyLines(event, lead).join("\n"), MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: "warning",
      source: this.source,
      title: boundedTitle(this.#title(event)),
      body,
      ref: MEMORY_HEALTH_NOTIFICATION_REF,
      ...(event.dedupeKey === undefined ? {} : { dedupeKey: event.dedupeKey }),
    });
  }
}

export interface MemoryHealthMonitorOptions {
  stateFile: string;
  refreshIntervalMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

export class MemoryHealthMonitor {
  readonly #producer = new MemoryHealthNotificationProducer();
  readonly #memory: MemoryService;
  readonly #publisher: NotificationPublisher;
  readonly #stateFile: string;
  readonly #refreshIntervalMs: number;
  readonly #now: () => number;
  readonly #log: (entry: Record<string, unknown>) => void;
  #state: MemoryHealthState | null = null;
  #needsRewrite = false;
  #lastCheckAt = Number.NEGATIVE_INFINITY;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;

  public constructor(
    memory: MemoryService,
    publisher: NotificationPublisher,
    options: MemoryHealthMonitorOptions,
  ) {
    const interval = options.refreshIntervalMs ?? MEMORY_HEALTH_REFRESH_INTERVAL_MS;
    if (!Number.isFinite(interval) || interval < 0) {
      throw new AppError(
        "invalid_memory_health_interval",
        "memory health refresh interval must be a non-negative finite number",
        500,
      );
    }
    this.#memory = memory;
    this.#publisher = publisher;
    this.#stateFile = options.stateFile;
    this.#refreshIntervalMs = interval;
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? defaultLogger;
    try {
      const persisted = readMemoryHealthState(this.#stateFile);
      if (persisted !== null) {
        this.#state = persisted.state;
        this.#needsRewrite = persisted.needsRewrite;
      }
    } catch (error) {
      logError(this.#log, error, { event: "memory_health_state_read_failed" });
    }
  }

  #compactionIssues(compaction: MemoryCompactionResult | null): {
    causes: string[];
    details: string[];
  } {
    const causes: string[] = [];
    const details: string[] = [];
    if (compaction === null) return { causes, details };
    for (const file of compaction.files) {
      if (file.status === "structure_mismatch") {
        causes.push(`structure:${file.path}`);
        details.push(
          `Compaction skipped for ${file.path}: unrecognized memory index structure; Dream maintenance will handle it.`,
        );
      } else if (file.status === "escalated") {
        causes.push(`escalated:${file.path}`);
        details.push(
          `Compaction escalated for ${file.path}: ${file.afterChars}/${file.maxChars} chars remain after archiving; no truncation was performed.`,
        );
      }
    }
    return { causes, details };
  }

  public check(): NotificationRecord | null {
    this.#lastCheckAt = this.#now();
    this.#clearRefreshTimer();
    let compaction: MemoryCompactionResult | null = null;
    let compactionFailure: string | null = null;
    try {
      const compact = (this.#memory as Partial<MemoryService>).compactMemory;
      if (typeof compact === "function") {
        compaction = compact.call(this.#memory, { respectLease: true });
      }
    } catch (error) {
      compactionFailure = errorMessage(error);
      logError(this.#log, error, { event: "memory_compaction_failed" });
    }
    if (compaction?.status === "locked") return null;
    if (compaction !== null && compaction.changed) {
      const refresh = (this.#memory as Partial<MemoryService>).refreshContext;
      if (typeof refresh === "function") {
        try {
          refresh.call(this.#memory);
        } catch (error) {
          logError(this.#log, error, { event: "memory_context_refresh_failed" });
        }
      }
    }
    let summary: MemoryHealthSummary;
    try {
      summary = this.#memory.healthSummary();
    } catch (error) {
      logError(this.#log, error, { event: "memory_health_check_failed" });
      return null;
    }
    const { causes: compactionCauses, details } = this.#compactionIssues(compaction);
    if (compactionFailure !== null) {
      compactionCauses.push("compaction-failed");
      details.push(`Compaction failed: ${compactionFailure}; memory files were evaluated without compaction.`);
    }
    const operatorOverBudget = compaction?.operatorOverBudget ?? [];
    const unhealthy = summary.unhealthySections.length > 0
      || summary.overCapIndexes.length > 0
      || compactionCauses.length > 0;
    if (!unhealthy) {
      if (this.#state === "unhealthy") {
        let record: NotificationRecord | null;
        try {
          record = this.#producer.publishResolution({}, this.#publisher);
        } catch (error) {
          logError(this.#log, error, { code: "notification_publish_failed" });
          return null;
        }
        this.#commitState("healthy");
        return record;
      }
      if (this.#state !== "healthy") {
        this.#commitState("healthy");
      } else {
        this.#persistIfNeeded("healthy");
      }
      return null;
    }
    if (this.#state === "unhealthy") {
      this.#persistIfNeeded("unhealthy");
      return null;
    }
    let record: NotificationRecord | null;
    try {
      record = this.#producer.publish({
        contextChars: summary.context.chars,
        contextBudget: summary.context.budget,
        sections: summary.unhealthySections,
        overCapIndexes: summary.overCapIndexes,
        details,
        operatorOverBudget,
      }, this.#publisher);
    } catch (error) {
      logError(this.#log, error, { code: "notification_publish_failed" });
      return null;
    }
    this.#commitState("unhealthy");
    return record;
  }

  #commitState(state: MemoryHealthState): void {
    this.#state = state;
    this.#writeState(state);
  }

  #persistIfNeeded(state: MemoryHealthState): void {
    if (!this.#needsRewrite) return;
    this.#writeState(state);
  }

  #writeState(state: MemoryHealthState): void {
    try {
      writeMemoryHealthState(this.#stateFile, state);
      this.#needsRewrite = false;
    } catch (error) {
      logError(this.#log, error, { code: "memory_health_state_write_failed" });
    }
  }

  public checkAfterRefresh(): void {
    const elapsed = this.#now() - this.#lastCheckAt;
    if (elapsed >= this.#refreshIntervalMs) {
      this.check();
      return;
    }
    if (this.#refreshTimer !== null) return;
    const delay = Math.max(0, this.#refreshIntervalMs - elapsed);
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      this.check();
    }, delay);
    this.#refreshTimer.unref?.();
  }

  public dispose(): void {
    this.#clearRefreshTimer();
  }

  #clearRefreshTimer(): void {
    if (this.#refreshTimer === null) return;
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
  }
}
