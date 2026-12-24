import { AppError } from "./errors.js";

export interface MemoryFileStatus {
  path: string;
  exists: boolean;
  bytes: number;
}

export type MemoryContextSectionKey = "identity" | "user" | "rules" | "memory" | "wiki";

export type MemoryContextSectionBudgets = Record<MemoryContextSectionKey, number>;

export const MEMORY_CONTEXT_SECTION_KEYS: readonly MemoryContextSectionKey[] = [
  "identity",
  "user",
  "rules",
  "memory",
  "wiki",
];

export const MIN_MEMORY_CONTEXT_SECTION_CHARS = 1;

export const MEMORY_FILE_MAX_CHARS = 5_000;
export const WIKI_INDEX_MAX_CHARS = 2_500;
export const WIKI_POINTER_TEXT =
  "Wiki: read memory/wiki/index.md or use memory_search for durable details.";

export interface MemoryContextSectionSpec {
  key: MemoryContextSectionKey;
  title: string;
  path: string;
  pinned?: boolean;
  indexMaxChars?: number;
}

export interface MemoryIndexSpec {
  key: "memory" | "wiki";
  path: string;
  maxChars: number;
}

export const MEMORY_CONTEXT_SECTION_SPECS: readonly MemoryContextSectionSpec[] = [
  { key: "identity", title: "Identity (SOUL.md)", path: "SOUL.md" },
  { key: "user", title: "User profile (USER.md)", path: "USER.md" },
  { key: "rules", title: "Operating rules (AGENTS.md)", path: "AGENTS.md" },
  {
    key: "memory",
    title: "Long-term memory (memory/MEMORY.md)",
    path: "memory/MEMORY.md",
    indexMaxChars: MEMORY_FILE_MAX_CHARS,
  },
  {
    key: "wiki",
    title: "Wiki (memory/wiki/index.md)",
    path: "memory/wiki/index.md",
    pinned: true,
    indexMaxChars: WIKI_INDEX_MAX_CHARS,
  },
];

export const MEMORY_INDEX_SPECS: readonly MemoryIndexSpec[] = MEMORY_CONTEXT_SECTION_SPECS.flatMap((spec) => (
  (spec.key === "memory" || spec.key === "wiki") && spec.indexMaxChars !== undefined
    ? [{ key: spec.key, path: spec.path, maxChars: spec.indexMaxChars }]
    : []
));

export const DEFAULT_MEMORY_CONTEXT_SECTION_CHARS: MemoryContextSectionBudgets = {
  identity: 800,
  user: 600,
  rules: 2500,
  memory: 3800,
  wiki: 160,
};

export function resolveMemoryContextSectionBudgets(input: unknown): MemoryContextSectionBudgets {
  const resolved: MemoryContextSectionBudgets = { ...DEFAULT_MEMORY_CONTEXT_SECTION_CHARS };
  if (input === undefined) return resolved;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AppError(
      "invalid_memory_context_section_budget",
      "memory_context_section_chars must be an object of positive integers",
      500,
    );
  }
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!MEMORY_CONTEXT_SECTION_KEYS.includes(key as MemoryContextSectionKey)) {
      throw new AppError(
        "invalid_memory_context_section_budget",
        `memory_context_section_chars has unknown section '${key}'`,
        500,
      );
    }
    if (value === undefined) continue;
    if (
      typeof value !== "number"
      || !Number.isInteger(value)
      || value < MIN_MEMORY_CONTEXT_SECTION_CHARS
    ) {
      throw new AppError(
        "invalid_memory_context_section_budget",
        `memory_context_section_chars.${key} must be a positive integer`,
        500,
      );
    }
    if (key === "wiki") continue;
    resolved[key as MemoryContextSectionKey] = value;
  }
  return resolved;
}

export interface MemoryContextSectionStatus {
  key: MemoryContextSectionKey;
  title: string;
  path: string;
  rawBytes: number;
  rawChars: number;
  budget: number;
  includedChars: number;
  truncated: boolean;
  omitted: boolean;
}

export interface MemoryContextStatus {
  path: string;
  exists: boolean;
  chars: number;
  bytes: number;
  budget: number;
  truncated: boolean;
  sections: MemoryContextSectionStatus[];
}

export interface MemoryStatusBase {
  home: string;
  profileFiles: MemoryFileStatus[];
  wikiFiles: string[];
  historyLines: number;
  stagingFiles: string[];
  dreamCursor: number;
}

export interface MemoryIndexStatus {
  key: "memory" | "wiki";
  path: string;
  rawChars: number;
  rawBytes: number;
  maxChars: number;
  withinCap: boolean;
}

export interface MemoryStatus extends MemoryStatusBase {
  context: MemoryContextStatus;
  indexes: MemoryIndexStatus[];
}

export interface MemoryHistoryRecord {
  timestamp: string;
  chat_id: string;
  role: "user" | "assistant";
  text: string;
}

export interface MemorySearchMatch {
  path: string;
  line: number;
  snippet: string;
}

export interface MemoryProposalResult {
  path: string;
  bytes: number;
}
