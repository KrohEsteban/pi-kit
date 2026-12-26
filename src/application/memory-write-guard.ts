import { readFileSync } from "node:fs";
import {
  MEMORY_CONTEXT_SECTION_SPECS,
  resolveMemoryContextSectionBudgets,
  type MemoryContextSectionBudgets,
  type MemoryContextSectionKey,
} from "../domain/memory.js";
import { resolveGuardedPath, type AgentWriteVerdict } from "./agent-path-guard.js";

export interface GuardedMemoryFile {
  key: MemoryContextSectionKey;
  relativePath: string;
  cap: number;
  resolvedPath: string;
}

interface ResolvedGuardTarget {
  match: GuardedMemoryFile | null;
  unresolvable: boolean;
}

function resolveGuardTarget(
  inputPath: string,
  home: string,
  sectionBudgets?: Partial<MemoryContextSectionBudgets>,
): ResolvedGuardTarget {
  if (inputPath.length === 0) return { match: null, unresolvable: false };
  const target = resolveGuardedPath(inputPath, home);
  if (target === null) return { match: null, unresolvable: true };
  const budgets = resolveMemoryContextSectionBudgets(sectionBudgets);
  for (const spec of MEMORY_CONTEXT_SECTION_SPECS) {
    const guardedPath = resolveGuardedPath(spec.path, home);
    if (guardedPath === null) return { match: null, unresolvable: true };
    if (target !== guardedPath) continue;
    return {
      match: {
        key: spec.key,
        relativePath: spec.path,
        cap: budgets[spec.key],
        resolvedPath: target,
      },
      unresolvable: false,
    };
  }
  return { match: null, unresolvable: false };
}

export function matchGuardedMemoryPath(
  inputPath: string,
  home: string,
  sectionBudgets?: Partial<MemoryContextSectionBudgets>,
): GuardedMemoryFile | null {
  return resolveGuardTarget(inputPath, home, sectionBudgets).match;
}

export function guardedMemoryFileCaps(
  sectionBudgets?: Partial<MemoryContextSectionBudgets>,
): { key: MemoryContextSectionKey; path: string; cap: number }[] {
  const budgets = resolveMemoryContextSectionBudgets(sectionBudgets);
  return MEMORY_CONTEXT_SECTION_SPECS.map((spec) => ({
    key: spec.key,
    path: spec.path,
    cap: budgets[spec.key],
  }));
}

function currentLength(resolvedPath: string): number {
  try {
    return readFileSync(resolvedPath, "utf8").length;
  } catch {
    return 0;
  }
}

function overCapReason(match: GuardedMemoryFile, resultingChars: number, currentChars: number): string {
  return `Blocked by the pi-kit memory guard: ${match.relativePath} would be ${resultingChars} chars (current ${currentChars} chars, cap ${match.cap} chars); move detail to memory/wiki/<page>.md, mark superseded content as \`superseded by <page>\`, or trim it to the configured memory_context_section_chars budget`;
}

function unresolvableReason(): string {
  return "Blocked by the pi-kit memory guard: path resolution exceeds the maximum symlink expansion depth";
}

export function validateMemoryFileWrite(
  inputPath: string,
  content: unknown,
  home: string,
  sectionBudgets?: Partial<MemoryContextSectionBudgets>,
): AgentWriteVerdict {
  if (typeof content !== "string") return { blocked: false };
  const target = resolveGuardTarget(inputPath, home, sectionBudgets);
  if (target.unresolvable) return { blocked: true, reason: unresolvableReason() };
  if (target.match === null) return { blocked: false };
  const currentChars = currentLength(target.match.resolvedPath);
  if (content.length <= target.match.cap) return { blocked: false };
  return {
    blocked: true,
    reason: overCapReason(target.match, content.length, currentChars),
  };
}

function editDelta(input: Record<string, unknown>): number | null {
  let delta = 0;
  let measured = false;
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (typeof edit !== "object" || edit === null || Array.isArray(edit)) continue;
      const entry = edit as Record<string, unknown>;
      if (typeof entry.oldText !== "string" || typeof entry.newText !== "string") continue;
      delta += entry.newText.length - entry.oldText.length;
      measured = true;
    }
  } else if (typeof input.oldText === "string" && typeof input.newText === "string") {
    delta = input.newText.length - input.oldText.length;
    measured = true;
  }
  return measured ? delta : null;
}

export function validateMemoryFileEdit(
  input: unknown,
  home: string,
  sectionBudgets?: Partial<MemoryContextSectionBudgets>,
): AgentWriteVerdict {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { blocked: false };
  }
  const record = input as Record<string, unknown>;
  if (typeof record.path !== "string") return { blocked: false };
  const target = resolveGuardTarget(record.path, home, sectionBudgets);
  if (target.unresolvable) return { blocked: true, reason: unresolvableReason() };
  if (target.match === null) return { blocked: false };
  const delta = editDelta(record);
  if (delta === null) return { blocked: false };
  const currentChars = currentLength(target.match.resolvedPath);
  const resultingChars = currentChars + delta;
  if (resultingChars > target.match.cap && resultingChars > currentChars) {
    return {
      blocked: true,
      reason: overCapReason(target.match, resultingChars, currentChars),
    };
  }
  return { blocked: false };
}
