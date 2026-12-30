import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  resolveMemoryContextSectionBudgets,
  type MemoryContextSectionBudgets,
} from "../domain/memory.js";
import { resolveGuardedPath } from "./agent-path-guard.js";
import { matchGuardedMemoryPath } from "./memory-write-guard.js";

export type BashGuardMode = "developer" | "reviewer" | "orchestrator";

export interface BashGuardContext {
  home?: string;
  workspace?: string;
  cwd?: string;
  sectionBudgets?: Partial<MemoryContextSectionBudgets>;
}

export interface BashGuardVerdict {
  blocked: boolean;
  reason?: string;
}

const GIT_DELIVERY_SUBCOMMANDS = new Set([
  "commit",
  "push",
  "merge",
  "rebase",
  "reset",
  "checkout",
  "switch",
  "clean",
]);

const GIT_REVIEW_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
  "grep",
  "version",
  "help",
  "cat-file",
  "ls-tree",
  "rev-list",
  "merge-base",
  "name-rev",
  "check-ignore",
  "check-attr",
  "show-ref",
  "for-each-ref",
]);

const GIT_DEVELOPER_SUBCOMMANDS = new Set([
  ...GIT_REVIEW_SUBCOMMANDS,
  "add",
  "config",
]);

const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SHELL_STARTUP_ENV_VARS = new Set([
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "ZDOTDIR",
  "PS4",
]);
const SHELL_ALLOWED_SHORT_FLAGS = new Set([
  "a",
  "b",
  "e",
  "f",
  "h",
  "k",
  "m",
  "n",
  "p",
  "r",
  "s",
  "t",
  "u",
  "v",
  "x",
  "B",
  "C",
  "E",
  "H",
  "P",
  "T",
]);
const SHELL_ALLOWED_LONG_FLAGS = new Set([
  "--norc",
  "--noprofile",
  "--restricted",
  "--verbose",
  "--version",
  "--help",
]);
const SHELL_STARTUP_LONG_OPTIONS = new Set([
  "--rcfile",
  "--init-file",
  "--login",
  "--posix",
]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
const GIT_FORBIDDEN_GLOBAL_OPTIONS = new Set([
  "-c",
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
]);
const GIT_FORBIDDEN_REVIEWER_OPTIONS = new Set([
  "--output",
  "--open-files-in-pager",
  "--ext-diff",
  "--textconv",
]);

const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FIND_EXEC_OPTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_WRITE_ACTIONS: Record<string, number> = {
  "-fprint": 1,
  "-fprint0": 1,
  "-fls": 1,
  "-fprintf": 2,
};
const FIND_LEADING_FLAG_OPTIONS = new Set(["-H", "-L", "-P"]);
const FIND_LEADING_VALUE_OPTIONS = new Set(["-D", "-maxdepth", "-mindepth", "-regextype", "-files0-from"]);
const FIND_NEWER_TIME_CHARS = new Set(["a", "B", "c", "m", "t"]);
const FIND_PREDICATE_ARITY: Readonly<Record<string, number>> = {
  "-a": 0,
  "-and": 0,
  "-o": 0,
  "-or": 0,
  "-not": 0,
  "!": 0,
  "(": 0,
  ")": 0,
  ",": 0,
  "-amin": 1,
  "-anewer": 1,
  "-atime": 1,
  "-cmin": 1,
  "-cnewer": 1,
  "-ctime": 1,
  "-mmin": 1,
  "-mtime": 1,
  "-newer": 1,
  "-used": 1,
  "-empty": 0,
  "-executable": 0,
  "-readable": 0,
  "-writable": 0,
  "-false": 0,
  "-true": 0,
  "-fstype": 1,
  "-gid": 1,
  "-group": 1,
  "-uid": 1,
  "-user": 1,
  "-inum": 1,
  "-links": 1,
  "-perm": 1,
  "-samefile": 1,
  "-size": 1,
  "-ilname": 1,
  "-iname": 1,
  "-ipath": 1,
  "-iregex": 1,
  "-iwholename": 1,
  "-lname": 1,
  "-name": 1,
  "-path": 1,
  "-regex": 1,
  "-wholename": 1,
  "-type": 1,
  "-xtype": 1,
  "-context": 1,
  "-flags": 1,
  "-nouser": 0,
  "-nogroup": 0,
  "-prune": 0,
  "-quit": 0,
  "-print": 0,
  "-print0": 0,
  "-ls": 0,
  "-printf": 1,
  "-depth": 0,
  "-d": 0,
  "-help": 0,
  "--help": 0,
  "-version": 0,
  "--version": 0,
  "-maxdepth": 1,
  "-mindepth": 1,
  "-mount": 0,
  "-xdev": 0,
  "-noleaf": 0,
  "-ignore_readdir_race": 0,
  "-noignore_readdir_race": 0,
  "-daystart": 0,
  "-follow": 0,
  "-regextype": 1,
  "-files0-from": 1,
  "-warn": 0,
  "-nowarn": 0,
};
const SHELL_GLOB_CHARS = new Set(["*", "?", "[", "]", "{", "}"]);
const ENV_SHORT_FLAGS = new Set(["0", "i", "v"]);
const COMMAND_SUBSTITUTION_MARKER = "\u0000";
const MAX_ENV_SPLIT_EXPANSIONS = 32;
const MAX_PREFIX_CANDIDATES = 64;
const MAX_PREFIX_STATES = 256;
const MODELED_EXPANSION_PREFIXES = ["${PI_KIT_HOME}", "$PI_KIT_HOME", "${HOME}", "$HOME"] as const;

type ModeledExpansionPrefix = (typeof MODELED_EXPANSION_PREFIXES)[number];

interface DynamicSpan {
  start: number;
  end: number;
}

interface TokenMeta {
  dynamicSpans: DynamicSpan[];
  expansionSpans: DynamicSpan[];
}

const EMPTY_TOKEN_META: TokenMeta = { dynamicSpans: [], expansionSpans: [] };

function sliceSpans(spans: DynamicSpan[], start: number, end: number): DynamicSpan[] {
  const sliced: DynamicSpan[] = [];
  for (const span of spans) {
    const overlapStart = Math.max(span.start, start);
    const overlapEnd = Math.min(span.end, end);
    if (overlapStart < overlapEnd) {
      sliced.push({ start: overlapStart - start, end: overlapEnd - start });
    }
  }
  return sliced;
}

function sliceMeta(meta: TokenMeta, start: number, end: number): TokenMeta {
  if (meta.dynamicSpans.length === 0 && meta.expansionSpans.length === 0) return EMPTY_TOKEN_META;
  const dynamicSpans = sliceSpans(meta.dynamicSpans, start, end);
  const expansionSpans = sliceSpans(meta.expansionSpans, start, end);
  if (dynamicSpans.length === 0 && expansionSpans.length === 0) return EMPTY_TOKEN_META;
  return { dynamicSpans, expansionSpans };
}

interface TokenizedSegment {
  tokens: string[];
  tokenMetadata: TokenMeta[];
}

interface TokenizedCommand {
  segments: TokenizedSegment[];
  error?: string;
}

type EnvLongOptionKind = "required" | "optional" | "flag";

const ENV_LONG_OPTIONS: Record<string, EnvLongOptionKind> = {
  argv0: "required",
  "ignore-environment": "flag",
  null: "flag",
  unset: "required",
  chdir: "required",
  "split-string": "required",
  "block-signal": "optional",
  "default-signal": "optional",
  "ignore-signal": "optional",
  "list-signal-handling": "flag",
  debug: "flag",
  help: "flag",
  version: "flag",
  "quoting-style": "required",
  "env0-from": "required",
};

type GuardedLongOptionKind = "required" | "flag";

const COPY_MOVE_LONG_OPTIONS: Record<string, GuardedLongOptionKind> = {
  backup: "flag",
  debug: "flag",
  force: "flag",
  help: "flag",
  interactive: "flag",
  "no-clobber": "flag",
  "no-target-directory": "flag",
  suffix: "required",
  "strip-trailing-slashes": "flag",
  "target-directory": "required",
  update: "flag",
  verbose: "flag",
  version: "flag",
};

const COPY_LONG_OPTIONS: Record<string, GuardedLongOptionKind> = {
  ...COPY_MOVE_LONG_OPTIONS,
  archive: "flag",
  "attributes-only": "flag",
  context: "flag",
  "copy-contents": "flag",
  dereference: "flag",
  "keep-directory-symlink": "flag",
  link: "flag",
  "no-dereference": "flag",
  "no-preserve": "required",
  "one-file-system": "flag",
  parents: "flag",
  preserve: "flag",
  recursive: "flag",
  reflink: "flag",
  "remove-destination": "flag",
  sparse: "required",
  "symbolic-link": "flag",
};

const MOVE_LONG_OPTIONS: Record<string, GuardedLongOptionKind> = {
  ...COPY_MOVE_LONG_OPTIONS,
  context: "flag",
  exchange: "flag",
  "no-copy": "flag",
};

const SED_LONG_OPTIONS: Record<string, GuardedLongOptionKind> = {
  binary: "flag",
  debug: "flag",
  expression: "required",
  file: "required",
  "follow-symlinks": "flag",
  help: "flag",
  "in-place": "flag",
  "line-length": "required",
  "null-data": "flag",
  posix: "flag",
  quiet: "flag",
  "regexp-extended": "flag",
  sandbox: "flag",
  separate: "flag",
  silent: "flag",
  unbuffered: "flag",
  version: "flag",
  "zero-terminated": "flag",
};

interface WrapperSpec {
  shortValue: ReadonlySet<string>;
  optionalShortValue?: ReadonlySet<string>;
  longFlag: ReadonlySet<string>;
  longValue: ReadonlySet<string>;
  longOptionalValue?: ReadonlySet<string>;
  positional: number;
}

const WRAPPER_SPECS: Record<string, WrapperSpec> = {
  builtin: { shortValue: new Set(), longFlag: new Set(), longValue: new Set(), positional: 0 },
  command: { shortValue: new Set(), longFlag: new Set(), longValue: new Set(), positional: 0 },
  exec: { shortValue: new Set(["a"]), longFlag: new Set(), longValue: new Set(), positional: 0 },
  time: {
    shortValue: new Set(["f", "o"]),
    longFlag: new Set(["append", "verbose", "portability", "quiet", "help", "version"]),
    longValue: new Set(["format", "output"]),
    positional: 0,
  },
  nohup: { shortValue: new Set(), longFlag: new Set(["help", "version"]), longValue: new Set(), positional: 0 },
  nice: {
    shortValue: new Set(["n"]),
    longFlag: new Set(["help", "version"]),
    longValue: new Set(["adjustment"]),
    positional: 0,
  },
  timeout: {
    shortValue: new Set(["k", "s"]),
    longFlag: new Set(["foreground", "preserve-status", "verbose", "help", "version"]),
    longValue: new Set(["kill-after", "signal"]),
    positional: 1,
  },
  setsid: {
    shortValue: new Set(),
    longFlag: new Set(["ctty", "fork", "wait", "help", "version"]),
    longValue: new Set(),
    positional: 0,
  },
  ionice: {
    shortValue: new Set(["c", "n", "p", "P", "u"]),
    longFlag: new Set(["ignore", "help", "version"]),
    longValue: new Set(["class", "classdata", "pid", "pgid", "uid"]),
    positional: 0,
  },
  stdbuf: {
    shortValue: new Set(["i", "o", "e"]),
    longFlag: new Set(["help", "version"]),
    longValue: new Set(["input", "output", "error"]),
    positional: 0,
  },
  xargs: {
    shortValue: new Set(["a", "d", "E", "I", "L", "n", "P", "s"]),
    optionalShortValue: new Set(["e", "i", "l"]),
    longFlag: new Set([
      "null",
      "open-tty",
      "interactive",
      "no-run-if-empty",
      "verbose",
      "exit",
      "show-limits",
      "help",
      "version",
    ]),
    longValue: new Set([
      "arg-file",
      "delimiter",
      "max-args",
      "max-procs",
      "max-chars",
      "process-slot-var",
    ]),
    longOptionalValue: new Set(["max-lines", "eof", "replace"]),
    positional: 0,
  },
};

interface ResolvedPrefix {
  tokens: string[];
  tokenMetadata: TokenMeta[];
  assignments: string[];
  chdirTargets: PathToken[];
  errors: string[];
}

interface PrefixState extends ResolvedPrefix {
  index: number;
  envRounds: number;
}

function decodeAnsiCEscape(command: string, start: number): { value: string; nextIndex: number } {
  const escape = command[start] ?? "";
  switch (escape) {
    case "a":
      return { value: "\x07", nextIndex: start + 1 };
    case "b":
      return { value: "\x08", nextIndex: start + 1 };
    case "e":
    case "E":
      return { value: "\x1b", nextIndex: start + 1 };
    case "f":
      return { value: "\x0c", nextIndex: start + 1 };
    case "n":
      return { value: "\n", nextIndex: start + 1 };
    case "r":
      return { value: "\r", nextIndex: start + 1 };
    case "t":
      return { value: "\t", nextIndex: start + 1 };
    case "v":
      return { value: "\x0b", nextIndex: start + 1 };
    case "\\":
      return { value: "\\", nextIndex: start + 1 };
    case "'":
      return { value: "'", nextIndex: start + 1 };
    case '"':
      return { value: '"', nextIndex: start + 1 };
    case "?":
      return { value: "?", nextIndex: start + 1 };
    case "x": {
      let cursor = start + 1;
      let digits = "";
      while (cursor < command.length && digits.length < 2 && /[0-9A-Fa-f]/.test(command[cursor] ?? "")) {
        digits += command[cursor] ?? "";
        cursor += 1;
      }
      if (digits.length > 0) {
        return { value: String.fromCharCode(Number.parseInt(digits, 16)), nextIndex: cursor };
      }
      return { value: "\\x", nextIndex: start + 1 };
    }
    case "u":
    case "U": {
      const maxDigits = escape === "u" ? 4 : 8;
      let cursor = start + 1;
      let digits = "";
      while (cursor < command.length && digits.length < maxDigits && /[0-9A-Fa-f]/.test(command[cursor] ?? "")) {
        digits += command[cursor] ?? "";
        cursor += 1;
      }
      if (digits.length > 0) {
        const codePoint = Number.parseInt(digits, 16);
        if (codePoint <= 0x10ffff) {
          return { value: String.fromCodePoint(codePoint), nextIndex: cursor };
        }
      }
      return { value: `\\${escape}`, nextIndex: start + 1 };
    }
    default:
      if (/[0-7]/.test(escape)) {
        let cursor = start;
        let digits = "";
        while (cursor < command.length && digits.length < 3 && /[0-7]/.test(command[cursor] ?? "")) {
          digits += command[cursor] ?? "";
          cursor += 1;
        }
        return { value: String.fromCharCode(Number.parseInt(digits, 8)), nextIndex: cursor };
      }
      return { value: `\\${escape}`, nextIndex: start + 1 };
  }
}

function readDollarParen(
  command: string,
  start: number,
): { nested: string; nextIndex: number; error?: string } {
  let cursor = start + 2;
  let depth = 1;
  let nested = "";
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  while (cursor < command.length) {
    const current = command[cursor] ?? "";
    if (quote === "'") {
      nested += current;
      cursor += 1;
      if (current === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (current === "\\" && cursor + 1 < command.length) {
        nested += current + (command[cursor + 1] ?? "");
        cursor += 2;
        continue;
      }
      if (current === "`") {
        const backtick = readBacktick(command, cursor);
        if (backtick.error !== undefined) {
          return { nested: "", nextIndex: backtick.nextIndex, error: backtick.error };
        }
        nested += command.slice(cursor, backtick.nextIndex);
        cursor = backtick.nextIndex;
        continue;
      }
      if (current === "$" && command[cursor + 1] === "(") {
        const inner = readDollarParen(command, cursor);
        if (inner.error !== undefined) {
          return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
        }
        nested += command.slice(cursor, inner.nextIndex);
        cursor = inner.nextIndex;
        continue;
      }
      nested += current;
      cursor += 1;
      if (current === '"') quote = null;
      continue;
    }
    if (current === "\\" && cursor + 1 < command.length) {
      nested += current + (command[cursor + 1] ?? "");
      cursor += 2;
      atWordStart = false;
      continue;
    }
    if (current === "'" || current === '"') {
      quote = current;
      nested += current;
      cursor += 1;
      atWordStart = false;
      continue;
    }
    if (current === "`") {
      const backtick = readBacktick(command, cursor);
      if (backtick.error !== undefined) {
        return { nested: "", nextIndex: backtick.nextIndex, error: backtick.error };
      }
      nested += command.slice(cursor, backtick.nextIndex);
      cursor = backtick.nextIndex;
      atWordStart = false;
      continue;
    }
    if (current === "$" && command[cursor + 1] === "(") {
      const inner = readDollarParen(command, cursor);
      if (inner.error !== undefined) {
        return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
      }
      nested += command.slice(cursor, inner.nextIndex);
      cursor = inner.nextIndex;
      atWordStart = false;
      continue;
    }
    if (current === "#" && atWordStart) {
      let end = cursor;
      while (end < command.length && command[end] !== "\n") end += 1;
      nested += command.slice(cursor, end);
      cursor = end;
      if (cursor < command.length) {
        nested += "\n";
        cursor += 1;
      }
      atWordStart = true;
      continue;
    }
    if (current === "(") {
      depth += 1;
      nested += current;
      cursor += 1;
      atWordStart = true;
      continue;
    }
    if (current === ")") {
      depth -= 1;
      cursor += 1;
      if (depth === 0) return { nested, nextIndex: cursor };
      nested += current;
      atWordStart = true;
      continue;
    }
    if (/\s/.test(current) || ";|&".includes(current)) {
      nested += current;
      cursor += 1;
      atWordStart = true;
      continue;
    }
    nested += current;
    cursor += 1;
    atWordStart = false;
  }
  return { nested, nextIndex: cursor, error: "unterminated command substitution" };
}

function readBacktick(
  command: string,
  start: number,
): { nested: string; nextIndex: number; error?: string } {
  let cursor = start + 1;
  let nested = "";
  while (cursor < command.length) {
    const current = command[cursor] ?? "";
    if (current === "`") return { nested, nextIndex: cursor + 1 };
    if (current === "\\" && cursor + 1 < command.length) {
      const escaped = command[cursor + 1] ?? "";
      if (escaped === "\n") {
        cursor += 2;
        continue;
      }
      if (escaped === "\r" && command[cursor + 2] === "\n") {
        cursor += 3;
        continue;
      }
      nested += escaped;
      cursor += 2;
      continue;
    }
    nested += current;
    cursor += 1;
  }
  return { nested, nextIndex: cursor, error: "unterminated backtick substitution" };
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

function readHeredocBody(
  command: string,
  start: number,
  delimiter: string,
  stripTabs: boolean,
): { body: string; nextIndex: number; error?: string } {
  let cursor = start;
  let body = "";
  while (cursor <= command.length) {
    let lineEnd = command.indexOf("\n", cursor);
    if (lineEnd === -1) lineEnd = command.length;
    let line = command.slice(cursor, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const candidate = stripTabs ? line.replace(/^\t+/, "") : line;
    const nextCursor = lineEnd < command.length ? lineEnd + 1 : lineEnd;
    if (candidate === delimiter) return { body, nextIndex: nextCursor };
    if (lineEnd === command.length) {
      return { body, nextIndex: cursor, error: `unterminated here-document (${delimiter})` };
    }
    body += command.slice(cursor, nextCursor);
    cursor = nextCursor;
  }
  return { body, nextIndex: cursor, error: `unterminated here-document (${delimiter})` };
}

function isDollarExpansionStart(character: string): boolean {
  return /[A-Za-z_{]/.test(character) || /[0-9@*#?$!-]/.test(character);
}

function readDollarExpansionEnd(command: string, start: number): number {
  const next = command[start + 1] ?? "";
  if (/[A-Za-z_]/.test(next)) {
    let cursor = start + 2;
    while (cursor < command.length && /[A-Za-z0-9_]/.test(command[cursor] ?? "")) cursor += 1;
    return cursor;
  }
  if (/[0-9@*#?$!-]/.test(next)) return start + 2;
  return start + 1;
}

function tokenize(command: string): TokenizedCommand {
  const segments: TokenizedSegment[] = [];
  let tokens: string[] = [];
  let tokenMetadata: TokenMeta[] = [];
  let token = "";
  let dynamicSpans: DynamicSpan[] = [];
  let expansionSpans: DynamicSpan[] = [];
  let hasToken = false;
  let tokenQuoted = false;
  let error: string | undefined;
  const pendingHeredocDelimiters: PendingHeredoc[] = [];
  let pendingHeredocOperator: { stripTabs: boolean } | null = null;
  const appendDynamic = (text: string): void => {
    const start = token.length;
    token += text;
    dynamicSpans.push({ start, end: token.length });
  };
  const appendDollarExpansion = (start: number): number => {
    if (command[start + 1] === "{") {
      for (const prefix of MODELED_EXPANSION_PREFIXES) {
        if (prefix !== "${PI_KIT_HOME}" && prefix !== "${HOME}") continue;
        if (command.startsWith(prefix, start)) {
          appendDynamic(prefix);
          return start + prefix.length;
        }
      }
      appendDynamic("$");
      return start + 1;
    }
    const end = readDollarExpansionEnd(command, start);
    appendDynamic(command.slice(start, end));
    return end;
  };
  const pushToken = (): void => {
    if (hasToken) {
      if (pendingHeredocOperator !== null) {
        pendingHeredocDelimiters.push({
          delimiter: token,
          stripTabs: pendingHeredocOperator.stripTabs,
          quoted: tokenQuoted,
        });
        pendingHeredocOperator = null;
      }
      tokens.push(token);
      tokenMetadata.push(
        dynamicSpans.length === 0 && expansionSpans.length === 0
          ? EMPTY_TOKEN_META
          : { dynamicSpans, expansionSpans },
      );
      token = "";
      dynamicSpans = [];
      expansionSpans = [];
      hasToken = false;
      tokenQuoted = false;
    }
  };
  const endSegment = (): void => {
    pushToken();
    if (tokens.length > 0) {
      segments.push({ tokens, tokenMetadata });
      tokens = [];
      tokenMetadata = [];
    }
  };
  const absorbExecutedSubstitution = (
    substitution: { nested: string; nextIndex: number; error?: string },
  ): void => {
    if (substitution.error !== undefined) {
      error ??= substitution.error;
      return;
    }
    const nestedResult = tokenize(substitution.nested);
    if (nestedResult.error !== undefined) error ??= nestedResult.error;
    for (const segment of nestedResult.segments) segments.push(segment);
  };
  const absorbSubstitution = (substitution: { nested: string; nextIndex: number; error?: string }): void => {
    if (substitution.error !== undefined) {
      error ??= substitution.error;
      return;
    }
    appendDynamic(COMMAND_SUBSTITUTION_MARKER);
    hasToken = true;
    absorbExecutedSubstitution(substitution);
  };
  const absorbHeredocBodySubstitutions = (body: string): void => {
    let cursor = 0;
    while (cursor < body.length) {
      const current = body[cursor] ?? "";
      if (current === "\\" && cursor + 1 < body.length) {
        cursor += 2;
        continue;
      }
      if (current === "`") {
        const substitution = readBacktick(body, cursor);
        absorbExecutedSubstitution(substitution);
        cursor = substitution.nextIndex;
        continue;
      }
      if (current === "$" && body[cursor + 1] === "(") {
        const substitution = readDollarParen(body, cursor);
        absorbExecutedSubstitution(substitution);
        cursor = substitution.nextIndex;
        continue;
      }
      cursor += 1;
    }
  };
  let index = 0;
  while (index < command.length) {
    const character = command[index] ?? "";
    if (character === "'") {
      hasToken = true;
      tokenQuoted = true;
      index += 1;
      let closed = false;
      while (index < command.length) {
        if (command[index] === "'") {
          closed = true;
          index += 1;
          break;
        }
        token += command[index] ?? "";
        index += 1;
      }
      if (!closed) error ??= "unterminated single quote";
      continue;
    }
    if (character === "$" && command[index + 1] === "'") {
      hasToken = true;
      tokenQuoted = true;
      index += 2;
      let closed = false;
      while (index < command.length) {
        const current = command[index] ?? "";
        if (current === "'") {
          closed = true;
          index += 1;
          break;
        }
        if (current === "\\" && index + 1 < command.length) {
          const decoded = decodeAnsiCEscape(command, index + 1);
          token += decoded.value;
          index = decoded.nextIndex;
          continue;
        }
        token += current;
        index += 1;
      }
      if (!closed) error ??= "unterminated ANSI-C quote";
      continue;
    }
    if (character === "$" && command[index + 1] === '"') {
      index += 1;
      continue;
    }
    if (character === '"') {
      hasToken = true;
      tokenQuoted = true;
      index += 1;
      let closed = false;
      while (index < command.length) {
        const next = command[index] ?? "";
        if (next === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (next === "\\" && index + 1 < command.length) {
          const escaped = command[index + 1] ?? "";
          if (escaped === "\n") {
            index += 2;
            continue;
          }
          if (escaped === "\r" && command[index + 2] === "\n") {
            index += 3;
            continue;
          }
          if (escaped === '"' || escaped === "\\" || escaped === "$" || escaped === "`") {
            token += escaped;
            index += 2;
            continue;
          }
        }
        if (next === "`") {
          const substitution = readBacktick(command, index);
          absorbSubstitution(substitution);
          index = substitution.nextIndex;
          continue;
        }
        if (next === "$" && command[index + 1] === "(") {
          const substitution = readDollarParen(command, index);
          absorbSubstitution(substitution);
          index = substitution.nextIndex;
          continue;
        }
        if (next === "$" && isDollarExpansionStart(command[index + 1] ?? "")) {
          index = appendDollarExpansion(index);
          continue;
        }
        token += next;
        index += 1;
      }
      if (!closed) error ??= "unterminated double quote";
      continue;
    }
    if (character === "\\" && index + 1 < command.length) {
      const escaped = command[index + 1] ?? "";
      if (escaped === "\n") {
        index += 2;
        continue;
      }
      if (escaped === "\r" && command[index + 2] === "\n") {
        index += 3;
        continue;
      }
      token += escaped;
      hasToken = true;
      tokenQuoted = true;
      index += 2;
      continue;
    }
    if (character === "`") {
      const substitution = readBacktick(command, index);
      absorbSubstitution(substitution);
      index = substitution.nextIndex;
      continue;
    }
    if (character === "$" && command[index + 1] === "(") {
      const substitution = readDollarParen(command, index);
      absorbSubstitution(substitution);
      index = substitution.nextIndex;
      continue;
    }
    if (character === "$" && isDollarExpansionStart(command[index + 1] ?? "")) {
      hasToken = true;
      index = appendDollarExpansion(index);
      continue;
    }
    if (character === "#" && !hasToken) {
      index += 1;
      while (index < command.length && command[index] !== "\n") index += 1;
      continue;
    }
    if (character === ">" || character === "<") {
      let descriptor = "";
      if (hasToken && /^\d+$/.test(token)) {
        descriptor = token;
        token = "";
        dynamicSpans = [];
        expansionSpans = [];
        hasToken = false;
      } else {
        pushToken();
      }
      let operator = character;
      index += 1;
      const next = command[index] ?? "";
      if (character === ">" && (next === ">" || next === "|" || next === "&")) {
        operator += next;
        index += 1;
      } else if (character === "<") {
        if (next === "<") {
          operator += next;
          index += 1;
          const hereDocNext = command[index] ?? "";
          if (hereDocNext === "-" || hereDocNext === "<") {
            operator += hereDocNext;
            index += 1;
          }
        } else if (next === "&" || next === ">") {
          operator += next;
          index += 1;
        }
      }
      tokens.push(`${descriptor}${operator}`);
      tokenMetadata.push(EMPTY_TOKEN_META);
      if (operator === "<<" || operator === "<<-") {
        pendingHeredocOperator = { stripTabs: operator === "<<-" };
      }
      continue;
    }
    if (character === "&" && command[index + 1] === ">") {
      pushToken();
      let operator = "&>";
      index += 2;
      if (command[index] === ">") {
        operator = "&>>";
        index += 1;
      }
      tokens.push(operator);
      tokenMetadata.push(EMPTY_TOKEN_META);
      continue;
    }
    if (character === "\n") {
      endSegment();
      if (pendingHeredocOperator !== null) {
        error ??= "missing here-document delimiter";
        pendingHeredocOperator = null;
      }
      index += 1;
      for (const heredoc of pendingHeredocDelimiters) {
        const skipped = readHeredocBody(command, index, heredoc.delimiter, heredoc.stripTabs);
        index = skipped.nextIndex;
        if (skipped.error !== undefined) {
          error ??= skipped.error;
          break;
        }
        if (!heredoc.quoted) absorbHeredocBodySubstitutions(skipped.body);
      }
      pendingHeredocDelimiters.length = 0;
      continue;
    }
    if (";|&()".includes(character)) {
      endSegment();
      index += 1;
      continue;
    }
    if (/\s/.test(character)) {
      pushToken();
      index += 1;
      continue;
    }
    if (SHELL_GLOB_CHARS.has(character)) {
      expansionSpans.push({ start: token.length, end: token.length + 1 });
    }
    token += character;
    hasToken = true;
    index += 1;
  }
  endSegment();
  return error === undefined ? { segments } : { segments, error };
}

function commandName(token: string): string {
  const normalized = token.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.toLowerCase();
}

function wrapperOptionCandidateIndices(spec: WrapperSpec, tokens: string[], start: number): number[] | null {
  const completed = new Set<number>();
  let frontier = new Set<number>([start]);
  let processed = 0;
  while (frontier.size > 0) {
    const nextFrontier = new Set<number>();
    for (const index of frontier) {
      processed += 1;
      if (processed > MAX_PREFIX_CANDIDATES * 2) return null;
      if (index >= tokens.length) {
        completed.add(index);
        continue;
      }
      const token = tokens[index] ?? "";
      if (token === "--") {
        completed.add(index + 1);
        continue;
      }
      if (!token.startsWith("-") || token === "-") {
        completed.add(index);
        continue;
      }
      if (token.startsWith("--")) {
        if (token.includes("=")) {
          nextFrontier.add(index + 1);
          continue;
        }
        const option = token.slice(2);
        const kindFor = (name: string): "flag" | "optional" | "required" | undefined => {
          if (spec.longFlag.has(name)) return "flag";
          if (spec.longOptionalValue?.has(name)) return "optional";
          if (spec.longValue.has(name)) return "required";
          return undefined;
        };
        let resolvedKind = kindFor(option);
        if (resolvedKind === undefined) {
          const known = [
            ...spec.longFlag,
            ...spec.longValue,
            ...(spec.longOptionalValue ?? []),
          ];
          const matches = known.filter((name) => name.startsWith(option));
          if (matches.length === 1) resolvedKind = kindFor(matches[0] ?? "");
        }
        if (resolvedKind === "flag" || resolvedKind === "optional") {
          nextFrontier.add(index + 1);
          continue;
        }
        if (resolvedKind === "required") {
          nextFrontier.add(index + 2);
          continue;
        }
        nextFrontier.add(index + 1);
        nextFrontier.add(index + 2);
        continue;
      }
      let cursor = 1;
      let consumesNext = false;
      let tokenConsumed = false;
      while (cursor < token.length) {
        const option = token[cursor] ?? "";
        if (spec.shortValue.has(option)) {
          if (cursor + 1 < token.length) {
            tokenConsumed = true;
          } else {
            consumesNext = true;
            tokenConsumed = true;
          }
          break;
        }
        if (spec.optionalShortValue?.has(option)) {
          tokenConsumed = true;
          break;
        }
        cursor += 1;
      }
      if (!tokenConsumed) nextFrontier.add(index + 1);
      else nextFrontier.add(index + (consumesNext ? 2 : 1));
    }
    frontier = nextFrontier;
  }
  const results = new Set<number>();
  for (const completedIndex of completed) {
    let index = completedIndex;
    for (let positional = 0; positional < spec.positional && index < tokens.length; positional += 1) {
      if (tokens[index] === "--") {
        index += 1;
      }
      index += 1;
    }
    results.add(index);
  }
  if (results.size > MAX_PREFIX_CANDIDATES) return null;
  return [...results];
}

function decodeEnvSplitEscape(escape: string): string | undefined {
  switch (escape) {
    case "_":
      return " ";
    case "n":
      return "\n";
    case "t":
      return "\t";
    case "v":
      return "\x0b";
    case "f":
      return "\x0c";
    case "r":
      return "\r";
    case "\\":
      return "\\";
    case "'":
      return "'";
    case '"':
      return '"';
    case "#":
      return "#";
    case "$":
      return "$";
    default:
      return undefined;
  }
}

function splitEnvSplitString(input: string): { tokens: string[]; error?: string } {
  const tokens: string[] = [];
  let token = "";
  let hasToken = false;
  let index = 0;
  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  while (index < input.length) {
    const character = input[index] ?? "";
    if (/\s/.test(character)) {
      pushToken();
      index += 1;
      continue;
    }
    if (character === "#" && !hasToken) break;
    if (character === "'") {
      hasToken = true;
      index += 1;
      let closed = false;
      while (index < input.length) {
        const current = input[index] ?? "";
        if (current === "'") {
          closed = true;
          index += 1;
          break;
        }
        if (current === "\\") {
          const escaped = input[index + 1];
          if (escaped === "'") {
            token += "'";
            index += 2;
            continue;
          }
          if (escaped === "\\") {
            token += "\\";
            index += 2;
            continue;
          }
          token += "\\";
          index += 1;
          continue;
        }
        token += current;
        index += 1;
      }
      if (!closed) return { tokens: [], error: "unterminated single quote" };
      continue;
    }
    if (character === '"') {
      hasToken = true;
      index += 1;
      let closed = false;
      while (index < input.length) {
        const current = input[index] ?? "";
        if (current === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (current === "\\") {
          const escape = input[index + 1];
          if (escape === "c") return { tokens: [], error: "\\c is not allowed in double quotes" };
          if (escape === undefined) return { tokens: [], error: "dangling backslash" };
          const decoded = decodeEnvSplitEscape(escape);
          if (decoded === undefined) return { tokens: [], error: `invalid escape \\${escape}` };
          token += decoded;
          index += 2;
          continue;
        }
        if (current === "$" && input[index + 1] === "{") {
          return { tokens: [], error: "unsupported dynamic env split-string expansion" };
        }
        token += current;
        index += 1;
      }
      if (!closed) return { tokens: [], error: "unterminated double quote" };
      continue;
    }
    if (character === "\\") {
      const escape = input[index + 1];
      if (escape === undefined) return { tokens: [], error: "dangling backslash" };
      if (escape === "c") {
        index = input.length;
        continue;
      }
      if (escape === "_") {
        pushToken();
        index += 2;
        continue;
      }
      const decoded = decodeEnvSplitEscape(escape);
      if (decoded === undefined) return { tokens: [], error: `invalid escape \\${escape}` };
      token += decoded;
      hasToken = true;
      index += 2;
      continue;
    }
    if (character === "$" && input[index + 1] === "{") {
      return { tokens: [], error: "unsupported dynamic env split-string expansion" };
    }
    token += character;
    hasToken = true;
    index += 1;
  }
  pushToken();
  return { tokens };
}

function resolveEnvLongOption(
  name: string,
): { option: string; kind: EnvLongOptionKind } | { error: string } {
  if (Object.hasOwn(ENV_LONG_OPTIONS, name)) {
    const kind = ENV_LONG_OPTIONS[name];
    if (kind !== undefined) return { option: name, kind };
  }
  const matches = Object.keys(ENV_LONG_OPTIONS).filter((option) => option.startsWith(name));
  if (matches.length === 1) {
    const option = matches[0] ?? "";
    const kind = ENV_LONG_OPTIONS[option];
    if (kind !== undefined) return { option, kind };
  }
  if (matches.length > 1) {
    return { error: `ambiguous env option --${name}` };
  }
  return { error: `unsupported env option --${name}` };
}

interface ParsedEnvPrefix {
  commandTokens: string[];
  commandMetadata: TokenMeta[];
  assignments: string[];
  chdirTargets?: PathToken[];
  errors: string[];
}

function parseEnvPrefix(tokens: string[], tokenMetadata: TokenMeta[], start: number): ParsedEnvPrefix {
  let stream = tokens.slice(start);
  let metaStream = tokenMetadata.slice(start);
  let index = 0;
  const assignments: string[] = [];
  const chdirTargets: PathToken[] = [];
  const errors: string[] = [];
  let expansions = 0;
  const expandSplit = (value: string, sourceMeta: TokenMeta, consumed: number): boolean => {
    expansions += 1;
    if (expansions > MAX_ENV_SPLIT_EXPANSIONS) {
      errors.push("env split-string recursion limit exceeded");
      return false;
    }
    const split = splitEnvSplitString(value);
    if (split.error !== undefined) {
      errors.push(`invalid env split-string (${split.error})`);
      return false;
    }
    const splitMetadata = split.tokens.map((splitToken) => {
      const hasDynamic = sourceMeta.dynamicSpans.length > 0;
      const hasExpansion = sourceMeta.expansionSpans.length > 0;
      if (!hasDynamic && !hasExpansion) return EMPTY_TOKEN_META;
      if (split.tokens.length === 1 && splitToken === value) return sourceMeta;
      return {
        dynamicSpans: hasDynamic ? [{ start: 0, end: splitToken.length }] : [],
        expansionSpans: hasExpansion ? [{ start: 0, end: splitToken.length }] : [],
      };
    });
    stream = [...stream.slice(0, index), ...split.tokens, ...stream.slice(index + consumed)];
    metaStream = [...metaStream.slice(0, index), ...splitMetadata, ...metaStream.slice(index + consumed)];
    return true;
  };
  let optionsEnded = false;
  while (index < stream.length) {
    const token = stream[index] ?? "";
    const tokenMeta = metaStream[index] ?? EMPTY_TOKEN_META;
    if (optionsEnded) {
      if (ASSIGNMENT_PATTERN.test(token)) {
        assignments.push(token);
        index += 1;
        continue;
      }
      if (token.includes("=")) {
        errors.push(`unsupported env assignment token "${token}"`);
        return { commandTokens: [], commandMetadata: [], assignments, errors };
      }
      break;
    }
    if (token === "--") {
      optionsEnded = true;
      index += 1;
      continue;
    }
    if (token === "-") {
      index += 1;
      continue;
    }
    if (ASSIGNMENT_PATTERN.test(token)) {
      assignments.push(token);
      index += 1;
      continue;
    }
    if (token.includes("=") && !token.startsWith("-")) {
      errors.push(`unsupported env assignment token "${token}"`);
      return { commandTokens: [], commandMetadata: [], assignments, errors };
    }
    if (!token.startsWith("-")) break;
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equalsIndex = body.indexOf("=");
      const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
      const hasInlineValue = equalsIndex !== -1;
      const inlineValue = hasInlineValue ? body.slice(equalsIndex + 1) : undefined;
      const resolved = resolveEnvLongOption(name);
      if ("error" in resolved) {
        errors.push(resolved.error);
        return { commandTokens: [], commandMetadata: [], assignments, errors };
      }
      const { option, kind } = resolved;
      if (kind === "required") {
        if (hasInlineValue) {
          if (option === "split-string") {
            const valueStart = 2 + equalsIndex + 1;
            const sourceMeta = sliceMeta(tokenMeta, valueStart, token.length);
            if (!expandSplit(inlineValue ?? "", sourceMeta, 1)) {
              return { commandTokens: [], commandMetadata: [], assignments, errors };
            }
            continue;
          }
          if (option === "chdir") {
            const valueStart = 2 + equalsIndex + 1;
            chdirTargets.push({
              value: inlineValue ?? "",
              meta: sliceMeta(tokenMeta, valueStart, token.length),
            });
          }
          index += 1;
          continue;
        }
        const value = stream[index + 1];
        if (value === undefined) {
          errors.push(`env option --${option} requires a value`);
          return { commandTokens: [], commandMetadata: [], assignments, errors };
        }
        if (option === "split-string") {
          const sourceMeta = metaStream[index + 1] ?? EMPTY_TOKEN_META;
          if (!expandSplit(value, sourceMeta, 2)) {
            return { commandTokens: [], commandMetadata: [], assignments, errors };
          }
          continue;
        }
        if (option === "chdir") {
          chdirTargets.push({ value, meta: metaStream[index + 1] ?? EMPTY_TOKEN_META });
        }
        index += 2;
        continue;
      }
      if (kind === "optional") {
        index += 1;
        continue;
      }
      if (hasInlineValue) {
        errors.push(`env option --${option} does not take a value`);
        return { commandTokens: [], commandMetadata: [], assignments, errors };
      }
      index += 1;
      continue;
    }
    let cursor = 1;
    let advanced = false;
    while (cursor < token.length) {
      const option = token[cursor] ?? "";
      if (option === "a" || option === "u" || option === "C" || option === "S") {
        let value: string;
        let sourceMeta: TokenMeta;
        let consumed: number;
        if (cursor + 1 < token.length) {
          value = token.slice(cursor + 1);
          sourceMeta = sliceMeta(tokenMeta, cursor + 1, token.length);
          consumed = 1;
        } else {
          const nextValue = stream[index + 1];
          if (nextValue === undefined) {
            errors.push(`env option -${option} requires a value`);
            return { commandTokens: [], commandMetadata: [], assignments, errors };
          }
          value = nextValue;
          sourceMeta = metaStream[index + 1] ?? EMPTY_TOKEN_META;
          consumed = 2;
        }
        if (option === "S") {
          if (!expandSplit(value, sourceMeta, consumed)) {
            return { commandTokens: [], commandMetadata: [], assignments, errors };
          }
          advanced = true;
          break;
        }
        if (option === "C") {
          chdirTargets.push({ value, meta: sourceMeta });
        }
        index += consumed;
        advanced = true;
        break;
      }
      if (!ENV_SHORT_FLAGS.has(option)) {
        errors.push(`unsupported env option -${option}`);
        return { commandTokens: [], commandMetadata: [], assignments, errors };
      }
      cursor += 1;
    }
    if (!advanced) index += 1;
  }
  return {
    commandTokens: stream.slice(index),
    commandMetadata: metaStream.slice(index),
    assignments,
    chdirTargets,
    errors,
  };
}

function resolvePrefixes(
  rawTokens: string[],
  rawMetadata: TokenMeta[] = rawTokens.map(() => EMPTY_TOKEN_META),
): ResolvedPrefix[] {
  const results: ResolvedPrefix[] = [];
  const queue: PrefixState[] = [
    {
      tokens: rawTokens,
      tokenMetadata: rawMetadata,
      index: 0,
      assignments: [],
      chdirTargets: [],
      errors: [],
      envRounds: 0,
    },
  ];
  const seen = new Set<string>();
  let processed = 0;
  while (queue.length > 0) {
    const state = queue.pop();
    if (state === undefined) break;
    processed += 1;
    if (processed > MAX_PREFIX_STATES) {
      return [{
        tokens: [],
        tokenMetadata: [],
        assignments: [],
        chdirTargets: [],
        errors: ["ambiguous prefix options exceed guard limit"],
      }];
    }
    const key = JSON.stringify([
      state.tokens,
      state.tokenMetadata,
      state.index,
      state.assignments,
      state.chdirTargets,
      state.errors,
      state.envRounds,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    let tokens = state.tokens;
    let tokenMetadata = state.tokenMetadata;
    let index = state.index;
    let envRounds = state.envRounds;
    const assignments = [...state.assignments];
    const chdirTargets = [...state.chdirTargets];
    const errors = [...state.errors];
    let handled = false;
    while (index < tokens.length) {
      const token = tokens[index] ?? "";
      if (ASSIGNMENT_PATTERN.test(token)) {
        assignments.push(token);
        index += 1;
        continue;
      }
      const name = commandName(token);
      if (name === "env") {
        envRounds += 1;
        if (envRounds > MAX_ENV_SPLIT_EXPANSIONS) {
          results.push({
            tokens: [],
            tokenMetadata: [],
            assignments,
            chdirTargets,
            errors: [...errors, "env recursion limit exceeded"],
          });
          handled = true;
          break;
        }
        const envPrefix = parseEnvPrefix(tokens, tokenMetadata, index + 1);
        assignments.push(...envPrefix.assignments);
        chdirTargets.push(...(envPrefix.chdirTargets ?? []));
        errors.push(...envPrefix.errors);
        if (errors.length > 0) {
          results.push({ tokens: [], tokenMetadata: [], assignments, chdirTargets, errors });
          handled = true;
          break;
        }
        tokens = envPrefix.commandTokens;
        tokenMetadata = envPrefix.commandMetadata;
        index = 0;
        continue;
      }
      const spec = WRAPPER_SPECS[name];
      if (spec !== undefined) {
        const nextIndices = wrapperOptionCandidateIndices(spec, tokens, index + 1);
        if (nextIndices === null) {
          results.push({
            tokens: [],
            tokenMetadata: [],
            assignments,
            chdirTargets,
            errors: [...errors, "ambiguous wrapper options exceed guard limit"],
          });
          handled = true;
          break;
        }
        for (const nextIndex of nextIndices) {
          if (nextIndex >= tokens.length) {
            results.push({
              tokens: tokens.slice(index),
              tokenMetadata: tokenMetadata.slice(index),
              assignments: [...assignments],
              chdirTargets: [...chdirTargets],
              errors: [...errors],
            });
          } else {
            queue.push({
              tokens,
              tokenMetadata,
              index: nextIndex,
              assignments: [...assignments],
              chdirTargets: [...chdirTargets],
              errors: [...errors],
              envRounds,
            });
          }
        }
        handled = true;
        break;
      }
      break;
    }
    if (!handled) {
      results.push({
        tokens: tokens.slice(index),
        tokenMetadata: tokenMetadata.slice(index),
        assignments,
        chdirTargets,
        errors,
      });
    }
  }
  if (results.length === 0) {
    return [{ tokens: rawTokens, tokenMetadata: rawMetadata, assignments: [], chdirTargets: [], errors: [] }];
  }
  return results;
}

function findSubcommand(tokens: string[], optionsWithValue: Set<string>): string | undefined {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "--") {
      index += 1;
      break;
    }
    if (optionsWithValue.has(token)) {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = tokens[index];
  return subcommand === undefined ? undefined : subcommand.toLowerCase();
}

function blocked(message: string): BashGuardVerdict {
  return { blocked: true, reason: message };
}

function assignmentVariableName(token: string): string | undefined {
  if (!ASSIGNMENT_PATTERN.test(token)) return undefined;
  const equalsIndex = token.indexOf("=");
  return equalsIndex <= 0 ? undefined : token.slice(0, equalsIndex);
}

interface PathToken {
  value: string;
  meta: TokenMeta;
}

interface GuardedWriteContext {
  home: string;
  workspace: string;
  sectionBudgets: MemoryContextSectionBudgets;
}

interface ExpandedShellPath {
  normalized: string;
  unsupported: boolean;
}

function expandShellPathToken(value: string, meta: TokenMeta, home: string): ExpandedShellPath {
  const userHome = process.env.HOME ?? homedir();
  if (value.includes(COMMAND_SUBSTITUTION_MARKER)) {
    return { normalized: value, unsupported: true };
  }
  if (value.startsWith("~") && value !== "~" && !value.startsWith("~/")) {
    return { normalized: value, unsupported: true };
  }
  if (meta.dynamicSpans.length === 0) {
    return { normalized: value, unsupported: false };
  }
  let modeledSpan: DynamicSpan | undefined;
  let modeledPrefix: ModeledExpansionPrefix | undefined;
  for (const span of meta.dynamicSpans) {
    if (span.start !== 0) continue;
    const text = value.slice(span.start, span.end);
    if (!MODELED_EXPANSION_PREFIXES.includes(text as ModeledExpansionPrefix)) continue;
    if (span.end !== value.length && value[span.end] !== "/") continue;
    modeledSpan = span;
    modeledPrefix = text as ModeledExpansionPrefix;
    break;
  }
  if (modeledSpan === undefined || modeledPrefix === undefined) {
    return { normalized: value, unsupported: true };
  }
  for (const span of meta.dynamicSpans) {
    if (span !== modeledSpan) return { normalized: value, unsupported: true };
  }
  const remainder = value.slice(modeledSpan.end);
  if (modeledPrefix === "${PI_KIT_HOME}" && remainder === "/") {
    return { normalized: home, unsupported: false };
  }
  const replacement = modeledPrefix === "$PI_KIT_HOME" || modeledPrefix === "${PI_KIT_HOME}"
    ? home
    : userHome;
  return { normalized: `${replacement}${remainder}`, unsupported: false };
}

function writeDestinationExpansionVerdict(
  token: PathToken,
  mode: BashGuardMode,
  source: string,
): BashGuardVerdict | null {
  if (token.value.length === 0 || token.meta.expansionSpans.length === 0) return null;
  const guard = mode === "orchestrator" ? "orchestrator guard (memory guard)" : `${mode} guard`;
  return blocked(
    `Blocked by the pi-kit ${guard}: ${source} destination "${token.value}" uses an unquoted glob or brace expansion`,
  );
}

const MAX_DEVELOPER_WORKSPACES = 16;
const CWD_PUSH_COMMAND = ["push", "d"].join("");
const CWD_POP_COMMAND = ["pop", "d"].join("");

function resolveProtectedRuntimeRoots(home: string): string[] | null {
  const roots = new Set<string>();
  const userHome = process.env.HOME ?? homedir();
  for (const root of [home, join(userHome, ".pi-kit")]) {
    const resolved = resolveGuardedPath(".", root);
    if (resolved === null) return null;
    roots.add(resolved);
  }
  return [...roots];
}

function pathInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

interface DeveloperPathResolution {
  target?: string;
  verdict?: BashGuardVerdict;
}

function developerPathVerdict(
  token: PathToken,
  context: GuardedWriteContext,
  source: string,
): DeveloperPathResolution {
  const expansionVerdict = writeDestinationExpansionVerdict(token, "developer", source);
  if (expansionVerdict !== null) return { verdict: expansionVerdict };
  if (token.value.startsWith("~") && token.value !== "~" && !token.value.startsWith("~/")) {
    return {
      verdict: blocked(
        `Blocked by the pi-kit developer guard: ${source} target "${token.value}" uses an unsupported tilde expansion`,
      ),
    };
  }
  const expanded = expandShellPathToken(token.value, token.meta, context.home);
  if (expanded.unsupported) {
    return {
      verdict: blocked(
        `Blocked by the pi-kit developer guard: ${source} target "${token.value}" uses an unsupported dynamic expansion`,
      ),
    };
  }
  const roots = resolveProtectedRuntimeRoots(context.home);
  if (roots === null) {
    return {
      verdict: blocked(
        `Blocked by the pi-kit developer guard: ${source} target "${token.value}" fails closed because protected runtime directory resolution exceeds the maximum symlink expansion depth`,
      ),
    };
  }
  const target = resolveGuardedPath(expanded.normalized, context.workspace);
  if (target === null) {
    return {
      verdict: blocked(
        `Blocked by the pi-kit developer guard: ${source} target "${token.value}" fails closed because path resolution exceeds the maximum symlink expansion depth`,
      ),
    };
  }
  for (const root of roots) {
    if (!pathInsideRoot(target, root)) continue;
    return {
      verdict: blocked(
        `Blocked by the pi-kit developer guard: ${source} targets protected runtime path "${target}" under ${root}; cwd changes and writes under the protected runtime directory are not allowed`,
      ),
    };
  }
  return { target };
}

function developerGuardedWriteVerdict(
  token: PathToken,
  context: GuardedWriteContext,
  source: string,
): BashGuardVerdict | null {
  if (token.value.length === 0 || token.value.startsWith("-")) return null;
  return developerPathVerdict(token, context, source).verdict ?? null;
}

interface ParsedCwdTarget {
  target?: PathToken;
  error?: string;
}

function parseCwdTarget(
  name: string,
  args: string[],
  argMetadata: TokenMeta[],
): ParsedCwdTarget {
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      if ((name === "cd" || name === CWD_PUSH_COMMAND) && /^-[LPe@]+$/.test(arg)) continue;
      return { error: `option "${arg}" is not modeled for cwd tracking` };
    }
    if (arg === "-") return { error: "the previous-directory operand is not modeled for cwd tracking" };
    if (index + 1 < args.length) return { error: "multiple directory operands are not modeled for cwd tracking" };
    return { target: { value: arg, meta: argMetadata[index] ?? EMPTY_TOKEN_META } };
  }
  if (name === CWD_PUSH_COMMAND) {
    return { error: `${name} without a directory operand is not modeled for cwd tracking` };
  }
  return {};
}

interface DeveloperCwdUpdate {
  workspaces: string[];
  verdict?: BashGuardVerdict;
}

function developerCwdUpdate(
  rawTokens: string[],
  rawMetadata: TokenMeta[],
  workspaces: string[],
  context: GuardedWriteContext,
): DeveloperCwdUpdate {
  let nextWorkspaces = [...workspaces];
  let sawCwdCommand = false;
  for (const prefix of resolvePrefixes(rawTokens, rawMetadata)) {
    if (prefix.errors.length > 0) continue;
    const tokens = prefix.tokens;
    if (tokens.length === 0) continue;
    const name = commandName(tokens[0] ?? "");
    if (name !== "cd" && name !== CWD_PUSH_COMMAND && name !== CWD_POP_COMMAND) continue;
    sawCwdCommand = true;
    if (name === CWD_POP_COMMAND) {
      return {
        workspaces,
        verdict: blocked(
          `Blocked by the pi-kit developer guard: ${name} is not modeled for cwd tracking`,
        ),
      };
    }
    let cwdWorkspaces = [...workspaces];
    for (const chdirTarget of prefix.chdirTargets) {
      const resolvedSet = new Set<string>();
      for (const workspace of cwdWorkspaces) {
        const resolved = developerPathVerdict(chdirTarget, { ...context, workspace }, "env --chdir");
        if (resolved.verdict !== undefined) return { workspaces, verdict: resolved.verdict };
        if (resolved.target !== undefined) resolvedSet.add(resolved.target);
      }
      cwdWorkspaces = [...resolvedSet];
    }
    const parsed = parseCwdTarget(name, tokens.slice(1), prefix.tokenMetadata.slice(1));
    if (parsed.error !== undefined) {
      return {
        workspaces,
        verdict: blocked(`Blocked by the pi-kit developer guard: ${name} ${parsed.error}`),
      };
    }
    const target = parsed.target ?? {
      value: process.env.HOME ?? homedir(),
      meta: EMPTY_TOKEN_META,
    };
    for (const workspace of cwdWorkspaces) {
      const resolved = developerPathVerdict(target, { ...context, workspace }, name);
      if (resolved.verdict !== undefined) return { workspaces, verdict: resolved.verdict };
      if (resolved.target !== undefined) nextWorkspaces.push(resolved.target);
    }
  }
  if (!sawCwdCommand) return { workspaces };
  const unique = [...new Set(nextWorkspaces)];
  if (unique.length > MAX_DEVELOPER_WORKSPACES) {
    return {
      workspaces,
      verdict: blocked("Blocked by the pi-kit developer guard: cwd tracking exceeds the guard limit"),
    };
  }
  return { workspaces: unique };
}

function guardedWriteVerdictForMode(
  mode: BashGuardMode,
  token: PathToken,
  context: GuardedWriteContext,
  source: string,
): BashGuardVerdict | null {
  if (mode === "developer") return developerGuardedWriteVerdict(token, context, source);
  return guardedBashWriteVerdict(token, context, source);
}

function guardedBashWriteVerdict(
  token: PathToken,
  context: GuardedWriteContext,
  source: string,
): BashGuardVerdict | null {
  if (token.value.length === 0) return null;
  if (!token.value.startsWith("-")) {
    const expansionVerdict = writeDestinationExpansionVerdict(token, "orchestrator", source);
    if (expansionVerdict !== null) return expansionVerdict;
  }
  if (token.value.startsWith("-")) return null;
  const expanded = expandShellPathToken(token.value, token.meta, context.home);
  if (expanded.unsupported) {
    return blocked(
      `Blocked by the pi-kit orchestrator guard: ${source} target "${token.value}" uses an unsupported dynamic expansion`,
    );
  }
  const match = matchGuardedMemoryPath(expanded.normalized, context.home, context.sectionBudgets);
  if (match === null) return null;
  return blocked(
    `Blocked by the pi-kit memory guard: ${source} writes guarded memory file ${match.relativePath} (cap ${match.cap} chars); use write/edit so content length is checked, move detail to memory/wiki/<page>.md, and mark superseded content`,
  );
}

function redirectionOperatorName(token: string): string {
  return token.replace(/^(?:\d+|\{[^}]+\})/, "");
}

function redirectionOperatorKind(token: string): "input" | "output" | null {
  const operator = redirectionOperatorName(token);
  if (
    operator === ">"
    || operator === ">>"
    || operator === ">|"
    || operator === ">&"
    || operator === "&>"
    || operator === "&>>"
    || operator === "<>"
  ) {
    return "output";
  }
  if (
    operator === "<"
    || operator === "<&"
    || operator === "<<"
    || operator === "<<-"
    || operator === "<<<"
  ) {
    return "input";
  }
  return null;
}

function safeReviewerRedirection(operatorToken: string, target: string | undefined): boolean {
  if (target === undefined) return false;
  const operator = redirectionOperatorName(operatorToken);
  if (operator === ">&") {
    return target === "/dev/null" || target === "-" || /^\d+$/.test(target);
  }
  if (
    operator === ">"
    || operator === ">>"
    || operator === ">|"
    || operator === "&>"
    || operator === "&>>"
  ) {
    return target === "/dev/null";
  }
  return false;
}

function redirectionTargets(tokens: string[], tokenMetadata: TokenMeta[]): PathToken[] {
  const targets: PathToken[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const kind = redirectionOperatorKind(tokens[index] ?? "");
    if (kind === null) continue;
    const target = tokens[index + 1];
    if (target === undefined) continue;
    if (redirectionOperatorKind(target) !== null) continue;
    const meta = tokenMetadata[index + 1] ?? EMPTY_TOKEN_META;
    index += 1;
    if (kind === "output") targets.push({ value: target, meta });
  }
  return targets;
}

interface CopyMoveOperands {
  sources: PathToken[];
  destination?: PathToken;
  targetDirectory: boolean;
  error?: string;
}

function resolveGuardedLongOption(
  name: string,
  options: Readonly<Record<string, GuardedLongOptionKind>>,
): { option: string; kind: GuardedLongOptionKind } | { error: string } {
  if (Object.hasOwn(options, name)) {
    const kind = options[name];
    if (kind !== undefined) return { option: name, kind };
  }
  const matches = Object.keys(options).filter((option) => option.startsWith(name));
  if (matches.length === 1) {
    const option = matches[0] ?? "";
    const kind = options[option];
    if (kind !== undefined) return { option, kind };
  }
  if (matches.length > 1) return { error: `ambiguous long option --${name}` };
  return { error: `unsupported long option --${name}` };
}

function parseCopyMoveOperands(
  args: string[],
  tokenMetadata: TokenMeta[],
  longOptions: Readonly<Record<string, GuardedLongOptionKind>>,
): CopyMoveOperands {
  const tokenAt = (index: number): PathToken => ({
    value: args[index] ?? "",
    meta: tokenMetadata[index] ?? EMPTY_TOKEN_META,
  });
  const operands: PathToken[] = [];
  let targetDirectory: PathToken | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = tokenAt(index);
    const arg = token.value;
    if (arg === "--") {
      for (let rest = index + 1; rest < args.length; rest += 1) operands.push(tokenAt(rest));
      break;
    }
    if (arg.startsWith("--")) {
      const equalsIndex = arg.indexOf("=");
      const name = equalsIndex === -1 ? arg.slice(2) : arg.slice(2, equalsIndex);
      const resolved = resolveGuardedLongOption(name, longOptions);
      if ("error" in resolved) {
        return { sources: [], targetDirectory: false, error: resolved.error };
      }
      if (resolved.option === "exchange") {
        return {
          sources: [],
          targetDirectory: false,
          error: "option --exchange is not allowed because it swaps source and destination",
        };
      }
      if (resolved.option === "target-directory") {
        if (equalsIndex !== -1) {
          const start = equalsIndex + 1;
          targetDirectory = { value: arg.slice(start), meta: sliceMeta(token.meta, start, arg.length) };
        } else if (index + 1 < args.length) {
          targetDirectory = tokenAt(index + 1);
          index += 1;
        }
        continue;
      }
      if (resolved.kind === "required" && equalsIndex === -1) index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      let cursor = 1;
      while (cursor < arg.length) {
        const flag = arg[cursor] ?? "";
        if (flag === "t") {
          if (cursor + 1 < arg.length) {
            targetDirectory = { value: arg.slice(cursor + 1), meta: sliceMeta(token.meta, cursor + 1, arg.length) };
          } else if (index + 1 < args.length) {
            targetDirectory = tokenAt(index + 1);
            index += 1;
          }
          break;
        }
        if (flag === "S") {
          if (cursor + 1 >= arg.length) index += 1;
          break;
        }
        cursor += 1;
      }
      continue;
    }
    operands.push(token);
  }
  if (targetDirectory !== undefined) {
    return { sources: operands, destination: targetDirectory, targetDirectory: true };
  }
  if (operands.length < 2) return { sources: operands, targetDirectory: false };
  const destination = operands[operands.length - 1];
  if (destination === undefined) return { sources: operands, targetDirectory: false };
  return {
    sources: operands.slice(0, -1),
    destination,
    targetDirectory: false,
  };
}

interface ParsedSedOptions {
  inPlace: boolean;
  fileIndices: number[];
  scripts?: string[];
  error?: string;
}

function sedScriptHasWriteOrExec(script: string): boolean {
  const safeCommands = new Set([
    ":", "b", "t", "T", "a", "i", "c", "r", "R", "l", "L", "q", "Q", "d", "D",
    "p", "P", "n", "N", "h", "H", "g", "G", "x", "=", "v", "z", "F", "#",
  ]);
  let index = 0;
  const length = script.length;
  const skipCommandArguments = (): void => {
    while (index < length) {
      const character = script[index] ?? "";
      if (character === ";" || character === "\n" || character === "}") return;
      index += character === "\\" ? 2 : 1;
    }
  };
  while (index < length) {
    let character = script[index] ?? "";
    if (character === ";" || character === "\n" || character === "{" || character === "}") {
      index += 1;
      continue;
    }
    if (character === " " || character === "\t" || character === "\r") {
      index += 1;
      continue;
    }
    while (index < length) {
      character = script[index] ?? "";
      if (character === " " || character === "\t") {
        index += 1;
        continue;
      }
      if (character === "/") {
        index += 1;
        let closed = false;
        while (index < length) {
          if (script[index] === "\\") {
            index += 2;
            continue;
          }
          if (script[index] === "/") {
            index += 1;
            closed = true;
            break;
          }
          if (script[index] === "\n") return true;
          index += 1;
        }
        if (!closed) return true;
        continue;
      }
      if (character === "\\") {
        index += 1;
        if (index >= length) return true;
        const delimiter = script[index] ?? "";
        index += 1;
        let closed = false;
        while (index < length) {
          if (script[index] === "\\") {
            index += 2;
            continue;
          }
          if (script[index] === delimiter) {
            index += 1;
            closed = true;
            break;
          }
          if (script[index] === "\n") return true;
          index += 1;
        }
        if (!closed) return true;
        continue;
      }
      if (/[0-9]/.test(character)) {
        while (index < length && /[0-9]/.test(script[index] ?? "")) index += 1;
        if (script[index] === "~") {
          index += 1;
          while (index < length && /[0-9]/.test(script[index] ?? "")) index += 1;
        }
        continue;
      }
      if (character === "$" || character === "+" || character === "~") {
        index += 1;
        if (character === "+" || character === "~") {
          while (index < length && /[0-9]/.test(script[index] ?? "")) index += 1;
        }
        continue;
      }
      if (character === "," || character === "!") {
        index += 1;
        continue;
      }
      break;
    }
    if (index >= length) break;
    const command = script[index] ?? "";
    if (command === "w" || command === "W" || command === "e") return true;
    if (!safeCommands.has(command) && command !== "s" && command !== "y") return true;
    index += 1;
    if (command === "s" || command === "y") {
      if (index >= length) return true;
      const delimiter = script[index] ?? "";
      if (delimiter === "\\" || delimiter === "\n") return true;
      index += 1;
      for (let part = 0; part < 2; part += 1) {
        let closed = false;
        while (index < length) {
          if (script[index] === "\\") {
            index += 2;
            if (index > length) return true;
            continue;
          }
          if (script[index] === delimiter) {
            index += 1;
            closed = true;
            break;
          }
          if (script[index] === "\n") return true;
          index += 1;
        }
        if (!closed) return true;
      }
      if (command === "s") {
        while (index < length) {
          const flag = script[index] ?? "";
          if (flag === ";" || flag === "\n" || flag === "}") break;
          if (flag === " " || flag === "\t" || flag === "\r") {
            index += 1;
            continue;
          }
          if (flag === "w" || flag === "W" || flag === "e") return true;
          index += 1;
        }
      }
      continue;
    }
    skipCommandArguments();
  }
  return false;
}

function parseSedOptions(args: string[]): ParsedSedOptions {
  let inPlace = false;
  let scriptProvided = false;
  const fileIndices: number[] = [];
  const scripts: string[] = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("--")) {
      const equalsIndex = arg.indexOf("=");
      const name = equalsIndex === -1 ? arg.slice(2) : arg.slice(2, equalsIndex);
      const resolved = resolveGuardedLongOption(name, SED_LONG_OPTIONS);
      if ("error" in resolved) return { inPlace, fileIndices: [], scripts, error: resolved.error };
      if (resolved.option === "in-place") inPlace = true;
      if (resolved.option === "file") {
        return {
          inPlace,
          fileIndices: [],
          scripts,
          error: "script files are not allowed because sed may write guarded files",
        };
      }
      if (resolved.option === "expression") {
        scriptProvided = true;
        if (equalsIndex !== -1) {
          scripts.push(arg.slice(equalsIndex + 1));
        } else {
          const value = args[index + 1];
          if (value === undefined) {
            return { inPlace, fileIndices: [], scripts, error: "option --expression requires a value" };
          }
          scripts.push(value);
          index += 1;
        }
        continue;
      }
      if (resolved.kind === "required" && equalsIndex === -1) index += 1;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      for (let cursor = 1; cursor < arg.length; cursor += 1) {
        const flag = arg[cursor] ?? "";
        if (flag === "i") {
          inPlace = true;
          break;
        }
        if (flag === "e" || flag === "f") {
          scriptProvided = true;
          if (flag === "f") {
            return {
              inPlace,
              fileIndices: [],
              scripts,
              error: "script files are not allowed because sed may write guarded files",
            };
          }
          if (cursor + 1 < arg.length) {
            scripts.push(arg.slice(cursor + 1));
          } else {
            const value = args[index + 1];
            if (value === undefined) {
              return { inPlace, fileIndices: [], scripts, error: "option -e requires a value" };
            }
            scripts.push(value);
            index += 1;
          }
          break;
        }
        if (flag === "l") {
          if (cursor + 1 >= arg.length) index += 1;
          break;
        }
      }
      continue;
    }
    if (!scriptProvided) {
      scriptProvided = true;
      scripts.push(arg);
      continue;
    }
    fileIndices.push(index);
  }
  return { inPlace, fileIndices, scripts };
}

function isDirectoryOperand(
  token: PathToken,
  context: GuardedWriteContext,
): boolean {
  if (token.value.endsWith("/")) return true;
  const expanded = expandShellPathToken(token.value, token.meta, context.home);
  if (expanded.unsupported) return false;
  const resolved = resolveGuardedPath(expanded.normalized, context.workspace);
  if (resolved === null) return false;
  try {
    return statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function sourceBasename(token: PathToken): PathToken | undefined {
  const trimmed = token.value.replace(/\/+$/, "");
  if (trimmed.length === 0) return undefined;
  const base = basename(trimmed);
  if (base.length === 0) return undefined;
  const start = trimmed.length - base.length;
  return { value: base, meta: sliceMeta(token.meta, start, trimmed.length) };
}

function joinTokens(destination: PathToken, base: PathToken): PathToken {
  const value = join(destination.value, base.value);
  const destinationTrimmed = destination.value.replace(/\/+$/, "");
  const mapDestinationSpans = (spans: DynamicSpan[]): DynamicSpan[] => {
    const mapped: DynamicSpan[] = [];
    if (destinationTrimmed.length > 0 && value.startsWith(destinationTrimmed)) {
      for (const span of spans) {
        const end = Math.min(span.end, destinationTrimmed.length);
        if (span.start < end) mapped.push({ start: span.start, end });
      }
    } else if (spans.length > 0) {
      mapped.push({ start: 0, end: Math.max(1, value.length) });
    }
    return mapped;
  };
  const mapBaseSpans = (spans: DynamicSpan[]): DynamicSpan[] => {
    const mapped: DynamicSpan[] = [];
    if (value.endsWith(base.value)) {
      const offset = value.length - base.value.length;
      for (const span of spans) {
        mapped.push({ start: span.start + offset, end: span.end + offset });
      }
    } else if (spans.length > 0) {
      mapped.push({ start: 0, end: Math.max(1, value.length) });
    }
    return mapped;
  };
  const dynamicSpans = [
    ...mapDestinationSpans(destination.meta.dynamicSpans),
    ...mapBaseSpans(base.meta.dynamicSpans),
  ];
  const expansionSpans = [
    ...mapDestinationSpans(destination.meta.expansionSpans),
    ...mapBaseSpans(base.meta.expansionSpans),
  ];
  return {
    value,
    meta: dynamicSpans.length === 0 && expansionSpans.length === 0
      ? EMPTY_TOKEN_META
      : { dynamicSpans, expansionSpans },
  };
}

function analyzeGuardedCommandWrite(
  name: string,
  args: string[],
  argMetadata: TokenMeta[],
  context: GuardedWriteContext,
  mode: BashGuardMode = "orchestrator",
): BashGuardVerdict | null {
  const guardName = mode === "orchestrator" ? "memory guard" : `${mode} guard`;
  const tokenAt = (index: number): PathToken => ({
    value: args[index] ?? "",
    meta: argMetadata[index] ?? EMPTY_TOKEN_META,
  });
  if (name === "tee") {
    for (let index = 0; index < args.length; index += 1) {
      const verdict = guardedWriteVerdictForMode(mode, tokenAt(index), context, "tee");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "sed") {
    const sedOptions = parseSedOptions(args);
    if (sedOptions.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${guardName}: sed ${sedOptions.error}; it may change the write target`);
    }
    for (const script of sedOptions.scripts ?? []) {
      if (sedScriptHasWriteOrExec(script)) {
        return blocked(
          `Blocked by the pi-kit ${guardName}: sed script uses a write or execute command that may change guarded files`,
        );
      }
    }
    if (!sedOptions.inPlace) return null;
    for (const index of sedOptions.fileIndices) {
      const verdict = guardedWriteVerdictForMode(mode, tokenAt(index), context, "sed -i");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "cp" || name === "mv") {
    const parsed = parseCopyMoveOperands(
      args,
      argMetadata,
      name === "cp" ? COPY_LONG_OPTIONS : MOVE_LONG_OPTIONS,
    );
    if (parsed.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${guardName}: ${name} ${parsed.error}; it may change the write target`);
    }
    const { sources, destination, targetDirectory } = parsed;
    if (mode === "developer" && name === "mv") {
      for (const source of sources) {
        const verdict = developerGuardedWriteVerdict(source, context, "mv source");
        if (verdict !== null) return verdict;
      }
    }
    if (destination === undefined) return null;
    const direct = guardedWriteVerdictForMode(mode, destination, context, name);
    if (direct !== null) return direct;
    if (!targetDirectory && !isDirectoryOperand(destination, context)) return null;
    for (const source of sources) {
      const base = sourceBasename(source);
      if (base === undefined) continue;
      const verdict = guardedWriteVerdictForMode(mode, joinTokens(destination, base), context, name);
      if (verdict !== null) return verdict;
    }
    return null;
  }
  return null;
}

function analyzeOrchestratorSegment(
  segment: TokenizedSegment,
  context: GuardedWriteContext,
): BashGuardVerdict | null {
  const rawTokens = segment.tokens;
  const rawMetadata = segment.tokenMetadata;
  for (const target of redirectionTargets(rawTokens, rawMetadata)) {
    const verdict = guardedBashWriteVerdict(target, context, "output redirection");
    if (verdict !== null) return verdict;
  }
  for (const prefix of resolvePrefixes(rawTokens, rawMetadata)) {
    if (prefix.errors.length > 0) {
      return blocked(
        `Blocked by the pi-kit orchestrator guard: ${prefix.errors[0] ?? "invalid env option"}`,
      );
    }
    const startupAssignmentVerdict = forbiddenStartupEnvironmentAssignment("orchestrator", prefix.assignments);
    if (startupAssignmentVerdict !== null) return startupAssignmentVerdict;
    const tokens = prefix.tokens;
    if (tokens.length === 0) continue;
    const commandToken = tokens[0] ?? "";
    const commandMetadata = prefix.tokenMetadata[0] ?? EMPTY_TOKEN_META;
    if (commandToken.includes(COMMAND_SUBSTITUTION_MARKER) || commandMetadata.dynamicSpans.length > 0) {
      return blocked(
        `Blocked by the pi-kit orchestrator guard: command position "${commandToken}" uses an unsupported dynamic expansion`,
      );
    }
    if (commandMetadata.expansionSpans.length > 0) {
      return blocked(
        `Blocked by the pi-kit orchestrator guard: command position "${commandToken}" uses an unquoted glob or brace expansion`,
      );
    }
    const name = commandName(commandToken);
    const args = tokens.slice(1);
    const argMetadata = prefix.tokenMetadata.slice(1);
    const startupCommandVerdict = forbiddenStartupEnvironmentCommand("orchestrator", name, args);
    if (startupCommandVerdict !== null) return startupCommandVerdict;
    if (SHELL_INTERPRETERS.has(name)) {
      const shell = parseShellInvocation(args);
      if (shell.error !== undefined) {
        return blocked(`Blocked by the pi-kit orchestrator guard: ${name} ${shell.error}`);
      }
      if (shell.nestedCommand !== undefined) {
        const nestedVerdict = analyzeBashCommand(shell.nestedCommand, "orchestrator", context);
        if (nestedVerdict.blocked) return nestedVerdict;
        continue;
      }
      if (shell.scriptArgument !== undefined) {
        return blocked(
          `Blocked by the pi-kit orchestrator guard: shell script execution (${shell.scriptArgument}) is not allowed; run commands directly`,
        );
      }
      return blocked(`Blocked by the pi-kit orchestrator guard: interactive shell ${name} is not allowed`);
    }
    if (name === "eval") {
      return blocked("Blocked by the pi-kit orchestrator guard: eval is not allowed");
    }
    if (name === "source" || name === ".") {
      return blocked("Blocked by the pi-kit orchestrator guard: sourcing scripts is not allowed");
    }
    if (name === "find") {
      for (let index = 0; index < args.length; index += 1) {
        const token = args[index] ?? "";
        const metadata = argMetadata[index] ?? EMPTY_TOKEN_META;
        if (token.includes(COMMAND_SUBSTITUTION_MARKER) || metadata.dynamicSpans.length > 0) {
          return blocked(
            `Blocked by the pi-kit orchestrator guard: find argument "${token}" uses an unsupported dynamic expansion`,
          );
        }
      }
      const parsedFind = parseFindExpression(args, argMetadata);
      if (parsedFind.error !== undefined) {
        return blocked(`Blocked by the pi-kit orchestrator guard: find ${parsedFind.error}`);
      }
      if (parsedFind.hasDelete) {
        return blocked(
          "Blocked by the pi-kit orchestrator guard: find -delete is not allowed because it modifies files outside the modeled write actions",
        );
      }
      for (const target of parsedFind.writeTargets) {
        const verdict = guardedBashWriteVerdict(target.token, context, `find ${target.action}`);
        if (verdict !== null) return verdict;
      }
      for (const exec of parsedFind.execSegments) {
        const findVerdict = analyzeOrchestratorSegment(exec, context);
        if (findVerdict !== null) return findVerdict;
      }
    }
    const verdict = analyzeGuardedCommandWrite(name, args, argMetadata, context);
    if (verdict !== null) return verdict;
  }
  return null;
}

function forbiddenGitGlobalOption(args: string[]): string | undefined {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "--" || !token.startsWith("-")) return undefined;
    for (const option of GIT_FORBIDDEN_GLOBAL_OPTIONS) {
      if (token === option || token.startsWith(`${option}=`) || (option === "-c" && token.startsWith("-c"))) {
        return token;
      }
    }
    if (GIT_OPTIONS_WITH_VALUE.has(token)) index += 2;
    else index += 1;
  }
  return undefined;
}

function forbiddenReviewerOption(args: string[]): string | undefined {
  for (const token of args) {
    for (const option of GIT_FORBIDDEN_REVIEWER_OPTIONS) {
      if (token === option || token.startsWith(`${option}=`)) return token;
    }
  }
  return undefined;
}

interface FindWriteTarget {
  action: string;
  token: PathToken;
}

interface ParsedFindExpression {
  writeTargets: FindWriteTarget[];
  execSegments: TokenizedSegment[];
  hasDelete: boolean;
  error?: string;
}

function findPredicateArity(token: string): number | undefined {
  if (Object.hasOwn(FIND_PREDICATE_ARITY, token)) return FIND_PREDICATE_ARITY[token];
  if (token.startsWith("-newer") && token.length === 8) {
    const timeChars = [...token.slice(6)];
    if (timeChars.every((char) => FIND_NEWER_TIME_CHARS.has(char))) return 1;
  }
  return undefined;
}

function parseFindExpression(
  args: string[],
  argMetadata: TokenMeta[] = args.map(() => EMPTY_TOKEN_META),
): ParsedFindExpression {
  const parsed: ParsedFindExpression = { writeTargets: [], execSegments: [], hasDelete: false };
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "--") {
      index += 1;
      continue;
    }
    if (FIND_LEADING_FLAG_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (FIND_LEADING_VALUE_OPTIONS.has(token)) {
      if (index + 1 >= args.length) return { ...parsed, error: `option ${token} requires a value` };
      index += 2;
      continue;
    }
    if (token === "-O") {
      if (index + 1 >= args.length || !/^\d+$/.test(args[index + 1] ?? "")) {
        return { ...parsed, error: "option -O requires a numeric level" };
      }
      index += 2;
      continue;
    }
    if (/^-O\d+$/.test(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-") || token === "(" || token === "!" || token === ")" || token === ",") break;
    index += 1;
  }
  while (index < args.length) {
    const token = args[index] ?? "";
    if (FIND_EXEC_OPTIONS.has(token)) {
      let end = index + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
      if (end >= args.length) {
        return { ...parsed, error: `action ${token} is missing a ';' or '+' terminator` };
      }
      if (end === index + 1) return { ...parsed, error: `action ${token} requires a command` };
      parsed.execSegments.push({
        tokens: args.slice(index + 1, end),
        tokenMetadata: argMetadata.slice(index + 1, end),
      });
      index = end + 1;
      continue;
    }
    if (token === "-delete") {
      parsed.hasDelete = true;
      index += 1;
      continue;
    }
    const writeConsumed = FIND_WRITE_ACTIONS[token];
    if (writeConsumed !== undefined) {
      if (index + writeConsumed >= args.length) {
        return {
          ...parsed,
          error: `action ${token} requires ${writeConsumed} argument${writeConsumed === 1 ? "" : "s"}`,
        };
      }
      parsed.writeTargets.push({
        action: token,
        token: {
          value: args[index + 1] ?? "",
          meta: argMetadata[index + 1] ?? EMPTY_TOKEN_META,
        },
      });
      index += writeConsumed + 1;
      continue;
    }
    const arity = findPredicateArity(token);
    if (arity !== undefined) {
      if (index + arity >= args.length) {
        return {
          ...parsed,
          error: `predicate ${token} requires ${arity} argument${arity === 1 ? "" : "s"}`,
        };
      }
      index += arity + 1;
      continue;
    }
    if (token.startsWith("-")) return { ...parsed, error: `unsupported predicate "${token}"` };
    return { ...parsed, error: `unexpected expression token "${token}"` };
  }
  return parsed;
}

function writeDestinationExpansionForCommand(
  name: string,
  args: string[],
  argMetadata: TokenMeta[],
  mode: BashGuardMode,
): BashGuardVerdict | null {
  const tokenAt = (index: number): PathToken => ({
    value: args[index] ?? "",
    meta: argMetadata[index] ?? EMPTY_TOKEN_META,
  });
  if (name === "tee") {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? "";
      if (arg.startsWith("-") && arg !== "-") continue;
      const verdict = writeDestinationExpansionVerdict(tokenAt(index), mode, "tee");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "sed") {
    const parsed = parseSedOptions(args);
    if (parsed.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: sed ${parsed.error}; it may change the write target`);
    }
    if (!parsed.inPlace) return null;
    for (const index of parsed.fileIndices) {
      const verdict = writeDestinationExpansionVerdict(tokenAt(index), mode, "sed -i");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "cp" || name === "mv") {
    const parsed = parseCopyMoveOperands(
      args,
      argMetadata,
      name === "cp" ? COPY_LONG_OPTIONS : MOVE_LONG_OPTIONS,
    );
    if (parsed.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: ${name} ${parsed.error}; it may change the write target`);
    }
    if (parsed.destination === undefined) return null;
    return writeDestinationExpansionVerdict(parsed.destination, mode, name);
  }
  return null;
}

interface ParsedShellInvocation {
  nestedCommand?: string;
  scriptArgument?: string;
  error?: string;
}

function parseShellInvocation(args: string[]): ParsedShellInvocation {
  let index = 0;
  let commandMode = false;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("-") && !token.startsWith("+")) break;
    if (token === "-" || token === "+") break;
    if (token.startsWith("--")) {
      const equalsIndex = token.indexOf("=");
      const optionName = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
      if (SHELL_STARTUP_LONG_OPTIONS.has(optionName)) {
        return { error: `shell option ${optionName} changes startup execution and is not allowed` };
      }
      if (SHELL_ALLOWED_LONG_FLAGS.has(optionName)) {
        index += 1;
        continue;
      }
      return { error: `unsupported shell option ${token}` };
    }
    const prefix = token[0] ?? "-";
    let cursor = 1;
    let consumesNext = false;
    while (cursor < token.length) {
      const flag = token[cursor] ?? "";
      if (flag === "c") {
        if (prefix === "-") commandMode = true;
        cursor += 1;
        continue;
      }
      if (flag === "l" || flag === "i") {
        return { error: `shell option ${prefix}${flag} changes startup execution and is not allowed` };
      }
      if (flag === "o" || flag === "O") {
        if (cursor + 1 < token.length) {
          cursor = token.length;
        } else {
          consumesNext = true;
          cursor += 1;
        }
        break;
      }
      if (!SHELL_ALLOWED_SHORT_FLAGS.has(flag)) {
        return { error: `unsupported shell option ${prefix}${flag}` };
      }
      cursor += 1;
    }
    index += consumesNext ? 2 : 1;
  }
  if (commandMode) {
    const nested = args[index];
    if (nested === undefined || nested.trim() === "") {
      return { error: "-c requires a command" };
    }
    return { nestedCommand: nested };
  }
  const script = args[index];
  if (script !== undefined) return { scriptArgument: script };
  return {};
}

function forbiddenStartupEnvironmentAssignment(
  mode: BashGuardMode,
  assignments: string[],
): BashGuardVerdict | null {
  for (const assignment of assignments) {
    const variable = assignmentVariableName(assignment);
    if (variable !== undefined && SHELL_STARTUP_ENV_VARS.has(variable)) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: startup environment assignment "${assignment}" is not allowed`,
      );
    }
  }
  return null;
}

function forbiddenStartupEnvironmentCommand(
  mode: BashGuardMode,
  name: string,
  args: string[],
): BashGuardVerdict | null {
  if (name !== "export" && name !== "declare" && name !== "typeset") return null;
  let optionsEnded = false;
  for (const arg of args) {
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-")) continue;
    const variable = assignmentVariableName(arg)
      ?? (/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg) ? arg : undefined);
    if (variable !== undefined && SHELL_STARTUP_ENV_VARS.has(variable)) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: startup environment ${name} ${variable} is not allowed`,
      );
    }
  }
  return null;
}

function analyzeResolvedPrefix(
  prefixes: ResolvedPrefix,
  mode: BashGuardMode,
  context: GuardedWriteContext,
): BashGuardVerdict | null {
  if (prefixes.errors.length > 0) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: ${prefixes.errors[0] ?? "invalid env option"}`,
    );
  }
  if (mode === "reviewer" && prefixes.assignments.length > 0) {
    const assignment = prefixes.assignments[0] ?? "";
    return blocked(`Blocked by the pi-kit reviewer guard: environment assignment "${assignment}" is not allowed`);
  }
  if (mode === "developer" || mode === "orchestrator") {
    const startupAssignmentVerdict = forbiddenStartupEnvironmentAssignment(mode, prefixes.assignments);
    if (startupAssignmentVerdict !== null) return startupAssignmentVerdict;
  }
  let effectiveContext = context;
  if (mode === "developer" && prefixes.chdirTargets.length > 0) {
    for (const chdirTarget of prefixes.chdirTargets) {
      const resolved = developerPathVerdict(chdirTarget, effectiveContext, "env --chdir");
      if (resolved.verdict !== undefined) return resolved.verdict;
      if (resolved.target === undefined || resolved.target.length === 0) {
        return blocked("Blocked by the pi-kit developer guard: env --chdir target is not modeled");
      }
      effectiveContext = { ...effectiveContext, workspace: resolved.target };
    }
  }
  const tokens = prefixes.tokens;
  if (tokens.length === 0) return null;
  if ((tokens[0] ?? "").includes(COMMAND_SUBSTITUTION_MARKER)) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: command substitution in command position is not allowed`,
    );
  }
  const commandMetadata = prefixes.tokenMetadata[0] ?? EMPTY_TOKEN_META;
  // A single literal token containing whitespace from `env -S "'...'"` is not an executable-name expansion.
  if (mode === "developer" && commandMetadata.dynamicSpans.length > 0 && !/\s/.test(tokens[0] ?? "")) {
    return blocked(
      `Blocked by the pi-kit developer guard: command position "${tokens[0] ?? ""}" uses an unsupported dynamic expansion`,
    );
  }
  if (commandMetadata.expansionSpans.length > 0) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: command position "${tokens[0] ?? ""}" uses an unquoted glob or brace expansion`,
    );
  }
  const name = commandName(tokens[0] ?? "");
  const args = tokens.slice(1);
  const argMetadata = prefixes.tokenMetadata.slice(1);
  const writeExpansionVerdict = writeDestinationExpansionForCommand(name, args, argMetadata, mode);
  if (writeExpansionVerdict !== null) return writeExpansionVerdict;

  if (name === "find") {
    const parsedFind = parseFindExpression(args, argMetadata);
    if (parsedFind.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: find ${parsedFind.error}`);
    }
    if (parsedFind.hasDelete) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: find -delete is not allowed because it modifies files outside the modeled write actions`,
      );
    }
    for (const target of parsedFind.writeTargets) {
      const verdict = writeDestinationExpansionVerdict(target.token, mode, `find ${target.action}`);
      if (verdict !== null) return verdict;
      if (mode === "developer") {
        const guardedVerdict = developerGuardedWriteVerdict(target.token, effectiveContext, `find ${target.action}`);
        if (guardedVerdict !== null) return guardedVerdict;
      }
    }
    for (const exec of parsedFind.execSegments) {
      const verdict = analyzeSegment(exec.tokens, mode, exec.tokenMetadata, effectiveContext);
      if (verdict !== null) return verdict;
    }
  }

  if (SHELL_INTERPRETERS.has(name)) {
    const shell = parseShellInvocation(args);
    if (shell.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: ${name} ${shell.error}`);
    }
    if (shell.nestedCommand !== undefined) {
      const nestedVerdict = analyzeBashCommand(shell.nestedCommand, mode, effectiveContext);
      return nestedVerdict.blocked ? nestedVerdict : null;
    }
    if (shell.scriptArgument !== undefined) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: shell script execution (${shell.scriptArgument}) is not allowed; run commands directly`,
      );
    }
    return blocked(`Blocked by the pi-kit ${mode} guard: interactive shell ${name} is not allowed`);
  }

  if (name === "eval") {
    return blocked(`Blocked by the pi-kit ${mode} guard: eval is not allowed`);
  }
  if (name === "source" || name === ".") {
    return blocked(`Blocked by the pi-kit ${mode} guard: sourcing scripts is not allowed`);
  }
  if (mode === "developer" || mode === "orchestrator") {
    const startupVerdict = forbiddenStartupEnvironmentCommand(mode, name, args);
    if (startupVerdict !== null) return startupVerdict;
  }
  if (mode === "developer") {
    const guardedVerdict = analyzeGuardedCommandWrite(name, args, argMetadata, effectiveContext, mode);
    if (guardedVerdict !== null) return guardedVerdict;
  }

  if (name === "git") {
    const forbiddenGlobal = forbiddenGitGlobalOption(args);
    if (forbiddenGlobal !== undefined) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: git global option "${forbiddenGlobal}" is not allowed`,
      );
    }
    const subcommand = findSubcommand(args, GIT_OPTIONS_WITH_VALUE);
    if (subcommand === undefined) return null;
    if (GIT_DELIVERY_SUBCOMMANDS.has(subcommand)) {
      return blocked(`Blocked by the pi-kit ${mode} guard: git ${subcommand} is not allowed`);
    }
    const allowed = mode === "reviewer" ? GIT_REVIEW_SUBCOMMANDS : GIT_DEVELOPER_SUBCOMMANDS;
    if (!allowed.has(subcommand)) {
      return blocked(
        mode === "reviewer"
          ? `Blocked by the pi-kit reviewer guard: git subcommand "${subcommand}" is not read-only`
          : `Blocked by the pi-kit ${mode} guard: git subcommand "${subcommand}" is not allowed (aliases and delivery commands are blocked)`,
      );
    }
    if (mode === "reviewer") {
      const forbiddenOption = forbiddenReviewerOption(args);
      if (forbiddenOption !== undefined) {
        return blocked(
          `Blocked by the pi-kit reviewer guard: git option "${forbiddenOption}" is not read-only`,
        );
      }
    }
    return null;
  }

  if (mode === "reviewer") {
    return blocked("Blocked by the pi-kit reviewer guard: only read-only git commands are allowed");
  }

  if (name === "gh") {
    return blocked("Blocked by the pi-kit developer guard: gh commands are not allowed");
  }

  return null;
}

function analyzeSegment(
  rawTokens: string[],
  mode: BashGuardMode,
  rawMetadata: TokenMeta[],
  context: GuardedWriteContext,
): BashGuardVerdict | null {
  if (mode === "developer") {
    for (const target of redirectionTargets(rawTokens, rawMetadata)) {
      const verdict = developerGuardedWriteVerdict(target, context, "output redirection");
      if (verdict !== null) return verdict;
    }
  }
  for (const prefixes of resolvePrefixes(rawTokens, rawMetadata)) {
    const verdict = analyzeResolvedPrefix(prefixes, mode, context);
    if (verdict !== null) return verdict;
  }
  return null;
}

export function analyzeBashCommand(
  command: string,
  mode: BashGuardMode,
  context: BashGuardContext = {},
): BashGuardVerdict {
  const tokenized = tokenize(command);
  if (tokenized.error !== undefined) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: invalid shell syntax (${tokenized.error})`,
    );
  }
  const resolvedContext: GuardedWriteContext = {
    home: context.home ?? resolve(process.env.PI_KIT_HOME ?? `${homedir()}/.pi-kit`),
    workspace: resolve(context.workspace ?? context.cwd ?? process.cwd()),
    sectionBudgets: resolveMemoryContextSectionBudgets(context.sectionBudgets),
  };
  if (mode === "orchestrator") {
    for (const segment of tokenized.segments) {
      const verdict = analyzeOrchestratorSegment(segment, resolvedContext);
      if (verdict !== null) return verdict;
    }
    return { blocked: false };
  }
  let developerWorkspaces = [resolvedContext.workspace];
  for (const segment of tokenized.segments) {
    const tokens = segment.tokens;
    for (const target of redirectionTargets(tokens, segment.tokenMetadata)) {
      const expansionVerdict = writeDestinationExpansionVerdict(target, mode, "output redirection");
      if (expansionVerdict !== null) return expansionVerdict;
    }
    if (mode === "reviewer") {
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index] ?? "";
        if (redirectionOperatorKind(token) !== "output") continue;
        const target = tokens[index + 1];
        if (safeReviewerRedirection(token, target)) {
          index += 1;
          continue;
        }
        return blocked(
          `Blocked by the pi-kit reviewer guard: write redirection "${token}" is not allowed`,
        );
      }
    }
    const segmentWorkspaces = mode === "developer" ? developerWorkspaces : [resolvedContext.workspace];
    for (const workspace of segmentWorkspaces) {
      const verdict = analyzeSegment(
        tokens,
        mode,
        segment.tokenMetadata,
        { ...resolvedContext, workspace },
      );
      if (verdict !== null) return verdict;
    }
    if (mode === "developer") {
      const cwdUpdate = developerCwdUpdate(
        tokens,
        segment.tokenMetadata,
        developerWorkspaces,
        resolvedContext,
      );
      if (cwdUpdate.verdict !== undefined) return cwdUpdate.verdict;
      developerWorkspaces = cwdUpdate.workspaces;
    }
  }
  return { blocked: false };
}
