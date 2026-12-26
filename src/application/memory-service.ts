import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_MEMORY_CONTEXT_SECTION_CHARS,
  MEMORY_CONTEXT_SECTION_SPECS,
  MEMORY_FILE_MAX_CHARS,
  MEMORY_INDEX_SPECS,
  MIN_MEMORY_CONTEXT_SECTION_CHARS,
  resolveMemoryContextSectionBudgets,
  WIKI_INDEX_MAX_CHARS,
  WIKI_POINTER_TEXT,
  type MemoryContextSectionBudgets,
  type MemoryContextSectionKey,
  type MemoryContextSectionStatus,
  type MemoryContextStatus,
  type MemoryIndexStatus,
  type MemoryProposalResult,
  type MemorySearchMatch,
  type MemoryStatus,
} from "../domain/memory.js";
import type { MemoryStore } from "../infrastructure/memory-store.js";

export {
  DEFAULT_MEMORY_CONTEXT_SECTION_CHARS,
  MEMORY_CONTEXT_SECTION_SPECS,
  MEMORY_FILE_MAX_CHARS,
  MIN_MEMORY_CONTEXT_SECTION_CHARS,
  WIKI_INDEX_MAX_CHARS,
  WIKI_POINTER_TEXT,
};

export const DEFAULT_MEMORY_CONTEXT_CHARS = 8000;

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_PROPOSAL_CHARS = 200_000;
const PROTECTED_BASENAMES = new Set(["soul.md", "user.md", "agents.md", ".env"]);
const PROPOSAL_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

const INTRO = "<memory_context>";
const OUTRO = "</memory_context>";
const TRUNCATED_MARKER = "\n[truncated]";
const OMITTED_MARKER = "\n[omitted]";

const PINNED_SECTION_CHARS = MEMORY_CONTEXT_SECTION_SPECS.reduce(
  (total, spec) => total + (spec.pinned === true ? WIKI_POINTER_TEXT.length : 0),
  0,
);

export const MIN_MEMORY_CONTEXT_CHARS = INTRO.length + OUTRO.length
  + MEMORY_CONTEXT_SECTION_SPECS.reduce((total, spec) => total + `\n\n## ${spec.title}\n`.length, 0)
  + PINNED_SECTION_CHARS
  + MEMORY_CONTEXT_SECTION_SPECS.filter((spec) => spec.pinned !== true).length * OMITTED_MARKER.length;

export interface MemoryHealthSummary {
  context: MemoryContextStatus;
  indexes: MemoryIndexStatus[];
  unhealthySections: MemoryContextSectionStatus[];
  overCapIndexes: MemoryIndexStatus[];
  healthy: boolean;
}

export interface MemorySection {
  title: string;
  content: string;
  key?: MemoryContextSectionKey | undefined;
  path?: string | undefined;
  budget?: number | undefined;
  pinned?: boolean | undefined;
}

export interface MemorySectionComposition {
  key?: MemoryContextSectionKey | undefined;
  title: string;
  path?: string | undefined;
  rawChars: number;
  rawBytes: number;
  budget: number;
  includedChars: number;
  truncated: boolean;
  omitted: boolean;
}

export interface ComposedMemoryContext {
  content: string;
  chars: number;
  bytes: number;
  budget: number;
  truncated: boolean;
  sections: MemorySectionComposition[];
}

function resolveSectionBudget(
  section: MemorySection,
  sectionBudgets: Partial<MemoryContextSectionBudgets>,
  fallback: number,
): number {
  const configured = section.budget
    ?? (section.key !== undefined ? sectionBudgets[section.key] : undefined)
    ?? (section.key !== undefined ? DEFAULT_MEMORY_CONTEXT_SECTION_CHARS[section.key] : fallback);
  if (typeof configured !== "number" || !Number.isFinite(configured)) return 0;
  return Math.max(0, Math.floor(configured));
}

export function composeMemoryContextDetailed(
  sections: MemorySection[],
  budget: number,
  sectionBudgets: Partial<MemoryContextSectionBudgets> = {},
): ComposedMemoryContext {
  const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
  const records = sections.map((section) => {
    const rawChars = section.content.length;
    const rawBytes = Buffer.byteLength(section.content, "utf8");
    const content = section.content.trim();
    const item = {
      section,
      rawChars,
      rawBytes,
      content,
      pinned: section.pinned === true,
      budget: resolveSectionBudget(section, sectionBudgets, limit),
      header: `\n\n## ${section.title}\n`,
    };
    const status: MemorySectionComposition = {
      key: section.key,
      title: section.title,
      path: section.path,
      rawChars,
      rawBytes,
      budget: item.budget,
      includedChars: 0,
      truncated: false,
      omitted: false,
    };
    return { item, status };
  });
  const compositions = records.map((record) => record.status);

  const closedLength = INTRO.length + OUTRO.length;
  if (limit <= closedLength) {
    for (const { item, status } of records) {
      if (item.content.length > 0) {
        status.truncated = true;
        status.omitted = true;
      }
    }
    const content = `${INTRO}${OUTRO}`.slice(0, limit);
    return {
      content,
      chars: content.length,
      bytes: Buffer.byteLength(content, "utf8"),
      budget: limit,
      truncated: compositions.some((section) => section.truncated),
      sections: compositions,
    };
  }

  const pinnedContentChars = records.reduce(
    (total, { item }) => total + (item.pinned && item.content.length > 0 ? item.content.length : 0),
    0,
  );
  const baseOverhead = closedLength
    + records.reduce((total, { item }) => total + item.header.length, 0)
    + pinnedContentChars;
  const markerReserve = records.reduce(
    (total, { item }) => total + (!item.pinned && item.content.length > 0 ? TRUNCATED_MARKER.length : 0),
    0,
  );
  const fullOverhead = baseOverhead + markerReserve;

  let body = "";
  if (limit >= fullOverhead) {
    let remainingContent = limit - fullOverhead;
    for (const { item, status } of records) {
      body += item.header;
      if (item.content.length === 0) continue;
      if (item.pinned) {
        body += item.content;
        status.includedChars = item.content.length;
        continue;
      }
      const allocation = Math.max(0, Math.min(item.budget, remainingContent));
      if (item.content.length <= allocation) {
        body += item.content;
        status.includedChars = item.content.length;
        remainingContent -= item.content.length;
      } else if (allocation <= 0) {
        body += OMITTED_MARKER;
        status.truncated = true;
        status.omitted = true;
      } else {
        const cut = Math.max(0, Math.min(item.content.length, allocation));
        body += `${item.content.slice(0, cut)}${TRUNCATED_MARKER}`;
        status.includedChars = cut;
        status.truncated = true;
        status.omitted = cut === 0;
        remainingContent -= cut;
      }
    }
  } else if (limit >= baseOverhead) {
    const available = limit - baseOverhead;
    const nonEmpty = records.filter(({ item }) => !item.pinned && item.content.length > 0).length;
    if (available >= nonEmpty * OMITTED_MARKER.length) {
      let remainingContent = available - nonEmpty * OMITTED_MARKER.length;
      for (const { item, status } of records) {
        body += item.header;
        if (item.content.length === 0) continue;
        if (item.pinned) {
          body += item.content;
          status.includedChars = item.content.length;
          continue;
        }
        const allocation = Math.max(0, Math.min(item.budget, remainingContent));
        if (item.content.length <= allocation) {
          body += item.content;
          status.includedChars = item.content.length;
          remainingContent -= item.content.length;
        } else {
          body += OMITTED_MARKER;
          status.truncated = true;
          status.omitted = true;
        }
      }
    } else {
      let remaining = available;
      for (const { item, status } of records) {
        body += item.header;
        if (item.content.length === 0) continue;
        if (item.pinned) {
          body += item.content;
          status.includedChars = item.content.length;
          continue;
        }
        if (item.content.length <= Math.min(item.budget, remaining)) {
          body += item.content;
          status.includedChars = item.content.length;
          remaining -= item.content.length;
        } else if (remaining >= OMITTED_MARKER.length) {
          body += OMITTED_MARKER;
          status.truncated = true;
          status.omitted = true;
          remaining -= OMITTED_MARKER.length;
        } else {
          status.truncated = true;
          status.omitted = true;
        }
      }
    }
  } else {
    let remaining = Math.max(0, limit - closedLength - pinnedContentChars);
    for (const { item, status } of records) {
      if (remaining < item.header.length) {
        if (item.content.length > 0) {
          status.truncated = true;
          status.omitted = true;
        }
        continue;
      }
      body += item.header;
      remaining -= item.header.length;
      if (item.content.length === 0) continue;
      if (item.pinned) {
        body += item.content;
        status.includedChars = item.content.length;
        continue;
      }
      const allocation = Math.max(0, Math.min(item.budget, remaining));
      if (item.content.length <= allocation) {
        body += item.content;
        status.includedChars = item.content.length;
        remaining -= item.content.length;
      } else if (remaining >= TRUNCATED_MARKER.length) {
        const cutLimit = Math.max(
          0,
          Math.min(item.budget, remaining - TRUNCATED_MARKER.length),
        );
        const cut = Math.min(item.content.length, cutLimit);
        body += `${item.content.slice(0, cut)}${TRUNCATED_MARKER}`;
        status.includedChars = cut;
        status.truncated = true;
        status.omitted = cut === 0;
        remaining -= cut + TRUNCATED_MARKER.length;
      } else if (remaining >= OMITTED_MARKER.length) {
        body += OMITTED_MARKER;
        status.truncated = true;
        status.omitted = true;
        remaining -= OMITTED_MARKER.length;
      } else {
        status.truncated = true;
        status.omitted = true;
      }
    }
  }

  const content = `${INTRO}${body}${OUTRO}`;
  return {
    content,
    chars: content.length,
    bytes: Buffer.byteLength(content, "utf8"),
    budget: limit,
    truncated: compositions.some((section) => section.truncated),
    sections: compositions,
  };
}

export function composeMemoryContext(
  sections: MemorySection[],
  budget: number,
  sectionBudgets: Partial<MemoryContextSectionBudgets> = {},
): string {
  return composeMemoryContextDetailed(sections, budget, sectionBudgets).content;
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

export interface MemoryServiceOptions {
  maxContextChars: number;
  now?: () => Date;
  sectionBudgets?: Partial<MemoryContextSectionBudgets>;
}

export class MemoryService {
  private readonly maxContextChars: number;
  private readonly now: () => Date;
  private readonly sectionBudgets: MemoryContextSectionBudgets;

  public constructor(
    private readonly store: MemoryStore,
    private readonly paths: RuntimePaths,
    options: MemoryServiceOptions,
  ) {
    const { maxContextChars, now = () => new Date(), sectionBudgets } = options;
    if (!Number.isInteger(maxContextChars) || maxContextChars < MIN_MEMORY_CONTEXT_CHARS) {
      throw new AppError(
        "invalid_memory_context_budget",
        `memory_context_max_chars must be a positive integer of at least ${MIN_MEMORY_CONTEXT_CHARS}`,
        500,
      );
    }
    this.maxContextChars = maxContextChars;
    this.now = now;
    this.sectionBudgets = resolveMemoryContextSectionBudgets(sectionBudgets);
  }

  public seed(): void {
    this.store.ensureSeed(this.paths);
  }

  public status(): MemoryStatus {
    return {
      ...this.store.status(this.paths),
      context: this.contextStatus(),
      indexes: this.indexStatuses(),
    };
  }

  public healthSummary(): MemoryHealthSummary {
    const context = this.contextStatus();
    const indexes = this.indexStatuses();
    const unhealthySections = context.sections.filter((section) => section.truncated || section.omitted);
    const overCapIndexes = indexes.filter((index) => !index.withinCap);
    return {
      context,
      indexes,
      unhealthySections,
      overCapIndexes,
      healthy: unhealthySections.length === 0 && overCapIndexes.length === 0,
    };
  }

  public indexStatuses(): MemoryIndexStatus[] {
    return MEMORY_INDEX_SPECS.map((spec) => {
      const content = this.store.readText(this.paths, spec.path);
      const rawBytes = Buffer.byteLength(content, "utf8");
      const maxChars = this.sectionBudgets[spec.key];
      return {
        key: spec.key,
        path: spec.path,
        rawChars: content.length,
        rawBytes,
        maxChars,
        withinCap: content.length <= maxChars,
      };
    });
  }

  public contextStatus(): MemoryContextStatus {
    const composed = composeMemoryContextDetailed(
      this.buildSections(),
      this.maxContextChars,
      this.sectionBudgets,
    );
    const sections: MemoryContextSectionStatus[] = composed.sections.map((section) => ({
      key: section.key ?? "identity",
      title: section.title,
      path: section.path ?? "",
      rawBytes: section.rawBytes,
      rawChars: section.rawChars,
      budget: section.budget,
      includedChars: section.includedChars,
      truncated: section.truncated,
      omitted: section.omitted,
    }));
    return {
      path: "memory/context.md",
      exists: existsSync(this.contextFile),
      chars: composed.chars,
      bytes: composed.bytes,
      budget: this.maxContextChars,
      truncated: composed.truncated,
      sections,
    };
  }

  private buildSections(): MemorySection[] {
    return MEMORY_CONTEXT_SECTION_SPECS.map((spec) => ({
      key: spec.key,
      title: spec.title,
      path: spec.path,
      content: spec.key === "wiki" ? WIKI_POINTER_TEXT : this.store.readText(this.paths, spec.path),
      pinned: spec.pinned,
    }));
  }

  public buildContext(): string {
    return composeMemoryContext(
      this.buildSections(),
      this.maxContextChars,
      this.sectionBudgets,
    );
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
