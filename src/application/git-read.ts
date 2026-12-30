import { statSync } from "node:fs";
import { devNull } from "node:os";
import { AppError } from "../domain/errors.js";
import { sanitizeHostEnvironment } from "./host-environment.js";
import { boundToolOutput } from "./tool-output.js";
import { execFileCaptured, ToolProcessError } from "./tool-process.js";

export const GIT_READ_OPERATIONS = [
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "merge-base",
  "describe",
  "grep",
  "shortlog",
  "for-each-ref",
  "show-ref",
] as const;
export type GitReadOperation = (typeof GIT_READ_OPERATIONS)[number];

export const MAX_GIT_ARGS = 64;
export const MAX_GIT_ARG_CHARS = 4_096;
export const MAX_GIT_CAPTURE_BYTES = 2_000_000;
export const DEFAULT_GIT_TIMEOUT_MS = 15_000;

const FORBIDDEN_LONG_FLAGS = new Set([
  "--output",
  "--ext-diff",
  "--textconv",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);

const FORBIDDEN_SHORT_FLAGS = new Set(["-c", "-C"]);

const GIT_SAFE_GLOBAL_ARGS = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${devNull}`,
  "-c", "core.pager=cat",
] as const;

const GIT_OPERATION_SAFE_FLAGS: Readonly<Record<GitReadOperation, readonly string[]>> = Object.freeze({
  status: [],
  diff: ["--no-ext-diff", "--no-textconv"],
  log: ["--no-ext-diff", "--no-textconv"],
  show: ["--no-ext-diff", "--no-textconv"],
  blame: ["--no-ext-diff", "--no-textconv"],
  "rev-parse": [],
  "ls-files": [],
  "ls-tree": [],
  "cat-file": [],
  "merge-base": [],
  describe: [],
  grep: ["--no-textconv"],
  shortlog: [],
  "for-each-ref": [],
  "show-ref": [],
});

const GIT_INFORMATIONAL_EXIT_CODES: Readonly<Partial<Record<GitReadOperation, ReadonlySet<number>>>> = Object.freeze({
  diff: new Set([1]),
  grep: new Set([1]),
  "merge-base": new Set([1]),
  "cat-file": new Set([1]),
  "show-ref": new Set([1]),
});

interface GitOperationSpec {
  readonly longFlags: ReadonlySet<string>;
  readonly longValueFlags: ReadonlySet<string>;
  readonly longOptionalValueFlags: ReadonlySet<string>;
  readonly shortFlags: ReadonlySet<string>;
  readonly shortValueFlags: ReadonlySet<string>;
  readonly shortOptionalValueFlags: ReadonlySet<string>;
}

function operationSpec(input: {
  longFlags?: readonly string[];
  longValueFlags?: readonly string[];
  longOptionalValueFlags?: readonly string[];
  shortFlags?: readonly string[];
  shortValueFlags?: readonly string[];
  shortOptionalValueFlags?: readonly string[];
}): GitOperationSpec {
  return {
    longFlags: new Set(input.longFlags ?? []),
    longValueFlags: new Set(input.longValueFlags ?? []),
    longOptionalValueFlags: new Set(input.longOptionalValueFlags ?? []),
    shortFlags: new Set(input.shortFlags ?? []),
    shortValueFlags: new Set(input.shortValueFlags ?? []),
    shortOptionalValueFlags: new Set(input.shortOptionalValueFlags ?? []),
  };
}

const LOG_LONG_FLAGS = [
  "--oneline",
  "--graph",
  "--decorate",
  "--no-decorate",
  "--stat",
  "--name-only",
  "--name-status",
  "--abbrev-commit",
  "--no-merges",
  "--merges",
  "--first-parent",
  "--reverse",
  "--no-color",
  "--patch",
  "--no-patch",
  "--numstat",
  "--shortstat",
  "--summary",
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--left-right",
  "--cherry-pick",
  "--boundary",
  "--relative-date",
  "--date-order",
  "--author-date-order",
  "--topo-order",
  "--full-history",
  "--simplify-merges",
  "--raw",
  "--binary",
  "--full-index",
  "--no-ext-diff",
  "--no-textconv",
  "--follow",
  "--no-renames",
  "--find-renames",
  "--find-copies-harder",
  "--compact-summary",
] as const;

const LOG_LONG_VALUE_FLAGS = [
  "--format",
  "--pretty",
  "--date",
  "--grep",
  "--author",
  "--since",
  "--until",
  "--max-count",
  "--skip",
  "--diff-filter",
  "--unified",
  "--context",
  "--abbrev",
] as const;

const GIT_OPERATION_SPECS: Readonly<Record<GitReadOperation, GitOperationSpec>> = Object.freeze({
  status: operationSpec({
    longFlags: [
      "--short",
      "--branch",
      "--long",
      "--ignored",
      "--no-renames",
      "--show-stash",
      "--ahead-behind",
      "--no-ahead-behind",
      "--column",
      "--no-column",
    ],
    longOptionalValueFlags: ["--porcelain", "--untracked-files", "--ignored", "--column"],
    longValueFlags: ["--ignore-submodules"],
    shortFlags: ["s", "b", "l", "z"],
    shortOptionalValueFlags: ["u"],
  }),
  diff: operationSpec({
    longFlags: [
      "--stat",
      "--numstat",
      "--shortstat",
      "--name-only",
      "--name-status",
      "--cached",
      "--staged",
      "--word-diff",
      "--color",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--check",
      "--raw",
      "--summary",
      "--patch",
      "--no-patch",
      "--relative",
      "--histogram",
      "--patience",
      "--minimal",
      "--full-index",
      "--binary",
      "--compact-summary",
      "--ignore-space-change",
      "--ignore-all-space",
      "--ignore-blank-lines",
      "--ignore-space-at-eol",
      "--no-renames",
      "--find-renames",
      "--find-copies-harder",
      "--color-moved",
      "--no-color-moved",
      "--exit-code",
      "--quiet",
      "--merge-base",
    ],
    longOptionalValueFlags: [
      "--stat",
      "--word-diff",
      "--color",
      "--submodule",
      "--diff-filter",
      "--unified",
      "--context",
      "--abbrev",
      "--find-renames",
      "--color-moved",
      "--inter-hunk-context",
      "--src-prefix",
      "--dst-prefix",
      "--line-prefix",
      "--ws-error-highlight",
    ],
    longValueFlags: [
      "--unified",
      "--context",
      "--diff-filter",
      "--abbrev",
      "--inter-hunk-context",
      "--src-prefix",
      "--dst-prefix",
      "--line-prefix",
      "--ws-error-highlight",
      "--submodule",
    ],
    shortFlags: ["p", "s", "w", "b", "R"],
    shortValueFlags: ["U"],
    shortOptionalValueFlags: ["M"],
  }),
  log: operationSpec({
    longFlags: LOG_LONG_FLAGS,
    longValueFlags: LOG_LONG_VALUE_FLAGS,
    longOptionalValueFlags: ["--stat", "--decorate", "--abbrev", "--color", "--date"],
    shortFlags: ["p", "s"],
    shortValueFlags: ["n"],
  }),
  show: operationSpec({
    longFlags: LOG_LONG_FLAGS,
    longValueFlags: LOG_LONG_VALUE_FLAGS,
    longOptionalValueFlags: ["--stat", "--decorate", "--abbrev", "--color", "--date"],
    shortFlags: ["p", "s"],
    shortValueFlags: ["n"],
  }),
  blame: operationSpec({
    longFlags: [
      "--line-porcelain",
      "--porcelain",
      "--incremental",
      "--root",
      "--show-stats",
      "--show-name",
      "--show-number",
      "--no-progress",
      "--reverse",
      "--no-textconv",
    ],
    longValueFlags: ["--date", "--abbrev"],
    longOptionalValueFlags: ["--date", "--abbrev"],
    shortFlags: ["w", "b", "s"],
    shortValueFlags: ["L"],
    shortOptionalValueFlags: ["M"],
  }),
  "rev-parse": operationSpec({
    longFlags: [
      "--show-toplevel",
      "--is-inside-work-tree",
      "--is-inside-git-dir",
      "--is-bare-repository",
      "--verify",
      "--short",
      "--abbrev-ref",
      "--symbolic",
      "--symbolic-full-name",
      "--show-prefix",
      "--show-cdup",
      "--absolute-git-dir",
      "--quiet",
      "--all",
      "--revs-only",
      "--flags",
      "--no-flags",
      "--not",
      "--default",
      "--sq",
      "--sq-quote",
    ],
    longValueFlags: ["--path-format"],
    longOptionalValueFlags: ["--short", "--abbrev-ref", "--default"],
    shortFlags: ["q"],
  }),
  "ls-files": operationSpec({
    longFlags: [
      "--cached",
      "--deleted",
      "--modified",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--error-unmatch",
      "--full-name",
      "--stage",
      "--unmerged",
      "--directory",
      "--no-empty-directory",
      "--eol",
      "--deduplicate",
      "--sparse",
      "--recurse-submodules",
      "--no-full-name",
    ],
    longValueFlags: ["--with-tree", "--format", "--abbrev"],
    longOptionalValueFlags: ["--abbrev"],
    shortFlags: ["z", "t", "d"],
  }),
  "ls-tree": operationSpec({
    longFlags: [
      "--name-only",
      "--name-status",
      "--long",
      "--full-name",
      "--full-tree",
      "--object-only",
      "--no-commit-id",
    ],
    longValueFlags: ["--format", "--abbrev"],
    longOptionalValueFlags: ["--abbrev"],
    shortFlags: ["r", "t", "d", "l", "z"],
  }),
  "cat-file": operationSpec({
    longFlags: [
      "--batch",
      "--batch-check",
      "--allow-unknown-type",
      "--buffer",
      "--unordered",
      "--follow-symlinks",
    ],
    longValueFlags: ["--batch-size"],
    shortFlags: ["t", "s", "e", "p"],
  }),
  "merge-base": operationSpec({
    longFlags: ["--all", "--octopus", "--is-ancestor", "--fork-point", "--independent", "--no-fork-point"],
    shortFlags: ["a"],
  }),
  describe: operationSpec({
    longFlags: [
      "--tags",
      "--all",
      "--long",
      "--always",
      "--dirty",
      "--exact-match",
      "--first-parent",
      "--contains",
      "--no-contains",
    ],
    longValueFlags: ["--candidates", "--match", "--exclude", "--abbrev"],
    longOptionalValueFlags: ["--abbrev", "--dirty"],
  }),
  grep: operationSpec({
    longFlags: [
      "--line-number",
      "--ignore-case",
      "--extended-regexp",
      "--fixed-strings",
      "--word-regexp",
      "--files-with-matches",
      "--files-without-match",
      "--count",
      "--no-filename",
      "--with-filename",
      "--heading",
      "--no-heading",
      "--color",
      "--no-color",
      "--and",
      "--or",
      "--not",
      "--all-match",
      "--break",
      "--full-name",
      "--untracked",
      "--cached",
      "--recurse-submodules",
      "--no-textconv",
      "--perl-regexp",
      "--basic-regexp",
      "--invert-match",
      "--quiet",
    ],
    longValueFlags: [
      "--regexp",
      "--after-context",
      "--before-context",
      "--context",
      "--max-count",
      "--threads",
    ],
    longOptionalValueFlags: ["--color", "--threads"],
    shortFlags: ["n", "i", "E", "F", "w", "l", "L", "c", "h", "H", "q", "v"],
    shortValueFlags: ["e", "A", "B", "m"],
  }),
  shortlog: operationSpec({
    longFlags: [
      "--summary",
      "--numbered",
      "--email",
      "--no-merges",
      "--merges",
      "--all",
      "--first-parent",
      "--no-color",
    ],
    longValueFlags: ["--format", "--since", "--until", "--author", "--grep", "--max-count", "--skip"],
    shortFlags: ["s", "n", "e"],
  }),
  "for-each-ref": operationSpec({
    longFlags: ["--shell", "--perl", "--python", "--tcl", "--ignore-case"],
    longValueFlags: [
      "--format",
      "--sort",
      "--count",
      "--points-at",
      "--merged",
      "--no-merged",
      "--contains",
      "--no-contains",
      "--exclude",
      "--prefix",
    ],
  }),
  "show-ref": operationSpec({
    longFlags: [
      "--head",
      "--branches",
      "--tags",
      "--heads",
      "--dereference",
      "--hash",
      "--verify",
      "--quiet",
      "--exists",
      "--exclude-existing",
    ],
    longValueFlags: ["--abbrev"],
    longOptionalValueFlags: ["--abbrev", "--exclude-existing"],
    shortFlags: ["d", "q"],
  }),
});

export interface GitReadRequest {
  readonly operation: unknown;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxChars?: number;
}

export interface GitReadResult {
  readonly operation: GitReadOperation;
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface ValidatedGitRead {
  readonly operation: GitReadOperation;
  readonly args: readonly string[];
}

function invalidGitArgument(message: string): AppError {
  return new AppError("invalid_git_argument", message, 400);
}

export function isGitReadOperation(value: unknown): value is GitReadOperation {
  return typeof value === "string" && (GIT_READ_OPERATIONS as readonly string[]).includes(value);
}

function validateRawArgument(arg: unknown): string {
  if (typeof arg !== "string") throw invalidGitArgument("git arguments must be strings");
  if (arg.length === 0) throw invalidGitArgument("git arguments must not be empty");
  if (arg.length > MAX_GIT_ARG_CHARS) {
    throw invalidGitArgument(`git argument exceeds ${MAX_GIT_ARG_CHARS} characters`);
  }
  if (arg.includes("\0")) throw invalidGitArgument("git arguments must not contain NUL bytes");
  return arg;
}

function isForbiddenGitArgument(arg: string): boolean {
  if (arg === "--") return false;
  if (FORBIDDEN_SHORT_FLAGS.has(arg)) return true;
  if (arg.startsWith("-c") && !arg.startsWith("--")) return true;
  if (arg.startsWith("-C") && !arg.startsWith("--")) return true;
  if (arg.startsWith("--")) {
    const name = arg.split("=", 1)[0] ?? arg;
    return FORBIDDEN_LONG_FLAGS.has(name);
  }
  return false;
}

export function validateGitReadArguments(
  operation: unknown,
  rawArgs: readonly string[] = [],
): ValidatedGitRead {
  if (!isGitReadOperation(operation)) {
    throw invalidGitArgument(
      `unsupported git_read operation ${JSON.stringify(operation)}; allowed: ${GIT_READ_OPERATIONS.join(", ")}`,
    );
  }
  if (!Array.isArray(rawArgs)) throw invalidGitArgument("git_read args must be an array");
  if (rawArgs.length > MAX_GIT_ARGS) {
    throw invalidGitArgument(`git_read accepts at most ${MAX_GIT_ARGS} arguments`);
  }
  const spec = GIT_OPERATION_SPECS[operation];
  const args: string[] = [];
  let endOfOptions = false;

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = validateRawArgument(rawArgs[index]);
    if (isForbiddenGitArgument(arg)) {
      throw invalidGitArgument(`git argument ${JSON.stringify(arg)} is not allowed`);
    }
    if (endOfOptions) {
      args.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      args.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const separator = arg.indexOf("=");
      const name = separator === -1 ? arg : arg.slice(0, separator);
      const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);
      if (spec.longOptionalValueFlags.has(name)) {
        args.push(arg);
        continue;
      }
      if (spec.longFlags.has(name)) {
        if (inlineValue !== undefined) {
          throw invalidGitArgument(`git ${operation} flag ${name} does not take a value`);
        }
        args.push(arg);
        continue;
      }
      if (spec.longValueFlags.has(name)) {
        if (inlineValue !== undefined) {
          if (inlineValue.length === 0) {
            throw invalidGitArgument(`git ${operation} flag ${name} requires a non-empty value`);
          }
          args.push(arg);
          continue;
        }
        const next = validateRawArgument(rawArgs[index + 1]);
        if (isForbiddenGitArgument(next)) {
          throw invalidGitArgument(`git argument ${JSON.stringify(next)} is not allowed`);
        }
        args.push(arg, next);
        index += 1;
        continue;
      }
      throw invalidGitArgument(`unsupported git ${operation} flag ${name}`);
    }
    if (arg.startsWith("-")) {
      let cursor = 1;
      let needsNextValue: string | null = null;
      while (cursor < arg.length) {
        const short = arg[cursor] ?? "";
        if (spec.shortFlags.has(short)) {
          cursor += 1;
          continue;
        }
        if (spec.shortOptionalValueFlags.has(short)) {
          cursor = arg.length;
          break;
        }
        if (spec.shortValueFlags.has(short)) {
          if (cursor === arg.length - 1) needsNextValue = short;
          cursor = arg.length;
          break;
        }
        throw invalidGitArgument(`unsupported git ${operation} flag -${short}`);
      }
      if (needsNextValue !== null) {
        const next = validateRawArgument(rawArgs[index + 1]);
        if (isForbiddenGitArgument(next)) {
          throw invalidGitArgument(`git argument ${JSON.stringify(next)} is not allowed`);
        }
        args.push(arg, next);
        index += 1;
        continue;
      }
      args.push(arg);
      continue;
    }
    args.push(arg);
  }
  return { operation, args };
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = sanitizeHostEnvironment(process.env);
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_")) delete env[key];
  }
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_EXEC_PATH",
    "GIT_EXTERNAL_DIFF",
    "GIT_DIFF_OPTS",
    "GIT_SSH_COMMAND",
  ]) {
    delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_PAGER = "cat";
  return env;
}

function gitProcessError(error: unknown): AppError {
  if (!(error instanceof ToolProcessError)) {
    return new AppError("git_command_failed", error instanceof Error ? error.message : String(error), 500);
  }
  if (error.kind === "timeout") return new AppError("git_timeout", error.message, 504);
  if (error.kind === "aborted") return new AppError("git_aborted", error.message, 409);
  if (error.kind === "output_too_large") {
    return new AppError("git_output_too_large", error.message, 413);
  }
  if (error.causeCode === "ENOENT") {
    return new AppError("git_unavailable", "git executable was not found in PATH", 503);
  }
  return new AppError("git_command_failed", error.message, 500);
}

export async function readGit(request: GitReadRequest): Promise<GitReadResult> {
  const { operation, args } = validateGitReadArguments(request.operation, request.args ?? []);
  let isDirectory = false;
  try {
    isDirectory = statSync(request.cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new AppError("git_workspace_unavailable", `Git workspace is not a directory: ${request.cwd}`, 400);
  }
  const timeoutMs = request.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const argv = [...GIT_SAFE_GLOBAL_ARGS, operation, ...GIT_OPERATION_SAFE_FLAGS[operation], ...args];
  let captured;
  try {
    captured = await execFileCaptured("git", argv, {
      cwd: request.cwd,
      env: gitEnvironment(),
      timeoutMs,
      maxBuffer: MAX_GIT_CAPTURE_BYTES,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    throw gitProcessError(error);
  }
  const stdout = boundToolOutput(captured.stdout, request.maxChars);
  const stderr = boundToolOutput(captured.stderr, request.maxChars);
  const result: GitReadResult = {
    operation,
    argv,
    exitCode: captured.exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
  };
  if (captured.exitCode !== 0) {
    const detail = [captured.stderr.trim(), captured.stdout.trim()]
      .filter((part) => part.length > 0)
      .join("\n") || `git ${operation} exited with code ${captured.exitCode}`;
    if (/not a git repository/i.test(captured.stderr)) {
      throw new AppError("git_not_repository", boundToolOutput(detail, request.maxChars).text, 400);
    }
    if (GIT_INFORMATIONAL_EXIT_CODES[operation]?.has(captured.exitCode) === true) {
      return result;
    }
    throw new AppError("git_command_failed", boundToolOutput(detail, request.maxChars).text, 500);
  }
  return result;
}
