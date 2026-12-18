import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";
import type { MemoryService } from "./memory-service.js";
import {
  resolveProgressIntervalMs,
  resolveSupervisionConfig,
  type PiChildProgress,
  type PiChildRunRequest,
  type PiChildRunner,
  type PiChildSupervisionConfig,
  type PiChildSupervisionEvent,
  type PiChildSupervisionInput,
} from "./pi-child.js";

const DREAM_TIMEOUT_MS = 15 * 60_000;
export const DREAM_TOOLS = "read,write,edit,grep,find,ls,memory_search";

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
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #progressIntervalMs: number | undefined;
  readonly #supervision: PiChildSupervisionConfig;

  public constructor(
    private readonly memory: MemoryService,
    private readonly store: MemoryStore,
    private readonly paths: RuntimePaths,
    private readonly childRunner: PiChildRunner,
    private readonly packageRoot: string,
    options: DreamServiceOptions = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? DREAM_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#progressIntervalMs = options.progressIntervalMs === undefined
      ? undefined
      : resolveProgressIntervalMs(options.progressIntervalMs);
    this.#supervision = resolveSupervisionConfig(options.supervision);
  }

  public pendingCount(): number {
    const records = this.store.historyRecords(this.paths);
    const cursor = this.store.readDreamCursor(this.paths);
    if (cursor > records.length) {
      throw new AppError("invalid_dream_cursor", "Dream cursor is ahead of history", 500);
    }
    return records.length - cursor + this.store.listStagingProposals(this.paths).length;
  }

  public async run(onProgress?: (progress: PiChildProgress) => void): Promise<DreamResult> {
    const records = this.store.historyRecords(this.paths);
    const cursor = this.store.readDreamCursor(this.paths);
    if (cursor > records.length) {
      throw new AppError("invalid_dream_cursor", "Dream cursor is ahead of history", 500);
    }
    const pending = records.slice(cursor);
    const proposals = this.store.listStagingProposals(this.paths);
    if (pending.length === 0 && proposals.length === 0) return { ran: false, processed: 0, cursor };

    this.memory.seed();
    this.memory.refreshContext();

    const runId = randomUUID();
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
    instructions.push(
      "Update memory/MEMORY.md and memory/wiki/ only; return a concise plain-text report of what you added, updated, and discarded (the engine stores your final output as report.md).",
      "Never modify SOUL.md, USER.md, AGENTS.md, .env, config.json, sessions, memory/staging, or agent-runs.",
    );
    const prompt = instructions.join(" ");
    const meta: DreamRunMeta = {
      id: runId,
      status: "running",
      startedAt: this.#now().toISOString(),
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
    const request: PiChildRunRequest = {
      runId,
      role: "dream",
      label: "dream",
      artifactDirectory: runDirectory,
      prompt,
      systemPromptPaths: [
        resolve(this.packageRoot, "roles", "dream.md"),
        resolve(this.paths.memoryDirectory, "context.md"),
      ],
      tools: DREAM_TOOLS,
      cwd: this.paths.home,
      extraEnv: { PI_KIT_DREAM_MODE: "1" },
      timeoutMs: this.#timeoutMs,
      requireOutput: false,
      outputArtifactFiles: ["output.md", "report.md"],
      meta: meta as unknown as Record<string, unknown>,
      extensionPath: resolve(this.packageRoot, "extensions", "index.ts"),
      baseEnv: process.env,
      ...(this.#progressIntervalMs === undefined ? {} : { progressIntervalMs: this.#progressIntervalMs }),
      supervision: {
        stallTimeoutMs: this.#supervision.stallTimeoutMs,
        stallAbortMultiplier: this.#supervision.stallAbortMultiplier,
        maxChangedFiles: 0,
        driftGraceMs: this.#supervision.driftGraceMs,
        driftHardMaxChangedFiles: 0,
      },
      ...(onProgress === undefined ? {} : { onProgress }),
      now: this.#now,
      postRun: () => {
        this.memory.refreshContext();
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
    };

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

    if (outcome.status !== "completed") {
      const message = outcome.error ?? (outcome.stderr.trim() || "Dream process failed");
      if (outcome.status === "timed_out") {
        throw new AppError("dream_timeout", message, 500);
      }
      if (outcome.failureReason === "stalled") {
        throw new AppError("dream_stalled", message, 500);
      }
      throw new AppError("dream_failed", message, 500);
    }
    return {
      ran: true,
      processed: pending.length,
      cursor: newCursor,
      output: outcome.output,
    };
  }
}
