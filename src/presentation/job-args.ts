import { AppError } from "../domain/errors.js";
import { JOB_KINDS, MAX_JOB_HISTORY_LIMIT, type JobKind } from "../domain/job.js";

export const JOB_USAGE =
  "pi-kit job add --name <name> --kind <cron|interval|once> --schedule <value> --message <text> --chat <chatId> [--disabled] | pi-kit job list | pi-kit job enable <jobId> | pi-kit job disable <jobId> | pi-kit job remove <jobId> | pi-kit job history <jobId> [--limit N]";

export interface JobAddOptions {
  name: string;
  kind: JobKind;
  schedule: string;
  message: string;
  chatId: string;
  enabled: boolean;
}

export type JobInvocation =
  | { command: "add"; options: JobAddOptions }
  | { command: "list" }
  | { command: "enable"; jobId: string }
  | { command: "disable"; jobId: string }
  | { command: "remove"; jobId: string }
  | { command: "history"; jobId: string; limit?: number };

interface ParsedFlags {
  values: Map<string, string>;
  booleans: Set<string>;
  positionals: string[];
}

function usageError(message: string): AppError {
  return new AppError("invalid_job_usage", message, 400);
}

function parseFlags(
  tokens: string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): ParsedFlags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    if (values.has(token) || booleans.has(token)) throw usageError(`duplicate flag ${token}`);
    if (booleanFlags.has(token)) {
      booleans.add(token);
      continue;
    }
    if (!valueFlags.has(token)) throw usageError(`unknown flag ${token}`);
    const next = tokens[index + 1];
    if (next === undefined || next.startsWith("--")) throw usageError(`flag ${token} requires a value`);
    values.set(token, next);
    index += 1;
  }
  return { values, booleans, positionals };
}

function requireValue(values: Map<string, string>, flag: string): string {
  const value = values.get(flag);
  if (value === undefined) throw usageError(`missing required flag ${flag}`);
  return value;
}

function parseKind(raw: string): JobKind {
  if (!(JOB_KINDS as readonly string[]).includes(raw)) {
    throw new AppError("invalid_job_kind", `kind must be one of ${JOB_KINDS.join(", ")}`, 400);
  }
  return raw as JobKind;
}

function parseLimit(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw usageError("--limit must be a positive integer");
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_JOB_HISTORY_LIMIT) {
    throw usageError(`--limit must be an integer between 1 and ${MAX_JOB_HISTORY_LIMIT}`);
  }
  return limit;
}

export function parseJobArgs(argv: string[]): JobInvocation {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb.length === 0) throw usageError("missing job command");
  if (verb === "add") {
    const parsed = parseFlags(
      rest,
      new Set(["--name", "--kind", "--schedule", "--message", "--chat"]),
      new Set(["--disabled"]),
    );
    if (parsed.positionals.length > 0) throw usageError(`unexpected argument ${parsed.positionals[0] ?? ""}`);
    const kind = parseKind(requireValue(parsed.values, "--kind"));
    return {
      command: "add",
      options: {
        name: requireValue(parsed.values, "--name"),
        kind,
        schedule: requireValue(parsed.values, "--schedule"),
        message: requireValue(parsed.values, "--message"),
        chatId: requireValue(parsed.values, "--chat"),
        enabled: !parsed.booleans.has("--disabled"),
      },
    };
  }
  if (verb === "list") {
    const parsed = parseFlags(rest, new Set(), new Set());
    if (parsed.positionals.length > 0) throw usageError(`unexpected argument ${parsed.positionals[0] ?? ""}`);
    return { command: "list" };
  }
  if (verb === "enable" || verb === "disable" || verb === "remove") {
    const parsed = parseFlags(rest, new Set(), new Set());
    if (parsed.positionals.length !== 1) throw usageError(`${verb} requires exactly one jobId`);
    const jobId = parsed.positionals[0];
    if (jobId === undefined) throw usageError(`${verb} requires exactly one jobId`);
    return { command: verb, jobId };
  }
  if (verb === "history") {
    const parsed = parseFlags(rest, new Set(["--limit"]), new Set());
    if (parsed.positionals.length !== 1) throw usageError("history requires exactly one jobId");
    const jobId = parsed.positionals[0];
    if (jobId === undefined) throw usageError("history requires exactly one jobId");
    const rawLimit = parsed.values.get("--limit");
    return {
      command: "history",
      jobId,
      ...(rawLimit === undefined ? {} : { limit: parseLimit(rawLimit) }),
    };
  }
  throw usageError(`unknown job command ${verb}`);
}
