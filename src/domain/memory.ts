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

export const DEFAULT_MEMORY_CONTEXT_SECTION_CHARS: MemoryContextSectionBudgets = {
  identity: 800,
  user: 600,
  rules: 2500,
  memory: 2200,
  wiki: 1900,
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

export interface MemoryStatus extends MemoryStatusBase {
  context: MemoryContextStatus;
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
