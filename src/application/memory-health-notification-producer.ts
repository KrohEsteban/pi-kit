import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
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
export const MEMORY_HEALTH_COOLDOWN_MS = 60_000;

export interface MemoryHealthEvent {
  contextChars: number;
  contextBudget: number;
  sections: MemoryContextSectionStatus[];
  overCapIndexes: MemoryIndexStatus[];
  dedupeKey: string;
  details?: string[];
  operatorOverBudget?: string[];
}

export interface MemoryHealthResolutionEvent {
  dedupeKey: string;
}

export interface MemoryHealthEscalationEvent extends MemoryHealthEvent {
  runId?: string;
}

const MEMORY_HEALTH_STATE_VERSION = 2;
const STATE_EPOCH_PATTERN = /^[a-f0-9]{8,32}$/;

interface PersistedMemoryHealthStateV1 {
  version: 1;
  state: string;
  epoch: string;
  transition: number;
}

interface PersistedMemoryHealthStateV2 {
  version: 2;
  state: string;
  epoch: string;
  transition: number;
  lastNotifiedState: string | null;
  lastNotifiedAt: number | null;
}

type PersistedMemoryHealthState = PersistedMemoryHealthStateV1 | PersistedMemoryHealthStateV2;

function isValidMemoryHealthState(value: unknown): value is string {
  return typeof value === "string"
    && (value === "healthy" || (value.startsWith("unhealthy:") && value.length > "unhealthy:".length));
}

function readMemoryHealthState(path: string): PersistedMemoryHealthState | null {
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
  if (!isValidMemoryHealthState(record.state)) {
    throw new Error("memory health state value is invalid");
  }
  if (typeof record.epoch !== "string" || !STATE_EPOCH_PATTERN.test(record.epoch)) {
    throw new Error("memory health state epoch is invalid");
  }
  if (
    typeof record.transition !== "number"
    || !Number.isSafeInteger(record.transition)
    || record.transition < 0
  ) {
    throw new Error("memory health state transition is invalid");
  }
  if (record.version === 1) {
    return {
      version: 1,
      state: record.state,
      epoch: record.epoch,
      transition: record.transition,
    };
  }
  const lastNotifiedState = record.lastNotifiedState;
  if (
    lastNotifiedState !== null
    && lastNotifiedState !== undefined
    && !isValidMemoryHealthState(lastNotifiedState)
  ) {
    throw new Error("memory health state notified value is invalid");
  }
  const lastNotifiedAt = record.lastNotifiedAt;
  if (
    lastNotifiedAt !== null
    && lastNotifiedAt !== undefined
    && (typeof lastNotifiedAt !== "number" || !Number.isFinite(lastNotifiedAt) || lastNotifiedAt < 0)
  ) {
    throw new Error("memory health state lastNotifiedAt is invalid");
  }
  return {
    version: 2,
    state: record.state,
    epoch: record.epoch,
    transition: record.transition,
    lastNotifiedState: lastNotifiedState ?? record.state,
    lastNotifiedAt: lastNotifiedAt ?? null,
  };
}

function writeMemoryHealthState(
  path: string,
  state: string,
  epoch: string,
  transition: number,
  lastNotifiedState: string | null,
  lastNotifiedAt: number | null,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({
        version: MEMORY_HEALTH_STATE_VERSION,
        state,
        epoch,
        transition,
        lastNotifiedState,
        lastNotifiedAt,
      }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup of the temporary sibling.
    }
    throw error;
  }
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

function summarizeCauseSignature(
  summary: Pick<MemoryHealthSummary, "unhealthySections" | "overCapIndexes">,
  extraCauses: readonly string[] = [],
): string {
  return [
    ...summary.unhealthySections.map((section) => (
      `section:${section.path || section.key}:${section.omitted ? "omitted" : "truncated"}`
    )),
    ...summary.overCapIndexes.map((index) => `index:${index.path}:over-cap`),
    ...extraCauses,
  ].join("|");
}

export function memoryHealthSignature(
  summary: Pick<MemoryHealthSummary, "unhealthySections" | "overCapIndexes">,
): string {
  return summarizeCauseSignature(summary);
}

export function memoryHealthDedupeKey(signature: string): string {
  const digest = createHash("sha256").update(signature).digest("hex").slice(0, 24);
  return `memory:health:${digest}`;
}

export function memoryHealthTransitionDedupeKey(
  signature: string,
  epoch: string,
  transition: number,
): string {
  return `${memoryHealthDedupeKey(signature)}:r${epoch}-${transition}`;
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
      dedupeKey: event.dedupeKey,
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
      dedupeKey: event.dedupeKey,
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
      dedupeKey: event.dedupeKey,
    });
  }
}

export interface MemoryHealthMonitorOptions {
  stateFile: string;
  refreshIntervalMs?: number;
  cooldownMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

export class MemoryHealthMonitor {
  readonly #producer = new MemoryHealthNotificationProducer();
  readonly #memory: MemoryService;
  readonly #publisher: NotificationPublisher;
  readonly #stateFile: string;
  readonly #refreshIntervalMs: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  readonly #log: (entry: Record<string, unknown>) => void;
  #lastState: string | null = null;
  #lastNotifiedState: string | null = null;
  #lastNotifiedAt: number | null = null;
  #stateEpoch: string | null = null;
  #stateTransition = 0;
  #legacyUnhealthy = false;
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
    const cooldown = options.cooldownMs ?? MEMORY_HEALTH_COOLDOWN_MS;
    if (!Number.isFinite(cooldown) || cooldown < 0) {
      throw new AppError(
        "invalid_memory_health_cooldown",
        "memory health cooldown must be a non-negative finite number",
        500,
      );
    }
    this.#memory = memory;
    this.#publisher = publisher;
    this.#stateFile = options.stateFile;
    this.#refreshIntervalMs = interval;
    this.#cooldownMs = cooldown;
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? ((entry) => { console.error(JSON.stringify(entry)); });
    try {
      const persisted = readMemoryHealthState(this.#stateFile);
      if (persisted !== null) {
        this.#lastState = persisted.state;
        this.#stateEpoch = persisted.epoch;
        this.#stateTransition = persisted.transition;
        if (persisted.version === 1) {
          this.#lastNotifiedState = persisted.state;
          this.#lastNotifiedAt = null;
          this.#legacyUnhealthy = persisted.state !== "healthy";
        } else {
          this.#lastNotifiedState = persisted.lastNotifiedState;
          this.#lastNotifiedAt = persisted.lastNotifiedAt;
        }
      }
    } catch (error) {
      this.#log({
        level: "error",
        event: "memory_health_state_read_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      });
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
      this.#log({
        level: "error",
        event: "memory_compaction_failed",
        message: compactionFailure,
        stack: errorStack(error),
      });
    }
    if (compaction?.status === "locked") return null;
    if (compaction !== null && compaction.changed) {
      const refresh = (this.#memory as Partial<MemoryService>).refreshContext;
      if (typeof refresh === "function") {
        try {
          refresh.call(this.#memory);
        } catch (error) {
          this.#log({
            level: "error",
            event: "memory_context_refresh_failed",
            message: errorMessage(error),
            stack: errorStack(error),
          });
        }
      }
    }
    let summary: MemoryHealthSummary;
    try {
      summary = this.#memory.healthSummary();
    } catch (error) {
      this.#log({
        level: "error",
        event: "memory_health_check_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      });
      return null;
    }
    const { causes: compactionCauses, details } = this.#compactionIssues(compaction);
    if (compactionFailure !== null) {
      compactionCauses.push("compaction-failed");
      details.push(`Compaction failed: ${compactionFailure}; memory files were evaluated without compaction.`);
    }
    const operatorOverBudget = compaction?.operatorOverBudget ?? [];
    const signature = summarizeCauseSignature(summary, compactionCauses);
    if (signature.length === 0) {
      if (this.#legacyUnhealthy) {
        this.#legacyUnhealthy = false;
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        const transition = this.#stateEpoch === null ? 0 : this.#stateTransition;
        this.#commitState("healthy", epoch, transition, "healthy", this.#lastNotifiedAt);
        return null;
      }
      const openWarning = this.#lastNotifiedState !== null && this.#lastNotifiedState !== "healthy";
      if (openWarning) {
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        const transition = this.#stateEpoch === null ? 1 : this.#stateTransition + 1;
        const dedupeKey = memoryHealthTransitionDedupeKey("healthy", epoch, transition);
        let record: NotificationRecord | null;
        try {
          record = this.#producer.publishResolution({ dedupeKey }, this.#publisher);
        } catch (error) {
          this.#log({
            level: "error",
            code: "notification_publish_failed",
            message: errorMessage(error),
            stack: errorStack(error),
          });
          return null;
        }
        this.#commitState("healthy", epoch, transition, "healthy", this.#lastNotifiedAt);
        return record;
      }
      if (this.#lastState !== "healthy" || this.#lastNotifiedState !== "healthy") {
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        const transition = this.#stateEpoch === null ? 0 : this.#stateTransition;
        this.#commitState("healthy", epoch, transition, "healthy", this.#lastNotifiedAt);
      }
      return null;
    }
    const state = `unhealthy:${signature}`;
    if (this.#legacyUnhealthy) {
      this.#legacyUnhealthy = false;
      const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
      const transition = this.#stateEpoch === null ? 1 : this.#stateTransition;
      this.#commitState(state, epoch, transition, state, null);
      return null;
    }
    if (this.#lastNotifiedState === state) {
      if (this.#lastState !== state) {
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        this.#commitState(state, epoch, this.#stateTransition, state, this.#lastNotifiedAt);
      }
      return null;
    }
    const now = this.#now();
    if (this.#lastNotifiedAt !== null && now - this.#lastNotifiedAt < this.#cooldownMs) {
      if (this.#lastState !== state) {
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        const transition = this.#stateEpoch === null ? 0 : this.#stateTransition;
        this.#commitState(state, epoch, transition, this.#lastNotifiedState, this.#lastNotifiedAt);
      }
      return null;
    }
    const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
    const transition = this.#stateEpoch === null ? 1 : this.#stateTransition + 1;
    const dedupeKey = memoryHealthTransitionDedupeKey(signature, epoch, transition);
    let record: NotificationRecord | null;
    try {
      record = this.#producer.publish({
        contextChars: summary.context.chars,
        contextBudget: summary.context.budget,
        sections: summary.unhealthySections,
        overCapIndexes: summary.overCapIndexes,
        dedupeKey,
        details,
        operatorOverBudget,
      }, this.#publisher);
    } catch (error) {
      this.#log({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      });
      return null;
    }
    this.#commitState(state, epoch, transition, state, now);
    return record;
  }

  #commitState(
    state: string,
    epoch: string,
    transition: number,
    lastNotifiedState: string | null,
    lastNotifiedAt: number | null,
  ): void {
    this.#lastState = state;
    this.#stateEpoch = epoch;
    this.#stateTransition = transition;
    this.#lastNotifiedState = lastNotifiedState;
    this.#lastNotifiedAt = lastNotifiedAt;
    try {
      writeMemoryHealthState(
        this.#stateFile,
        state,
        epoch,
        transition,
        lastNotifiedState,
        lastNotifiedAt,
      );
    } catch (error) {
      this.#log({
        level: "error",
        code: "memory_health_state_write_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      });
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
