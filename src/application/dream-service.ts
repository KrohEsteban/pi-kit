import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";
import type { ProcessRunner } from "./ports.js";
import type { MemoryService } from "./memory-service.js";
import { piChildEnvironment } from "./pi-environment.js";

const DREAM_TIMEOUT_MS = 15 * 60_000;
export const DREAM_TOOLS = "read,write,edit,grep,find,ls,memory_search";

export interface DreamPiSpec {
  args: string[];
  env: Record<string, string>;
  inheritEnv: boolean;
}

export function dreamPiSpec(
  options: { extensionPath: string; rolePath: string; memoryContextPath: string; prompt: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
): DreamPiSpec {
  return {
    args: [
      "--print",
      "--no-session",
      "--no-context-files",
      "--no-extensions",
      "--extension", options.extensionPath,
      "--tools", DREAM_TOOLS,
      "--append-system-prompt", options.rolePath,
      "--append-system-prompt", options.memoryContextPath,
      "--",
      options.prompt,
    ],
    env: piChildEnvironment(baseEnv, { PI_KIT_DREAM_MODE: "1" }),
    inheritEnv: false,
  };
}

export interface DreamResult {
  ran: boolean;
  processed: number;
  cursor: number;
  output?: string;
}

interface DreamRunMeta {
  id: string;
  status: "running" | "completed" | "failed";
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
}

function writeRunFile(runDirectory: string, name: string, content: string): void {
  const target = join(runDirectory, name);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
  chmodSync(target, 0o600);
}

export class DreamService {
  public constructor(
    private readonly memory: MemoryService,
    private readonly store: MemoryStore,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly packageRoot: string,
    private readonly timeoutMs: number = DREAM_TIMEOUT_MS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public pendingCount(): number {
    const records = this.store.historyRecords(this.paths);
    const cursor = this.store.readDreamCursor(this.paths);
    if (cursor > records.length) {
      throw new AppError("invalid_dream_cursor", "Dream cursor is ahead of history", 500);
    }
    return records.length - cursor + this.store.listStagingProposals(this.paths).length;
  }

  public async run(): Promise<DreamResult> {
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
      startedAt: this.now().toISOString(),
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
    writeRunFile(runDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);

    const spec = dreamPiSpec({
      extensionPath: resolve(this.packageRoot, "extensions", "index.ts"),
      rolePath: resolve(this.packageRoot, "roles", "dream.md"),
      memoryContextPath: resolve(this.paths.memoryDirectory, "context.md"),
      prompt,
    });

    let result;
    try {
      result = await this.runner.run("pi", spec.args, this.timeoutMs, {
        cwd: this.paths.home,
        env: spec.env,
        inheritEnv: spec.inheritEnv,
      });
    } catch (error) {
      meta.status = "failed";
      meta.finishedAt = this.now().toISOString();
      meta.error = errorMessage(error);
      writeRunFile(runDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
      throw error;
    }

    const output = result.stdout.trim();
    meta.exitCode = result.code;
    try {
      if (result.code === 0 || output.length > 0) {
        writeRunFile(runDirectory, "report.md", output.length > 0 ? `${output}\n` : "");
      }
      if (result.code !== 0) {
        throw new AppError(
          "dream_failed",
          result.stderr.trim() || result.stdout.trim() || "Dream process failed",
          500,
        );
      }

      this.memory.refreshContext();
      const newCursor = pending.length > 0 ? records.length : cursor;
      if (pending.length > 0) {
        this.store.writeDreamCursor(this.paths, newCursor);
        meta.cursorAfter = newCursor;
      }
      if (proposals.length > 0) {
        const stamp = this.now().toISOString().replace(/[:.]/g, "-");
        this.store.archiveStaging(this.paths, proposals, stamp);
      }
      if (sliceRelative !== null) {
        rmSync(join(runDirectory, "slice.jsonl"), { force: true });
        meta.sliceRemoved = true;
      }
      meta.status = "completed";
      meta.finishedAt = this.now().toISOString();
      writeRunFile(runDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);

      return {
        ran: true,
        processed: pending.length,
        cursor: newCursor,
        output,
      };
    } catch (error) {
      meta.status = "failed";
      meta.finishedAt = this.now().toISOString();
      meta.error = errorMessage(error);
      try {
        writeRunFile(runDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
      } catch {
        // Preserve the original failure when the failed-state meta cannot be written.
      }
      throw error;
    }
  }
}
