import { AppError } from "../domain/errors.js";

export const PRUNE_USAGE =
  "pi-kit prune [--sessions] [--agent-runs] [--artifacts] [--older-than Nd] [--dry-run]";

export interface PruneInvocation {
  sessions: boolean;
  agentRuns: boolean;
  artifacts: boolean;
  olderThanDays?: number;
  dryRun: boolean;
}

function usageError(message: string): AppError {
  return new AppError("invalid_prune_usage", message, 400);
}

function parseOlderThan(raw: string): number {
  const match = /^([0-9]+(?:\.[0-9]+)?)d$/.exec(raw);
  if (match?.[1] === undefined) {
    throw usageError("--older-than must use Nd format with a positive number of days");
  }
  const days = Number(match[1]);
  if (!Number.isFinite(days) || days <= 0) {
    throw usageError("--older-than must use Nd format with a positive number of days");
  }
  return days;
}

export function parsePruneArgs(argv: string[]): PruneInvocation {
  const parsed: PruneInvocation = { sessions: false, agentRuns: false, artifacts: false, dryRun: false };
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (!token.startsWith("--")) {
      throw usageError(`unexpected argument ${token}`);
    }
    if (seen.has(token)) throw usageError(`duplicate flag ${token}`);
    if (token === "--sessions") {
      seen.add(token);
      parsed.sessions = true;
      continue;
    }
    if (token === "--agent-runs") {
      seen.add(token);
      parsed.agentRuns = true;
      continue;
    }
    if (token === "--artifacts") {
      seen.add(token);
      parsed.artifacts = true;
      continue;
    }
    if (token === "--dry-run") {
      seen.add(token);
      parsed.dryRun = true;
      continue;
    }
    if (token === "--older-than") {
      seen.add(token);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw usageError("flag --older-than requires a value");
      }
      parsed.olderThanDays = parseOlderThan(next);
      index += 1;
      continue;
    }
    throw usageError(`unknown flag ${token}`);
  }
  return parsed;
}
