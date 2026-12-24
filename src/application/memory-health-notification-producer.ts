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
import { AppError, errorMessage } from "../domain/errors.js";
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
import type { MemoryHealthSummary, MemoryService } from "./memory-service.js";

export const MEMORY_HEALTH_NOTIFICATION_SOURCE = "memory";
export const MEMORY_HEALTH_NOTIFICATION_REF = "/operations";
export const MEMORY_HEALTH_REFRESH_INTERVAL_MS = 5_000;

export interface MemoryHealthEvent {
  contextChars: number;
  contextBudget: number;
  sections: MemoryContextSectionStatus[];
  overCapIndexes: MemoryIndexStatus[];
  dedupeKey: string;
}

const MEMORY_HEALTH_STATE_VERSION = 1;
const STATE_EPOCH_PATTERN = /^[a-f0-9]{8,32}$/;

interface PersistedMemoryHealthState {
  state: string;
  epoch: string;
  transition: number;
}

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
  if (record.version !== MEMORY_HEALTH_STATE_VERSION) {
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
  return { state: record.state, epoch: record.epoch, transition: record.transition };
}

function writeMemoryHealthState(
  path: string,
  state: string,
  epoch: string,
  transition: number,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({ version: MEMORY_HEALTH_STATE_VERSION, state, epoch, transition }, null, 2)}\n`,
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

export function memoryHealthSignature(
  summary: Pick<MemoryHealthSummary, "unhealthySections" | "overCapIndexes">,
): string {
  return [
    ...summary.unhealthySections.map((section) => (
      `section:${section.key}:${section.omitted ? "omitted" : "truncated"}`
      + `:${section.includedChars}:${section.rawChars}:${section.budget}`
    )),
    ...summary.overCapIndexes.map((index) => (
      `index:${index.path}:${index.rawChars}:${index.maxChars}`
    )),
  ].join("|");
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

  public publish(event: MemoryHealthEvent, publisher: NotificationPublisher): NotificationRecord | null {
    const title = boundedTitle("Memory context unhealthy");
    const lines = [
      "Memory context is unhealthy; prune memory sources or review /operations.",
      `Context: ${event.contextChars}/${event.contextBudget} chars`,
      ...event.sections.map((section) => (
        `Section ${section.key}: ${section.omitted ? "omitted" : "truncated"} `
        + `${section.includedChars}/${section.rawChars} chars (budget ${section.budget})`
      )),
      ...event.overCapIndexes.map((index) => (
        `Index ${index.path}: ${index.rawChars}/${index.maxChars} chars over cap`
      )),
    ].map((line) => boundDiagnostic(line, MAX_NOTIFICATION_BODY_CHARS));
    const body = truncate(lines.join("\n"), MAX_NOTIFICATION_BODY_CHARS);
    return publisher.publish({
      level: "warning",
      source: this.source,
      title,
      body,
      ref: MEMORY_HEALTH_NOTIFICATION_REF,
      dedupeKey: event.dedupeKey,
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
  #lastState: string | null = null;
  #stateEpoch: string | null = null;
  #stateTransition = 0;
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
    this.#log = options.log ?? ((entry) => { console.error(JSON.stringify(entry)); });
    try {
      const persisted = readMemoryHealthState(this.#stateFile);
      if (persisted !== null) {
        this.#lastState = persisted.state;
        this.#stateEpoch = persisted.epoch;
        this.#stateTransition = persisted.transition;
      }
    } catch (error) {
      this.#log({
        level: "error",
        event: "memory_health_state_read_failed",
        message: errorMessage(error),
      });
    }
  }

  public check(): NotificationRecord | null {
    this.#lastCheckAt = this.#now();
    this.#clearRefreshTimer();
    let summary: MemoryHealthSummary;
    try {
      summary = this.#memory.healthSummary();
    } catch (error) {
      this.#log({
        level: "error",
        event: "memory_health_check_failed",
        message: errorMessage(error),
      });
      return null;
    }
    if (summary.healthy) {
      if (this.#lastState !== "healthy") {
        const epoch = this.#stateEpoch ?? randomBytes(6).toString("hex");
        const transition = this.#stateEpoch === null ? 0 : this.#stateTransition + 1;
        this.#commitState("healthy", epoch, transition);
      }
      return null;
    }
    const signature = memoryHealthSignature(summary);
    const state = `unhealthy:${signature}`;
    if (this.#lastState === state) return null;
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
      }, this.#publisher);
    } catch (error) {
      this.#log({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(error),
      });
      return null;
    }
    this.#commitState(state, epoch, transition);
    return record;
  }

  #commitState(state: string, epoch: string, transition: number): void {
    this.#lastState = state;
    this.#stateEpoch = epoch;
    this.#stateTransition = transition;
    try {
      writeMemoryHealthState(this.#stateFile, state, epoch, transition);
    } catch (error) {
      this.#log({
        level: "error",
        code: "memory_health_state_write_failed",
        message: errorMessage(error),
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
