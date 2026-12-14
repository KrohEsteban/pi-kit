import { join } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { MemoryProposalResult, MemorySearchMatch, MemoryStatus } from "../domain/memory.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";

export const DEFAULT_MEMORY_CONTEXT_CHARS = 8000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_PROPOSAL_CHARS = 200_000;
const PROTECTED_BASENAMES = new Set(["soul.md", "user.md", "agents.md", ".env"]);
const PROPOSAL_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export interface MemorySection {
  title: string;
  content: string;
}

export function composeMemoryContext(sections: MemorySection[], budget: number): string {
  const intro = "<memory_context>";
  const outro = "</memory_context>";
  if (budget <= intro.length + outro.length) return `${intro}${outro}`.slice(0, Math.max(0, budget));
  let body = "";
  let remaining = budget - intro.length - outro.length;
  for (const section of sections) {
    if (remaining <= 0) break;
    const header = `\n\n## ${section.title}\n`;
    const available = remaining - header.length;
    if (available <= 0) break;
    const content = section.content.trim();
    if (content.length <= available) {
      body += `${header}${content}`;
      remaining -= header.length + content.length;
      continue;
    }
    const marker = "\n[truncated]";
    const cut = Math.max(0, available - marker.length);
    body += `${header}${content.slice(0, cut)}${cut > 0 ? marker : ""}`;
    remaining = 0;
  }
  return `${intro}${body}${outro}`;
}

function validateProposalPath(file: string): void {
  if (file.length === 0) throw new AppError("invalid_memory_proposal", "Memory proposal path is required", 400);
  if (!PROPOSAL_PATH_PATTERN.test(file)) {
    throw new AppError("invalid_memory_proposal", "Memory proposal path contains invalid segments", 400);
  }
  const segments = file.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new AppError("invalid_memory_proposal", "Memory proposal path cannot traverse directories", 400);
  }
  const basename = (segments.at(-1) ?? "").toLowerCase();
  if (PROTECTED_BASENAMES.has(basename)) {
    throw new AppError("protected_memory_file", "Identity files cannot be proposed", 403);
  }
}

export class MemoryService {
  public constructor(
    private readonly store: MemoryStore,
    private readonly paths: RuntimePaths,
    private readonly maxContextChars: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!Number.isInteger(maxContextChars) || maxContextChars <= 0) {
      throw new AppError("invalid_memory_context_budget", "memory_context_max_chars must be a positive integer", 500);
    }
  }

  public seed(): void {
    this.store.ensureSeed(this.paths);
  }

  public status(): MemoryStatus {
    return this.store.status(this.paths);
  }

  public buildContext(): string {
    const sections: MemorySection[] = [
      { title: "Identity (SOUL.md)", content: this.store.readText(this.paths, "SOUL.md") },
      { title: "User profile (USER.md)", content: this.store.readText(this.paths, "USER.md") },
      { title: "Operating rules (AGENTS.md)", content: this.store.readText(this.paths, "AGENTS.md") },
      { title: "Long-term memory (memory/MEMORY.md)", content: this.store.readText(this.paths, "memory/MEMORY.md") },
      { title: "Wiki index (memory/wiki/index.md)", content: this.store.readText(this.paths, "memory/wiki/index.md") },
    ];
    return composeMemoryContext(sections, this.maxContextChars);
  }

  public refreshContext(): { path: string; chars: number; budget: number } {
    const content = this.buildContext();
    const path = this.store.writeContext(this.paths, content);
    return { path, chars: content.length, budget: this.maxContextChars };
  }

  public get contextFile(): string {
    return join(this.paths.memoryDirectory, "context.md");
  }

  public search(query: string, limit = DEFAULT_SEARCH_LIMIT): MemorySearchMatch[] {
    const normalized = query.trim();
    if (normalized.length === 0) throw new AppError("invalid_query", "Memory search query cannot be empty", 400);
    const boundedLimit = Number.isInteger(limit)
      ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, limit))
      : DEFAULT_SEARCH_LIMIT;
    return this.store.search(this.paths, normalized, boundedLimit);
  }

  public propose(file: string, content: string): MemoryProposalResult {
    validateProposalPath(file);
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new AppError("invalid_memory_proposal", "Memory proposal content cannot be empty", 400);
    }
    if (content.length > MAX_PROPOSAL_CHARS) {
      throw new AppError("invalid_memory_proposal", "Memory proposal exceeds 200000 characters", 413);
    }
    return this.store.propose(this.paths, file, content);
  }

  public appendHistory(chatId: string, role: "user" | "assistant", text: string): void {
    if (role !== "user" && role !== "assistant") {
      throw new AppError("invalid_history_role", "History role must be user or assistant", 400);
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    this.store.appendHistory(this.paths, {
      timestamp: this.now().toISOString(),
      chat_id: chatId,
      role,
      text: trimmed,
    });
  }
}
