import { AppError } from "../domain/errors.js";
import { sanitizeHostEnvironment } from "./host-environment.js";
import { boundToolOutput } from "./tool-output.js";
import { execFileCaptured, ToolProcessError } from "./tool-process.js";

export const GH_READ_OPERATIONS = ["pr_view", "pr_diff", "pr_checks", "pr_list"] as const;
export type GhReadOperation = (typeof GH_READ_OPERATIONS)[number];

export const GH_PR_VIEW_FIELDS = [
  "number",
  "title",
  "state",
  "body",
  "author",
  "url",
  "isDraft",
  "mergeable",
  "reviewDecision",
  "baseRefName",
  "headRefName",
  "additions",
  "deletions",
  "changedFiles",
  "createdAt",
  "updatedAt",
  "comments",
  "reviews",
  "files",
  "commits",
] as const;

export const GH_PR_LIST_FIELDS = [
  "number",
  "title",
  "state",
  "isDraft",
  "author",
  "headRefName",
  "baseRefName",
  "url",
  "createdAt",
  "updatedAt",
] as const;

export const DEFAULT_GH_TIMEOUT_MS = 20_000;
export const MAX_GH_CAPTURE_BYTES = 2_000_000;
export const MAX_GH_PR_LIST_LIMIT = 50;

export interface GhReadRequest {
  readonly operation: unknown;
  readonly pr?: string | number;
  readonly repo?: string;
  readonly state?: unknown;
  readonly limit?: number;
  readonly search?: string;
  readonly base?: string;
  readonly head?: string;
  readonly required?: boolean;
  readonly nameOnly?: boolean;
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxChars?: number;
}

export interface GhReadResult {
  readonly operation: GhReadOperation;
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface ValidatedGhRead {
  readonly operation: GhReadOperation;
  readonly argv: readonly string[];
}

function invalidGhArgument(message: string): AppError {
  return new AppError("invalid_gh_argument", message, 400);
}

export function isGhReadOperation(value: unknown): value is GhReadOperation {
  return typeof value === "string" && (GH_READ_OPERATIONS as readonly string[]).includes(value);
}

function safeText(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== "string") throw invalidGhArgument(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidGhArgument(`${label} must not be empty`);
  if (trimmed.length > maxChars) throw invalidGhArgument(`${label} exceeds ${maxChars} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw invalidGhArgument(`${label} must not contain control characters`);
  }
  if (trimmed.startsWith("-")) throw invalidGhArgument(`${label} must not start with "-"`);
  return trimmed;
}

function safeRepo(value: unknown): string {
  const repo = safeText(value, "repo", 200);
  const parts = repo.split("/");
  if (
    parts.length !== 2
    || parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part ?? ""))
  ) {
    throw invalidGhArgument('repo must be "owner/name"');
  }
  return repo;
}

function safePr(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw invalidGhArgument("pr number must be a positive integer");
    }
    return String(value);
  }
  return safeText(value, "pr", 300);
}

export function validateGhReadArguments(request: GhReadRequest): ValidatedGhRead {
  if (!isGhReadOperation(request.operation)) {
    throw invalidGhArgument(
      `unsupported gh_read operation ${JSON.stringify(request.operation)}; allowed: ${GH_READ_OPERATIONS.join(", ")}`,
    );
  }
  const operation: GhReadOperation = request.operation;
  const pr = safePr(request.pr);
  const repo = request.repo === undefined ? undefined : safeRepo(request.repo);
  const repoFlag = repo === undefined ? [] : [`--repo=${repo}`];

  if (operation === "pr_view") {
    return {
      operation,
      argv: [
        "pr",
        "view",
        ...(pr === undefined ? [] : [pr]),
        "--json",
        GH_PR_VIEW_FIELDS.join(","),
        ...repoFlag,
      ],
    };
  }
  if (operation === "pr_diff") {
    return {
      operation,
      argv: [
        "pr",
        "diff",
        ...(pr === undefined ? [] : [pr]),
        ...(request.nameOnly === true ? ["--name-only"] : []),
        ...repoFlag,
      ],
    };
  }
  if (operation === "pr_checks") {
    return {
      operation,
      argv: [
        "pr",
        "checks",
        ...(pr === undefined ? [] : [pr]),
        ...(request.required === true ? ["--required"] : []),
        ...repoFlag,
      ],
    };
  }

  const rawState = request.state ?? "open";
  if (typeof rawState !== "string" || !["open", "closed", "merged", "all"].includes(rawState)) {
    throw invalidGhArgument("state must be open, closed, merged, or all");
  }
  const limit = request.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_GH_PR_LIST_LIMIT) {
    throw invalidGhArgument(`limit must be an integer between 1 and ${MAX_GH_PR_LIST_LIMIT}`);
  }
  const search = request.search === undefined ? undefined : safeText(request.search, "search", 200);
  const base = request.base === undefined ? undefined : safeText(request.base, "base", 200);
  const head = request.head === undefined ? undefined : safeText(request.head, "head", 200);
  return {
    operation,
    argv: [
      "pr",
      "list",
      `--state=${rawState}`,
      `--limit=${limit}`,
      ...(search === undefined ? [] : [`--search=${search}`]),
      ...(base === undefined ? [] : [`--base=${base}`]),
      ...(head === undefined ? [] : [`--head=${head}`]),
      ...repoFlag,
      "--json",
      GH_PR_LIST_FIELDS.join(","),
    ],
  };
}

function ghEnvironment(): NodeJS.ProcessEnv {
  const env = sanitizeHostEnvironment(process.env);
  env.GH_PROMPT_DISABLED = "1";
  env.GH_NO_UPDATE_NOTIFIER = "1";
  env.GH_PAGER = "cat";
  env.PAGER = "cat";
  return env;
}

function ghProcessError(error: unknown): AppError {
  if (!(error instanceof ToolProcessError)) {
    return new AppError("gh_command_failed", error instanceof Error ? error.message : String(error), 500);
  }
  if (error.kind === "timeout") return new AppError("gh_timeout", error.message, 504);
  if (error.kind === "aborted") return new AppError("gh_aborted", error.message, 409);
  if (error.kind === "output_too_large") {
    return new AppError("gh_output_too_large", error.message, 413);
  }
  if (error.causeCode === "ENOENT") {
    return new AppError("gh_unavailable", "gh executable was not found in PATH", 503);
  }
  return new AppError("gh_command_failed", error.message, 500);
}

export async function readGh(request: GhReadRequest): Promise<GhReadResult> {
  const validated = validateGhReadArguments(request);
  const timeoutMs = request.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;
  let captured;
  try {
    captured = await execFileCaptured("gh", validated.argv, {
      cwd: request.cwd,
      env: ghEnvironment(),
      timeoutMs,
      maxBuffer: MAX_GH_CAPTURE_BYTES,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    throw ghProcessError(error);
  }
  const stdout = boundToolOutput(captured.stdout, request.maxChars);
  const stderr = boundToolOutput(captured.stderr, request.maxChars);
  if (captured.exitCode !== 0) {
    const detail = [captured.stderr.trim(), captured.stdout.trim()]
      .filter((part) => part.length > 0)
      .join("\n") || `gh ${validated.operation} exited with code ${captured.exitCode}`;
    const bounded = boundToolOutput(detail, request.maxChars).text;
    if (/not logged into any GitHub hosts|gh auth login|authentication/i.test(captured.stderr)) {
      throw new AppError("gh_not_authenticated", bounded, 401);
    }
    if (/could not resolve to a pull\s*request|no pull requests found|not found/i.test(captured.stderr)) {
      throw new AppError("gh_not_found", bounded, 404);
    }
    const informationalPrChecks = validated.operation === "pr_checks"
      && (captured.exitCode === 8 || (captured.exitCode === 1 && captured.stdout.trim().length > 0));
    if (!informationalPrChecks) {
      throw new AppError("gh_command_failed", bounded, 500);
    }
  }
  return {
    operation: validated.operation,
    argv: validated.argv,
    exitCode: captured.exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
  };
}
