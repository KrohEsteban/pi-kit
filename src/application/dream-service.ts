import { resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";
import type { ProcessRunner } from "./ports.js";
import type { MemoryService } from "./memory-service.js";
import { piChildEnvironment } from "./pi-environment.js";

const DREAM_TIMEOUT_MS = 15 * 60_000;
const SLICE_PATH = "memory/staging/dream-slice.jsonl";

export interface DreamResult {
  ran: boolean;
  processed: number;
  cursor: number;
  output?: string;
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
    if (pending.length > 0) this.store.writeSlice(this.paths, pending);
    const instructions: string[] = [];
    if (pending.length > 0) {
      instructions.push(`Consolidate ${pending.length} pending memory history entries from ${SLICE_PATH}.`);
    }
    if (proposals.length > 0) {
      instructions.push(`Review these staged memory proposals and consolidate or discard them: ${proposals.join(", ")}.`);
    }
    instructions.push(
      "Update memory/MEMORY.md and memory/wiki/ only; write memory/staging/dream-report.md.",
      "Never modify SOUL.md, USER.md, AGENTS.md, .env, config.json, projects.json, sessions, or tasks.",
    );
    const prompt = instructions.join(" ");
    const args = [
      "--print",
      "--no-session",
      "--no-context-files",
      "--no-extensions",
      "--extension", resolve(this.packageRoot, "extensions", "index.ts"),
      "--tools", "read,write,edit,grep,find,ls,memory_search",
      "--append-system-prompt", resolve(this.packageRoot, "roles", "dream.md"),
      "--append-system-prompt", resolve(this.paths.memoryDirectory, "context.md"),
      "--",
      prompt,
    ];
    const result = await this.runner.run("pi", args, this.timeoutMs, {
      cwd: this.paths.home,
      env: piChildEnvironment(process.env, { PI_KIT_DREAM_MODE: "1" }),
      inheritEnv: false,
    });
    if (result.code !== 0) {
      throw new AppError("dream_failed", result.stderr.trim() || result.stdout.trim() || "Dream process failed", 500);
    }
    this.memory.refreshContext();
    const newCursor = pending.length > 0 ? records.length : cursor;
    if (pending.length > 0) this.store.writeDreamCursor(this.paths, newCursor);
    if (proposals.length > 0) {
      const stamp = this.now().toISOString().replace(/[:.]/g, "-");
      this.store.archiveStaging(this.paths, proposals, stamp);
    }
    return {
      ran: true,
      processed: pending.length,
      cursor: newCursor,
      output: result.stdout.trim(),
    };
  }
}
