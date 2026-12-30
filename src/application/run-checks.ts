import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../domain/errors.js";
import { sanitizeHostEnvironment } from "./host-environment.js";
import { boundToolOutput } from "./tool-output.js";
import { execFileCaptured, ToolProcessError } from "./tool-process.js";

export const DEFAULT_RUN_CHECK_TIMEOUT_MS = 300_000;
export const MIN_RUN_CHECK_TIMEOUT_MS = 100;
export const MAX_RUN_CHECK_TIMEOUT_MS = 600_000;
export const MAX_RUN_CHECK_CAPTURE_BYTES = 2_000_000;
export const MAX_CHECK_ARGV = 64;
export const MAX_CHECK_ARG_CHARS = 4_096;

const CHECK_NAME_PATTERN = /^[a-z][a-z0-9:_-]{0,63}$/;

export type CheckRecipeSource = "verify_json" | "package_json" | "makefile";

export interface CheckRecipeEntry {
  readonly name: string;
  readonly argv: readonly string[];
  readonly source: CheckRecipeSource;
  readonly timeoutMs?: number;
}

export interface ProjectCheckRecipe {
  readonly workspace: string;
  readonly checks: ReadonlyMap<string, CheckRecipeEntry>;
}

export interface RunCheckRequest {
  readonly workspace: string;
  readonly check: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxChars?: number;
}

export interface RunCheckResult {
  readonly check: string;
  readonly source: CheckRecipeSource;
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

function invalidRecipe(message: string): AppError {
  return new AppError("invalid_check_recipe", message, 500);
}

function validateCheckName(name: unknown, context: string): string {
  if (typeof name !== "string" || !CHECK_NAME_PATTERN.test(name)) {
    throw invalidRecipe(`${context} check name must match ${CHECK_NAME_PATTERN.source}`);
  }
  return name;
}

function validateArgv(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHECK_ARGV) {
    throw invalidRecipe(`check ${name} argv must be a non-empty array of at most ${MAX_CHECK_ARGV} strings`);
  }
  const argv: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_CHECK_ARG_CHARS) {
      throw invalidRecipe(`check ${name} argv entries must be non-empty strings up to ${MAX_CHECK_ARG_CHARS} characters`);
    }
    if (item.includes("\0")) throw invalidRecipe(`check ${name} argv entries must not contain NUL bytes`);
    argv.push(item);
  }
  return argv;
}

function validateTimeout(value: unknown, context: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < MIN_RUN_CHECK_TIMEOUT_MS
    || value > MAX_RUN_CHECK_TIMEOUT_MS
  ) {
    throw invalidRecipe(
      `${context} timeoutMs must be an integer between ${MIN_RUN_CHECK_TIMEOUT_MS} and ${MAX_RUN_CHECK_TIMEOUT_MS}`,
    );
  }
  return value;
}

function makeEntry(
  name: string,
  argv: readonly string[],
  source: CheckRecipeSource,
  timeoutMs?: number,
): CheckRecipeEntry {
  return {
    name,
    argv: Object.freeze([...argv]),
    source,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function parseMakefileTargets(workspace: string): CheckRecipeEntry[] {
  const path = join(workspace, "Makefile");
  if (!existsSync(path)) return [];
  const content = readFileSync(path, "utf8");
  const entries: CheckRecipeEntry[] = [];
  const seen = new Set<string>();
  for (const line of content.split("\n")) {
    const match = /^([A-Za-z][A-Za-z0-9_:-]*)\s*:(?!=)/.exec(line);
    if (match === null) continue;
    const name = match[1] ?? "";
    if (!CHECK_NAME_PATTERN.test(name) || seen.has(name)) continue;
    seen.add(name);
    entries.push(makeEntry(name, ["make", name], "makefile"));
  }
  return entries;
}

function parsePackageScripts(workspace: string): CheckRecipeEntry[] {
  const path = join(workspace, "package.json");
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw invalidRecipe(`package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidRecipe("package.json must contain a JSON object");
  }
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (scripts === undefined) return [];
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
    throw invalidRecipe("package.json scripts must be an object");
  }
  const entries: CheckRecipeEntry[] = [];
  for (const [name, command] of Object.entries(scripts)) {
    if (!CHECK_NAME_PATTERN.test(name)) continue;
    if (typeof command !== "string" || command.trim().length === 0) continue;
    entries.push(makeEntry(name, ["npm", "run", name], "package_json"));
  }
  return entries;
}

function parseVerifyJson(workspace: string): CheckRecipeEntry[] | null {
  const path = join(workspace, ".pi", "verify.json");
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw invalidRecipe(`.pi/verify.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidRecipe(".pi/verify.json must contain a JSON object");
  }
  const rawChecks = (parsed as { checks?: unknown }).checks;
  if (rawChecks === undefined) throw invalidRecipe(".pi/verify.json must define checks");
  const entries: CheckRecipeEntry[] = [];
  const addEntry = (name: string, value: unknown): void => {
    if (Array.isArray(value)) {
      entries.push(makeEntry(name, validateArgv(value, name), "verify_json"));
      return;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const record = value as { argv?: unknown; timeoutMs?: unknown };
      const argv = validateArgv(record.argv, name);
      const timeoutMs = validateTimeout(record.timeoutMs, `.pi/verify.json check ${name}`);
      entries.push(makeEntry(name, argv, "verify_json", timeoutMs));
      return;
    }
    throw invalidRecipe(`.pi/verify.json check ${name} must be an argv array or an object with argv`);
  };
  if (Array.isArray(rawChecks)) {
    for (const item of rawChecks) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw invalidRecipe(".pi/verify.json checks entries must be objects");
      }
      const record = item as { name?: unknown; argv?: unknown; timeoutMs?: unknown };
      const name = validateCheckName(record.name, ".pi/verify.json");
      const argv = validateArgv(record.argv, name);
      const timeoutMs = validateTimeout(record.timeoutMs, `.pi/verify.json check ${name}`);
      entries.push(makeEntry(name, argv, "verify_json", timeoutMs));
    }
    return entries;
  }
  if (typeof rawChecks === "object" && rawChecks !== null) {
    for (const [rawName, value] of Object.entries(rawChecks)) {
      const name = validateCheckName(rawName, ".pi/verify.json");
      addEntry(name, value);
    }
    return entries;
  }
  throw invalidRecipe(".pi/verify.json checks must be an object or an array");
}

export function loadProjectCheckRecipe(workspace: string): ProjectCheckRecipe {
  let isDirectory = false;
  try {
    isDirectory = statSync(workspace).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new AppError("run_checks_workspace_unavailable", `Project workspace is not a directory: ${workspace}`, 400);
  }
  const verifyEntries = parseVerifyJson(workspace);
  const entries = verifyEntries ?? [
    ...parseMakefileTargets(workspace),
    ...parsePackageScripts(workspace),
  ];
  const checks = new Map<string, CheckRecipeEntry>();
  for (const entry of entries) {
    checks.set(entry.name, entry);
  }
  return { workspace, checks };
}

export async function runProjectCheck(request: RunCheckRequest): Promise<RunCheckResult> {
  if (typeof request.check !== "string" || !CHECK_NAME_PATTERN.test(request.check)) {
    throw new AppError("invalid_check_name", `Check name must match ${CHECK_NAME_PATTERN.source}`, 400);
  }
  const recipe = loadProjectCheckRecipe(request.workspace);
  if (recipe.checks.size === 0) {
    throw new AppError(
      "run_checks_no_recipe",
      "Project defines no verification recipe: add Makefile targets, package.json scripts, or .pi/verify.json checks",
      400,
    );
  }
  const entry = recipe.checks.get(request.check);
  if (entry === undefined) {
    throw new AppError(
      "run_checks_unknown_check",
      `Check "${request.check}" is not declared by the project recipe; allowed checks: ${[...recipe.checks.keys()].sort().join(", ")}`,
      400,
    );
  }
  const timeoutMs = request.timeoutMs ?? entry.timeoutMs ?? DEFAULT_RUN_CHECK_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs)
    || timeoutMs < MIN_RUN_CHECK_TIMEOUT_MS
    || timeoutMs > MAX_RUN_CHECK_TIMEOUT_MS
  ) {
    throw new AppError(
      "invalid_check_timeout",
      `timeoutMs must be an integer between ${MIN_RUN_CHECK_TIMEOUT_MS} and ${MAX_RUN_CHECK_TIMEOUT_MS}`,
      400,
    );
  }
  const [command, ...args] = entry.argv;
  if (command === undefined) {
    throw new AppError("run_checks_no_recipe", `Check "${request.check}" has an empty argv`, 400);
  }
  let captured;
  try {
    captured = await execFileCaptured(command, args, {
      cwd: request.workspace,
      env: sanitizeHostEnvironment(process.env),
      timeoutMs,
      maxBuffer: MAX_RUN_CHECK_CAPTURE_BYTES,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    if (error instanceof ToolProcessError) {
      if (error.kind === "timeout") {
        throw new AppError("run_checks_timeout", `Check "${request.check}" timed out after ${timeoutMs} ms`, 504);
      }
      if (error.kind === "aborted") {
        throw new AppError("run_checks_aborted", `Check "${request.check}" was aborted`, 409);
      }
      if (error.kind === "output_too_large") {
        throw new AppError("run_checks_output_too_large", error.message, 413);
      }
      if (error.causeCode === "ENOENT") {
        throw new AppError("run_checks_unavailable", `Check "${request.check}" executable was not found: ${command}`, 503);
      }
    }
    throw new AppError(
      "run_checks_failed",
      error instanceof Error ? error.message : String(error),
      500,
    );
  }
  const stdout = boundToolOutput(captured.stdout, request.maxChars);
  const stderr = boundToolOutput(captured.stderr, request.maxChars);
  const result: RunCheckResult = {
    check: entry.name,
    source: entry.source,
    argv: entry.argv,
    exitCode: captured.exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
  };
  if (captured.exitCode !== 0) {
    const combined = [captured.stdout, captured.stderr].filter((part) => part.trim().length > 0).join("\n");
    const bounded = boundToolOutput(combined, request.maxChars).text;
    throw new AppError(
      "run_checks_failed",
      `Check "${entry.name}" failed with exit code ${captured.exitCode}${bounded.length === 0 ? "" : `\n${bounded}`}`,
      500,
    );
  }
  return result;
}
