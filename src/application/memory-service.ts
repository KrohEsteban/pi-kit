import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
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
import { DreamLockRepository } from "../infrastructure/dream-lock-repository.js";
import { SystemProcessLiveness } from "../infrastructure/process-liveness.js";
import { DreamLockManager, type DreamLease } from "./dream-lock.js";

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

export type MemoryCompactionFileStatus =
  | "within_cap"
  | "compacted"
  | "structure_mismatch"
  | "escalated";

export type MemoryCompactionStatus =
  | "healthy"
  | "compacted"
  | "structure_mismatch"
  | "escalated"
  | "locked";

export interface MemoryCompactionFileResult {
  path: string;
  status: MemoryCompactionFileStatus;
  beforeChars: number;
  afterChars: number;
  maxChars: number;
  movedEntries: number;
  archivePath: string | null;
}

export interface MemoryCompactionResult {
  status: MemoryCompactionStatus;
  changed: boolean;
  compacted: boolean;
  structureMismatch: boolean;
  skippedStructure: boolean;
  escalated: boolean;
  locked: boolean;
  files: MemoryCompactionFileResult[];
  operatorOverBudget: string[];
}

export interface MemoryCompactionOptions {
  respectLease?: boolean;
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

const MEMORY_INDEX_ARCHIVE_PREFIX = "archive-index-";
const TOPIC_ENTRY_PATTERN = /^-\s+\[[A-Za-z0-9][A-Za-z0-9._-]*-\d{4}-\d{2}-\d{2}\]\(wiki\/[^)\s]+\)(?:\s+.*)?$/;
const WIKI_ENTRY_PATTERN = /^-\s+\[[A-Za-z0-9][A-Za-z0-9._-]*-\d{4}-\d{2}-\d{2}\]\((?:wiki\/)?[^)\s]+\.md\)(?:\s+.*)?$/;
const MEMORY_POINTER_PATTERN = /^-\s+.*\[archive-index-\d{4}-\d{2}-\d{2}\]\(wiki\/archive-index-\d{4}-\d{2}-\d{2}\.md\)(?:\s+.*)?$/;
const WIKI_POINTER_PATTERN = /^-\s+.*\[archive-index-\d{4}-\d{2}-\d{2}\]\((?:wiki\/)?archive-index-\d{4}-\d{2}-\d{2}\.md\)(?:\s+.*)?$/;

interface ParsedMemoryIndex {
  format: "memory" | "wiki";
  lines: string[];
  entries: Array<{ index: number; line: string }>;
  pointerIndices: number[];
  topicsHeadingIndex: number | null;
  topicsEnd: number;
}

function normalizeFinalNewline(lines: string[], endedWithNewline: boolean): string {
  const normalized = [...lines];
  while (normalized.length > 0 && normalized[normalized.length - 1] === "") normalized.pop();
  if (endedWithNewline) normalized.push("");
  return normalized.join("\n");
}

function parseMemoryIndex(content: string, format: "memory" | "wiki"): ParsedMemoryIndex | null {
  const lines = content.split("\n");
  const headerIndex = lines.findIndex((line) => line.trim().length > 0);
  const expectedHeader = format === "memory" ? "Long-term memory" : "Wiki index";
  const header = (lines[headerIndex] ?? "").trim();
  if (headerIndex < 0 || !header.startsWith("# ") || header.slice(2).trim() !== expectedHeader) return null;
  if (format === "memory") {
    const headings: Array<{ index: number; title: string }> = [];
    for (const [index, line] of lines.entries()) {
      const match = /^##\s+(.+?)\s*$/.exec(line);
      if (match?.[1] !== undefined) headings.push({ index, title: match[1] });
    }
    const preferences = headings.filter((heading) => heading.title === "Preferences");
    const topics = headings.filter((heading) => heading.title === "Topics");
    if (preferences.length !== 1 || topics.length !== 1) return null;
    const preferencesIndex = preferences[0]?.index ?? -1;
    const topicsIndex = topics[0]?.index ?? -1;
    if (preferencesIndex < 0 || topicsIndex < 0 || preferencesIndex >= topicsIndex) return null;
    let topicsEnd = lines.length;
    for (let index = topicsIndex + 1; index < lines.length; index += 1) {
      if (/^#{1,2}\s+/.test(lines[index] ?? "")) {
        topicsEnd = index;
        break;
      }
    }
    const entries: Array<{ index: number; line: string }> = [];
    const pointerIndices: number[] = [];
    for (let index = topicsIndex + 1; index < topicsEnd; index += 1) {
      const line = lines[index] ?? "";
      const normalized = line.trimEnd();
      if (normalized.trim().length === 0) continue;
      if (TOPIC_ENTRY_PATTERN.test(normalized)) {
        entries.push({ index, line });
        continue;
      }
      if (MEMORY_POINTER_PATTERN.test(normalized)) {
        pointerIndices.push(index);
        continue;
      }
      return null;
    }
    return {
      format,
      lines,
      entries,
      pointerIndices,
      topicsHeadingIndex: topicsIndex,
      topicsEnd,
    };
  }
  const entries: Array<{ index: number; line: string }> = [];
  const pointerIndices: number[] = [];
  for (const [index, line] of lines.entries()) {
    const normalized = line.trimEnd();
    if (normalized.trim().length === 0) continue;
    if (!normalized.trimStart().startsWith("-")) continue;
    if (WIKI_ENTRY_PATTERN.test(normalized)) {
      entries.push({ index, line });
      continue;
    }
    if (WIKI_POINTER_PATTERN.test(normalized)) {
      pointerIndices.push(index);
      continue;
    }
    return null;
  }
  return {
    format,
    lines,
    entries,
    pointerIndices,
    topicsHeadingIndex: null,
    topicsEnd: lines.length,
  };
}

function archivePointerLine(format: "memory" | "wiki", date: string): string {
  const link = format === "memory"
    ? `wiki/${MEMORY_INDEX_ARCHIVE_PREFIX}${date}.md`
    : `${MEMORY_INDEX_ARCHIVE_PREFIX}${date}.md`;
  return `- History: [${MEMORY_INDEX_ARCHIVE_PREFIX}${date}](${link})`;
}

function buildCompactedIndex(
  parsed: ParsedMemoryIndex,
  removeCount: number,
  date: string,
  endedWithNewline: boolean,
): { content: string; movedLines: string[] } {
  const entryCount = parsed.entries.length;
  const start = Math.max(0, entryCount - removeCount);
  const moved = parsed.entries.slice(start);
  const movedLines = moved.map((entry) => entry.line);
  const removed = new Set<number>([
    ...moved.map((entry) => entry.index),
    ...parsed.pointerIndices,
  ]);
  const pointer = archivePointerLine(parsed.format, date);
  if (parsed.format === "memory") {
    const topicsIndex = parsed.topicsHeadingIndex ?? 0;
    const body: string[] = [];
    for (let index = topicsIndex + 1; index < parsed.topicsEnd; index += 1) {
      if (removed.has(index)) continue;
      body.push(parsed.lines[index] ?? "");
    }
    while (body.length > 0 && body[body.length - 1]?.trim() === "") body.pop();
    if (body.length > 0 && body[0]?.trim() !== "") body.unshift("");
    const section = body.length === 0 ? ["", pointer] : [...body, pointer];
    const suffix = parsed.lines.slice(parsed.topicsEnd);
    if (suffix.length > 0) section.push("");
    const lines = [...parsed.lines.slice(0, topicsIndex + 1), ...section, ...suffix];
    return { content: normalizeFinalNewline(lines, endedWithNewline), movedLines };
  }
  const kept: Array<{ index: number; line: string }> = [];
  for (const [index, line] of parsed.lines.entries()) {
    if (removed.has(index)) continue;
    kept.push({ index, line });
  }
  while (kept.length > 0 && kept[kept.length - 1]?.line.trim() === "") kept.pop();
  const lastRemaining = parsed.entries.filter((entry) => !removed.has(entry.index)).at(-1);
  let insertAt = kept.length;
  if (lastRemaining !== undefined) {
    const position = kept.findIndex((entry) => entry.index === lastRemaining.index);
    if (position >= 0) insertAt = position + 1;
  }
  const lines = [
    ...kept.slice(0, insertAt).map((entry) => entry.line),
    pointer,
    ...kept.slice(insertAt).map((entry) => entry.line),
  ];
  return { content: normalizeFinalNewline(lines, endedWithNewline), movedLines };
}

function archiveIndexContent(existing: string | null, date: string, movedLines: string[]): string {
  const heading = `# Archive index ${date}`;
  let base = existing ?? "";
  if (base.trim().length === 0) base = `${heading}\n`;
  else if (!/^\s*#\s+/.test(base)) base = `${heading}\n\n${base}`;
  const seen = new Set(base.split("\n"));
  const additions: string[] = [];
  for (const line of movedLines) {
    if (seen.has(line)) continue;
    seen.add(line);
    additions.push(line);
  }
  if (additions.length === 0) return base;
  return `${base.replace(/\n+$/, "")}\n\n${additions.join("\n")}\n`;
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
    const overCapIndexes = indexes.filter((index) => index.key === "memory" && !index.withinCap);
    return {
      context,
      indexes,
      unhealthySections,
      overCapIndexes,
      healthy: unhealthySections.length === 0 && overCapIndexes.length === 0,
    };
  }

  public compactMemory(options: MemoryCompactionOptions = {}): MemoryCompactionResult {
    const operatorOverBudget = MEMORY_CONTEXT_SECTION_SPECS
      .filter((spec) => spec.key === "identity" || spec.key === "user" || spec.key === "rules")
      .filter((spec) => this.store.readText(this.paths, spec.path).length > this.sectionBudgets[spec.key])
      .map((spec) => spec.path);
    const memoryContent = this.store.readText(this.paths, "memory/MEMORY.md");
    const wikiContent = this.store.readText(this.paths, "memory/wiki/index.md");
    const memoryCap = this.sectionBudgets.memory;
    const wikiCap = this.sectionBudgets.wiki;
    const memoryOver = memoryContent.length > memoryCap;
    const wikiOver = wikiContent.length > wikiCap;
    if (!memoryOver && !wikiOver) {
      return {
        status: "healthy",
        changed: false,
        compacted: false,
        structureMismatch: false,
        skippedStructure: false,
        escalated: false,
        locked: false,
        files: [],
        operatorOverBudget,
      };
    }
    const respectLease = options.respectLease !== false;
    if (respectLease) {
      const leaseResult = this.#withCompactionLease(() => this.#compactOverCapFiles(operatorOverBudget));
      if (leaseResult.locked) {
        return {
          status: "locked",
          changed: false,
          compacted: false,
          structureMismatch: false,
          skippedStructure: false,
          escalated: false,
          locked: true,
          files: [],
          operatorOverBudget,
        };
      }
      return leaseResult.value;
    }
    return this.#compactOverCapFiles(operatorOverBudget);
  }

  public compact(options: MemoryCompactionOptions = {}): MemoryCompactionResult {
    return this.compactMemory(options);
  }

  #withCompactionLease(
    run: () => MemoryCompactionResult,
  ): { locked: true; value: null } | { locked: false; value: MemoryCompactionResult } {
    if (!existsSync(this.paths.databaseFile)) {
      return { locked: false, value: run() };
    }
    let repository: DreamLockRepository | null = null;
    let manager: DreamLockManager | null = null;
    let lease: DreamLease | null = null;
    try {
      repository = new DreamLockRepository(this.paths.databaseFile);
      manager = new DreamLockManager(repository, new SystemProcessLiveness(), {
        now: this.now,
        timeoutMs: 60_000,
      });
      lease = manager.acquire(`memory-compact-${randomBytes(6).toString("hex")}`);
    } catch (error) {
      try {
        if (manager !== null) manager.close();
        else repository?.close();
      } catch {
        // Best-effort lock cleanup.
      }
      if (error instanceof AppError && error.code === "dream_running") {
        return { locked: true, value: null };
      }
      throw error;
    }
    try {
      return { locked: false, value: run() };
    } finally {
      try {
        lease.release();
      } catch {
        // Best-effort lease release; the manager close releases any leftover lease.
      }
      try {
        manager.close();
      } catch {
        // Best-effort manager/repository cleanup.
      }
    }
  }

  #compactOverCapFiles(operatorOverBudget: string[]): MemoryCompactionResult {
    const date = this.now().toISOString().slice(0, 10);
    const results: MemoryCompactionFileResult[] = [];
    const targets: Array<{ path: string; format: "memory" | "wiki"; cap: number }> = [
      { path: "memory/MEMORY.md", format: "memory", cap: this.sectionBudgets.memory },
      { path: "memory/wiki/index.md", format: "wiki", cap: this.sectionBudgets.wiki },
    ];
    for (const target of targets) {
      const content = this.store.readText(this.paths, target.path);
      if (content.length <= target.cap) {
        results.push({
          path: target.path,
          status: "within_cap",
          beforeChars: content.length,
          afterChars: content.length,
          maxChars: target.cap,
          movedEntries: 0,
          archivePath: null,
        });
        continue;
      }
      const parsed = parseMemoryIndex(content, target.format);
      if (parsed === null) {
        results.push({
          path: target.path,
          status: "structure_mismatch",
          beforeChars: content.length,
          afterChars: content.length,
          maxChars: target.cap,
          movedEntries: 0,
          archivePath: null,
        });
        continue;
      }
      if (parsed.entries.length === 0) {
        results.push({
          path: target.path,
          status: "escalated",
          beforeChars: content.length,
          afterChars: content.length,
          maxChars: target.cap,
          movedEntries: 0,
          archivePath: null,
        });
        continue;
      }
      const endedWithNewline = content.endsWith("\n");
      let chosenCount = 0;
      let candidate = buildCompactedIndex(parsed, 1, date, endedWithNewline);
      let stillOver = false;
      for (let count = 1; count <= parsed.entries.length; count += 1) {
        const next = buildCompactedIndex(parsed, count, date, endedWithNewline);
        if (next.content.length <= target.cap) {
          chosenCount = count;
          candidate = next;
          break;
        }
        if (count === parsed.entries.length) {
          chosenCount = count;
          candidate = next;
          stillOver = true;
        }
      }
      const archivePath = `memory/wiki/${MEMORY_INDEX_ARCHIVE_PREFIX}${date}.md`;
      if (candidate.movedLines.length > 0) {
        const existingArchive = existsSync(join(this.paths.home, archivePath))
          ? this.store.readText(this.paths, archivePath)
          : null;
        const nextArchive = archiveIndexContent(existingArchive, date, candidate.movedLines);
        if (existingArchive === null || nextArchive !== existingArchive) {
          this.store.writeText(this.paths, archivePath, nextArchive, 0o600);
        }
      }
      if (candidate.content !== content) {
        this.store.writeText(this.paths, target.path, candidate.content, 0o600);
      }
      results.push({
        path: target.path,
        status: stillOver ? "escalated" : "compacted",
        beforeChars: content.length,
        afterChars: candidate.content.length,
        maxChars: target.cap,
        movedEntries: chosenCount,
        archivePath: candidate.movedLines.length > 0 ? archivePath : null,
      });
    }
    const structureMismatch = results.some((file) => file.status === "structure_mismatch");
    const escalated = results.some((file) => file.status === "escalated");
    const changed = results.some((file) => file.status === "compacted" || file.status === "escalated")
      && results.some((file) => file.afterChars !== file.beforeChars);
    const status: MemoryCompactionStatus = structureMismatch
      ? "structure_mismatch"
      : escalated
        ? "escalated"
        : changed
          ? "compacted"
          : "healthy";
    return {
      status,
      changed,
      compacted: changed,
      structureMismatch,
      skippedStructure: structureMismatch,
      escalated,
      locked: false,
      files: results,
      operatorOverBudget,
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
