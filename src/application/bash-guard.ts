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
const GIT_GREP_SHORT_OPTIONS_WITH_VALUE = new Set(["A", "B", "C", "e", "f", "m"]);
const GIT_GREP_LONG_OPTIONS_WITH_VALUE = new Set([
  "--after-context",
  "--before-context",
  "--context",
  "--max-count",
  "--max-depth",
  "--parent-basename",
  "--threads",
]);

const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FIND_EXEC_OPTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_OPTIONS_WITH_ONE_ARGUMENT = new Set([
  "-D",
  "-amin",
  "-anewer",
  "-atime",
  "-cmin",
  "-cnewer",
  "-context",
  "-ctime",
  "-files0-from",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fstype",
  "-gid",
  "-group",
  "-ilname",
  "-iname",
  "-inum",
  "-ipath",
  "-iregex",
  "-iwholename",
  "-links",
  "-lname",
  "-maxdepth",
  "-mindepth",
  "-mmin",
  "-mtime",
  "-name",
  "-newer",
  "-path",
  "-perm",
  "-printf",
  "-regex",
  "-regextype",
  "-samefile",
  "-size",
  "-type",
  "-uid",
  "-used",
  "-user",
  "-wholename",
  "-xattrname",
  "-xtype",
]);
const FIND_OPTIONS_WITH_TWO_ARGUMENTS = new Set(["-fprintf"]);
const COMMAND_SUBSTITUTION_MARKER = "\uE000";
const DYNAMIC_EXPANSION_MARKER = "\uE001";
const PROCESS_SUBSTITUTION_MARKER = "\uE002";
const SHELL_STARTUP_LONG_OPTIONS = new Set(["--rcfile", "--init-file", "--login"]);
const SHELL_STARTUP_SHORT_OPTIONS = new Set(["i", "l"]);
const SHELL_LONG_OPTIONS_FLAG = new Set([
  "--debugger",
  "--dump-po-strings",
  "--dump-strings",
  "--help",
  "--noediting",
  "--noprofile",
  "--norc",
  "--posix",
  "--protected",
  "--restricted",
  "--verbose",
  "--version",
]);
const MAX_ENV_SPLIT_EXPANSIONS = 32;
const MAX_PREFIX_CANDIDATES = 64;
const MAX_PREFIX_STATES = 256;

interface ShellRedirection {
  descriptor: string;
  operator: string;
  kind: "input" | "output";
  target?: string;
  targetQuoted?: boolean;
}

interface ShellSegment {
  tokens: string[];
  redirections: ShellRedirection[];
}

interface HereDocSpec {
  delimiter: string;
  stripTabs: boolean;
  expand: boolean;
}

interface TokenizedCommand {
  segments: ShellSegment[];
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

interface WrapperSpec {
  shortValue: ReadonlySet<string>;
  optionalShortValue?: ReadonlySet<string>;
  longFlag: ReadonlySet<string>;
  longValue: ReadonlySet<string>;
  longOptionalValue?: ReadonlySet<string>;
  outputShort?: ReadonlySet<string>;
  outputLong?: ReadonlySet<string>;
  positional: number;
}

interface WrapperCandidate {
  index: number;
  outputTargets: string[];
}

const COPROC_COMPOUND_STARTERS = new Set([
  "{",
  "if",
  "while",
  "until",
  "for",
  "select",
  "case",
  "function",
  "!",
  "[[",
]);
const SHELL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SHELL_PREFIX_SPEC: WrapperSpec = {
  shortValue: new Set(),
  longFlag: new Set(),
  longValue: new Set(),
  positional: 0,
};

const WRAPPER_SPECS: Record<string, WrapperSpec> = {
  "!": SHELL_PREFIX_SPEC,
  "{": SHELL_PREFIX_SPEC,
  "}": SHELL_PREFIX_SPEC,
  if: SHELL_PREFIX_SPEC,
  then: SHELL_PREFIX_SPEC,
  elif: SHELL_PREFIX_SPEC,
  else: SHELL_PREFIX_SPEC,
  fi: SHELL_PREFIX_SPEC,
  while: SHELL_PREFIX_SPEC,
  until: SHELL_PREFIX_SPEC,
  for: SHELL_PREFIX_SPEC,
  do: SHELL_PREFIX_SPEC,
  done: SHELL_PREFIX_SPEC,
  case: SHELL_PREFIX_SPEC,
  in: SHELL_PREFIX_SPEC,
  esac: SHELL_PREFIX_SPEC,
  select: SHELL_PREFIX_SPEC,
  function: { shortValue: new Set(), longFlag: new Set(), longValue: new Set(), positional: 1 },
  builtin: { shortValue: new Set(), longFlag: new Set(), longValue: new Set(), positional: 0 },
  command: { shortValue: new Set(), longFlag: new Set(), longValue: new Set(), positional: 0 },
  exec: { shortValue: new Set(["a"]), longFlag: new Set(), longValue: new Set(), positional: 0 },
  time: {
    shortValue: new Set(["f", "o"]),
    longFlag: new Set(["append", "verbose", "portability", "quiet", "help", "version"]),
    longValue: new Set(["format", "output"]),
    outputShort: new Set(["o"]),
    outputLong: new Set(["output"]),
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
  assignments: string[];
  errors: string[];
  outputTargets: string[];
}

interface PrefixState extends ResolvedPrefix {
  index: number;
  envRounds: number;
}

function encodeUtf8Bytes(codePoint: number): number[] {
  if (codePoint <= 0x7f) return [codePoint];
  if (codePoint <= 0x7ff) return [0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f)];
  if (codePoint <= 0xffff) {
    return [
      0xe0 | (codePoint >> 12),
      0x80 | ((codePoint >> 6) & 0x3f),
      0x80 | (codePoint & 0x3f),
    ];
  }
  return [
    0xf0 | (codePoint >> 18),
    0x80 | ((codePoint >> 12) & 0x3f),
    0x80 | ((codePoint >> 6) & 0x3f),
    0x80 | (codePoint & 0x3f),
  ];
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
    case "c": {
      const control = command[start + 1];
      if (control === undefined) return { value: "\\c", nextIndex: start + 1 };
      const codePoint = command.codePointAt(start + 1) ?? 0;
      const width = codePoint > 0xffff ? 2 : 1;
      const bytes = encodeUtf8Bytes(codePoint);
      const firstByte = bytes[0] ?? 0;
      const mapped = firstByte === 0x3f ? 0x7f : (firstByte & 0x1f);
      const remainder = bytes
        .slice(1)
        .map((byte) => String.fromCharCode(byte))
        .join("");
      return {
        value: String.fromCharCode(mapped) + remainder,
        nextIndex: start + 1 + width,
      };
    }
    case "x": {
      if (command[start + 1] === "{") {
        let cursor = start + 2;
        let value = 0;
        while (cursor < command.length && /[0-9A-Fa-f]/.test(command[cursor] ?? "")) {
          value = (value * 16 + Number.parseInt(command[cursor] ?? "0", 16)) & 0xff;
          cursor += 1;
        }
        if (command[cursor] === "}") cursor += 1;
        return { value: String.fromCharCode(value), nextIndex: cursor };
      }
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
        return { value: String.fromCharCode(Number.parseInt(digits, 8) & 0xff), nextIndex: cursor };
      }
      return { value: `\\${escape}`, nextIndex: start + 1 };
  }
}

function skipLineContinuations(value: string, start: number): number {
  let cursor = start;
  while (cursor + 1 < value.length && value[cursor] === "\\" && value[cursor + 1] === "\n") {
    cursor += 2;
  }
  return cursor;
}

function readBraceExpansion(
  command: string,
  start: number,
): { nested: string; nextIndex: number; error?: string } {
  const openBrace = skipLineContinuations(command, start + 1);
  let cursor = openBrace + 1;
  let depth = 1;
  let nested = "${";
  let quote: "'" | '"' | null = null;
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
        const escaped = command[cursor + 1] ?? "";
        if (escaped === "\n") {
          cursor += 2;
          continue;
        }
        nested += current + escaped;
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
      const following = current === "$" ? skipLineContinuations(command, cursor + 1) : cursor + 1;
      if (current === "$" && command[following] === "(") {
        const inner = readDollarParen(command, cursor);
        if (inner.error !== undefined) {
          return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
        }
        nested += command.slice(cursor, inner.nextIndex);
        cursor = inner.nextIndex;
        continue;
      }
      if (current === "$" && command[following] === "{") {
        const inner = readBraceExpansion(command, cursor);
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
      const escaped = command[cursor + 1] ?? "";
      if (escaped === "\n") {
        cursor += 2;
        continue;
      }
      nested += current + escaped;
      cursor += 2;
      continue;
    }
    if (current === "'" || current === '"') {
      quote = current;
      nested += current;
      cursor += 1;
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
    const following = current === "$" ? skipLineContinuations(command, cursor + 1) : cursor + 1;
    if (current === "$" && command[following] === "(") {
      const inner = readDollarParen(command, cursor);
      if (inner.error !== undefined) {
        return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
      }
      nested += command.slice(cursor, inner.nextIndex);
      cursor = inner.nextIndex;
      continue;
    }
    if (current === "$" && command[following] === "{") {
      depth += 1;
      nested += "${";
      cursor = following + 1;
      continue;
    }
    if (current === "}") {
      depth -= 1;
      nested += current;
      cursor += 1;
      if (depth === 0) return { nested, nextIndex: cursor };
      continue;
    }
    nested += current;
    cursor += 1;
  }
  return { nested, nextIndex: cursor, error: "unterminated parameter expansion" };
}

const UNSUPPORTED_SUBSTITUTION_COMPOUNDS = new Set([
  "case",
  "esac",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "select",
  "function",
  "coproc",
]);

function readDollarParen(
  command: string,
  start: number,
): { nested: string; nextIndex: number; error?: string } {
  const openParen = skipLineContinuations(command, start + 1);
  let cursor = openParen + 1;
  let depth = 1;
  let nested = "";
  let quote: "'" | '"' | null = null;
  let atWordStart = true;
  let word = "";
  const finishWord = (): string | undefined => {
    if (word.length === 0) return undefined;
    const currentWord = word;
    word = "";
    return UNSUPPORTED_SUBSTITUTION_COMPOUNDS.has(currentWord) ? currentWord : undefined;
  };
  const compoundFailure = (): { nested: string; nextIndex: number; error: string } | null => {
    const compound = finishWord();
    return compound === undefined
      ? null
      : {
          nested: "",
          nextIndex: cursor,
          error: `unsupported compound shell construct (${compound}) in command substitution`,
        };
  };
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
        const escaped = command[cursor + 1] ?? "";
        if (escaped === "\n") {
          cursor += 2;
          continue;
        }
        nested += current + escaped;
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
      const following = current === "$" ? skipLineContinuations(command, cursor + 1) : cursor + 1;
      if (current === "$" && command[following] === "(") {
        const inner = readDollarParen(command, cursor);
        if (inner.error !== undefined) {
          return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
        }
        nested += command.slice(cursor, inner.nextIndex);
        cursor = inner.nextIndex;
        continue;
      }
      if (current === "$" && command[following] === "{") {
        const inner = readBraceExpansion(command, cursor);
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
      const escaped = command[cursor + 1] ?? "";
      if (escaped === "\n") {
        cursor += 2;
        continue;
      }
      const failure = compoundFailure();
      if (failure !== null) return failure;
      nested += current + escaped;
      cursor += 2;
      atWordStart = false;
      continue;
    }
    if (current === "'" || current === '"') {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      quote = current;
      nested += current;
      cursor += 1;
      atWordStart = false;
      continue;
    }
    if (current === "`") {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      const backtick = readBacktick(command, cursor);
      if (backtick.error !== undefined) {
        return { nested: "", nextIndex: backtick.nextIndex, error: backtick.error };
      }
      nested += command.slice(cursor, backtick.nextIndex);
      cursor = backtick.nextIndex;
      atWordStart = false;
      continue;
    }
    const following = current === "$" ? skipLineContinuations(command, cursor + 1) : cursor + 1;
    if (current === "$" && command[following] === "(") {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      const inner = readDollarParen(command, cursor);
      if (inner.error !== undefined) {
        return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
      }
      nested += command.slice(cursor, inner.nextIndex);
      cursor = inner.nextIndex;
      atWordStart = false;
      continue;
    }
    if (current === "$" && command[following] === "{") {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      const inner = readBraceExpansion(command, cursor);
      if (inner.error !== undefined) {
        return { nested: "", nextIndex: inner.nextIndex, error: inner.error };
      }
      nested += command.slice(cursor, inner.nextIndex);
      cursor = inner.nextIndex;
      atWordStart = false;
      continue;
    }
    if (current === "#" && atWordStart) {
      const failure = compoundFailure();
      if (failure !== null) return failure;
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
      const failure = compoundFailure();
      if (failure !== null) return failure;
      depth += 1;
      nested += current;
      cursor += 1;
      atWordStart = true;
      continue;
    }
    if (current === ")") {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      depth -= 1;
      cursor += 1;
      if (depth === 0) return { nested, nextIndex: cursor };
      nested += current;
      atWordStart = true;
      continue;
    }
    if (/\s/.test(current)) {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      nested += current;
      cursor += 1;
      atWordStart = true;
      continue;
    }
    if (";|&".includes(current)) {
      const failure = compoundFailure();
      if (failure !== null) return failure;
      nested += current;
      cursor += 1;
      atWordStart = true;
      continue;
    }
    nested += current;
    word += current;
    cursor += 1;
    atWordStart = false;
  }
  const trailing = compoundFailure();
  if (trailing !== null) return trailing;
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
      if (escaped === "$" || escaped === "`" || escaped === "\\") {
        nested += escaped;
      } else {
        nested += current + escaped;
      }
      cursor += 2;
      continue;
    }
    nested += current;
    cursor += 1;
  }
  return { nested, nextIndex: cursor, error: "unterminated backtick substitution" };
}

function redirectionKind(operator: string): "input" | "output" {
  return operator === "<"
    || operator === "<&"
    || operator === "<<"
    || operator === "<<-"
    || operator === "<<<"
    ? "input"
    : "output";
}

function isDynamicVariableStart(next: string | undefined): boolean {
  return next !== undefined && /[A-Za-z_{0-9_@#?$!*\-]/.test(next);
}

function isDynamicScriptText(script: string): boolean {
  return script.includes(COMMAND_SUBSTITUTION_MARKER)
    || script.includes(DYNAMIC_EXPANSION_MARKER)
    || script.includes(PROCESS_SUBSTITUTION_MARKER);
}

function isDynamicCommandToken(token: string): boolean {
  if (token.includes(COMMAND_SUBSTITUTION_MARKER) || token.includes(PROCESS_SUBSTITUTION_MARKER)) {
    return true;
  }
  const markerIndex = token.indexOf(DYNAMIC_EXPANSION_MARKER);
  if (markerIndex === -1) return false;
  const boundaryIndex = token.search(/\s/);
  return boundaryIndex === -1 || markerIndex < boundaryIndex;
}

function truncateAtNul(value: string): string {
  const nulIndex = value.indexOf("\0");
  return nulIndex === -1 ? value : value.slice(0, nulIndex);
}

function tokenize(command: string): TokenizedCommand {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let redirections: ShellRedirection[] = [];
  let pendingRedirection: ShellRedirection | undefined;
  let lineHereDocs: HereDocSpec[] = [];
  let token = "";
  let tokenQuoted = false;
  let hasToken = false;
  let error: string | undefined;
  const pushToken = (): void => {
    if (!hasToken) return;
    const normalizedToken = truncateAtNul(token);
    if (pendingRedirection !== undefined) {
      if (tokenQuoted) pendingRedirection.targetQuoted = true;
      pendingRedirection.target = normalizedToken;
      if (pendingRedirection.operator === "<<" || pendingRedirection.operator === "<<-") {
        lineHereDocs.push({
          delimiter: normalizedToken,
          stripTabs: pendingRedirection.operator === "<<-",
          expand: !pendingRedirection.targetQuoted,
        });
      }
      pendingRedirection = undefined;
    } else {
      tokens.push(normalizedToken);
    }
    token = "";
    tokenQuoted = false;
    hasToken = false;
  };
  const endSegment = (): void => {
    pushToken();
    if (tokens.length > 0 || redirections.length > 0) {
      segments.push({ tokens, redirections });
      tokens = [];
      redirections = [];
    }
    pendingRedirection = undefined;
  };
  const startRedirection = (descriptor: string, operator: string): void => {
    const redirection: ShellRedirection = {
      descriptor,
      operator,
      kind: redirectionKind(operator),
    };
    redirections.push(redirection);
    pendingRedirection = redirection;
  };
  const absorbSubstitution = (
    substitution: { nested: string; nextIndex: number; error?: string },
    marker: string = COMMAND_SUBSTITUTION_MARKER,
  ): void => {
    if (substitution.error !== undefined) {
      error ??= substitution.error;
      return;
    }
    token += marker;
    hasToken = true;
    const nestedResult = tokenize(substitution.nested);
    if (nestedResult.error !== undefined) error ??= nestedResult.error;
    for (const segment of nestedResult.segments) segments.push(segment);
  };
  const consumeHereDocs = (startIndex: number): number => {
    let cursor = startIndex;
    for (const hereDoc of lineHereDocs) {
      const bodyStart = cursor;
      let bodyEnd = -1;
      let nextIndex = command.length;
      while (cursor <= command.length) {
        const newline = command.indexOf("\n", cursor);
        const lineEnd = newline === -1 ? command.length : newline;
        const rawLine = command.slice(cursor, lineEnd);
        const candidate = hereDoc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
        if (candidate === hereDoc.delimiter) {
          bodyEnd = cursor;
          nextIndex = newline === -1 ? lineEnd : lineEnd + 1;
          break;
        }
        if (newline === -1) {
          error ??= "unterminated here-doc";
          bodyEnd = lineEnd;
          nextIndex = lineEnd;
          break;
        }
        cursor = newline + 1;
      }
      if (bodyEnd < 0) {
        bodyEnd = command.length;
        nextIndex = command.length;
      }
      if (hereDoc.expand && bodyEnd > bodyStart) {
        const body = command.slice(bodyStart, bodyEnd);
        let bodyIndex = 0;
        while (bodyIndex < body.length) {
          const current = body[bodyIndex] ?? "";
          if (current === "\\" && bodyIndex + 1 < body.length) {
            const escaped = body[bodyIndex + 1] ?? "";
            if (escaped === "$" || escaped === "`" || escaped === "\\" || escaped === "\n") {
              bodyIndex += 2;
              continue;
            }
            bodyIndex += 1;
            continue;
          }
          if (current === "`") {
            const substitution = readBacktick(body, bodyIndex);
            if (substitution.error !== undefined) {
              error ??= substitution.error;
            } else {
              const nestedResult = tokenize(substitution.nested);
              if (nestedResult.error !== undefined) error ??= nestedResult.error;
              for (const segment of nestedResult.segments) segments.push(segment);
            }
            bodyIndex = substitution.nextIndex;
            continue;
          }
          const following = (current === "$" || current === "<" || current === ">")
            ? skipLineContinuations(body, bodyIndex + 1)
            : bodyIndex + 1;
          if (
            (current === "$" && body[following] === "(")
            || ((current === "<" || current === ">") && body[following] === "(")
          ) {
            const substitution = readDollarParen(body, bodyIndex);
            if (substitution.error !== undefined) {
              error ??= substitution.error;
            } else {
              const nestedResult = tokenize(substitution.nested);
              if (nestedResult.error !== undefined) error ??= nestedResult.error;
              for (const segment of nestedResult.segments) segments.push(segment);
            }
            bodyIndex = substitution.nextIndex;
            continue;
          }
          bodyIndex += 1;
        }
      }
      cursor = nextIndex;
    }
    lineHereDocs = [];
    return cursor;
  };
  let index = 0;
  while (index < command.length) {
    const character = command[index] ?? "";
    const dollarNextIndex = character === "$" ? skipLineContinuations(command, index + 1) : index + 1;
    const dollarNext = command[dollarNextIndex] ?? "";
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
    if (character === "$" && dollarNext === "'") {
      hasToken = true;
      tokenQuoted = true;
      index = dollarNextIndex + 1;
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
    if (character === "$" && dollarNext === '"') {
      index = dollarNextIndex;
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
        const nextDollarIndex = next === "$" ? skipLineContinuations(command, index + 1) : index + 1;
        if (next === "$" && command[nextDollarIndex] === "(") {
          const substitution = readDollarParen(command, index);
          absorbSubstitution(substitution);
          index = substitution.nextIndex;
          continue;
        }
        if (next === "$" && isDynamicVariableStart(command[nextDollarIndex])) {
          token += DYNAMIC_EXPANSION_MARKER;
          token += next;
          hasToken = true;
          index += 1;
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
    if (character === "$" && dollarNext === "(") {
      const substitution = readDollarParen(command, index);
      absorbSubstitution(substitution);
      index = substitution.nextIndex;
      continue;
    }
    if (character === "$" && isDynamicVariableStart(dollarNext)) {
      token += DYNAMIC_EXPANSION_MARKER;
      token += character;
      hasToken = true;
      index += 1;
      continue;
    }
    if (character === "#" && !hasToken) {
      index += 1;
      while (index < command.length && command[index] !== "\n") index += 1;
      continue;
    }
    const operatorNextIndex = (character === ">" || character === "<")
      ? skipLineContinuations(command, index + 1)
      : index + 1;
    if ((character === ">" || character === "<") && command[operatorNextIndex] === "(") {
      const substitution = readDollarParen(command, index);
      absorbSubstitution(substitution, PROCESS_SUBSTITUTION_MARKER);
      index = substitution.nextIndex;
      continue;
    }
    if (character === ">" || character === "<") {
      let descriptor = "";
      const descriptorToken = truncateAtNul(token);
      if (pendingRedirection === undefined && hasToken && !tokenQuoted && /^\d+$/.test(descriptorToken)) {
        descriptor = descriptorToken;
        token = "";
        tokenQuoted = false;
        hasToken = false;
      } else {
        pushToken();
      }
      let operator = character;
      index = operatorNextIndex;
      const next = command[index] ?? "";
      if (character === ">" && (next === ">" || next === "|" || next === "&")) {
        operator += next;
        index += 1;
      } else if (character === "<") {
        if (next === "<") {
          operator += next;
          index = skipLineContinuations(command, index + 1);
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
      startRedirection(descriptor, operator);
      continue;
    }
    const ampersandNextIndex = character === "&"
      ? skipLineContinuations(command, index + 1)
      : index + 1;
    if (character === "&" && command[ampersandNextIndex] === ">") {
      pushToken();
      let operator = "&>";
      index = ampersandNextIndex + 1;
      const secondAngleIndex = skipLineContinuations(command, index);
      if (command[secondAngleIndex] === ">") {
        operator = "&>>";
        index = secondAngleIndex + 1;
      }
      startRedirection("", operator);
      continue;
    }
    if (character === "\n") {
      endSegment();
      index += 1;
      if (lineHereDocs.length > 0) index = consumeHereDocs(index);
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

function wrapperOptionCandidateIndices(
  spec: WrapperSpec,
  tokens: string[],
  start: number,
): WrapperCandidate[] | null {
  const completed = new Map<string, WrapperCandidate>();
  let frontier: WrapperCandidate[] = [{ index: start, outputTargets: [] }];
  let processed = 0;
  const addCompleted = (index: number, outputTargets: string[]): void => {
    const key = JSON.stringify([index, outputTargets]);
    if (!completed.has(key)) completed.set(key, { index, outputTargets });
  };
  while (frontier.length > 0) {
    const nextFrontier = new Map<string, WrapperCandidate>();
    const addNext = (index: number, outputTargets: string[]): void => {
      const key = JSON.stringify([index, outputTargets]);
      if (!nextFrontier.has(key)) nextFrontier.set(key, { index, outputTargets });
    };
    for (const candidate of frontier) {
      processed += 1;
      if (processed > MAX_PREFIX_CANDIDATES * 2) return null;
      const { index, outputTargets } = candidate;
      if (index >= tokens.length) {
        addCompleted(index, outputTargets);
        continue;
      }
      const token = tokens[index] ?? "";
      if (token === "--") {
        addCompleted(index + 1, outputTargets);
        continue;
      }
      if (!token.startsWith("-") || token === "-") {
        addCompleted(index, outputTargets);
        continue;
      }
      if (token.startsWith("--")) {
        const body = token.slice(2);
        const equalsIndex = body.indexOf("=");
        const option = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
        const hasInlineValue = equalsIndex !== -1;
        const inlineValue = hasInlineValue ? body.slice(equalsIndex + 1) : undefined;
        const resolveLongOption = (
          name: string,
        ): { option: string; kind: "flag" | "optional" | "required" } | undefined => {
          if (spec.longFlag.has(name)) return { option: name, kind: "flag" };
          if (spec.longOptionalValue?.has(name)) return { option: name, kind: "optional" };
          if (spec.longValue.has(name)) return { option: name, kind: "required" };
          return undefined;
        };
        let resolved = resolveLongOption(option);
        if (resolved === undefined) {
          const known = [
            ...spec.longFlag,
            ...spec.longValue,
            ...(spec.longOptionalValue ?? []),
          ];
          const matches = known.filter((name) => name.startsWith(option));
          if (matches.length === 1) resolved = resolveLongOption(matches[0] ?? "");
        }
        const isOutput = resolved !== undefined && spec.outputLong?.has(resolved.option) === true;
        const outputsWith = (value: string | undefined): string[] => (
          isOutput && value !== undefined ? [...outputTargets, value] : outputTargets
        );
        if (hasInlineValue) {
          addNext(index + 1, outputsWith(inlineValue));
          continue;
        }
        if (resolved?.kind === "flag" || resolved?.kind === "optional") {
          addNext(index + 1, outputTargets);
          continue;
        }
        if (resolved?.kind === "required") {
          addNext(index + 2, outputsWith(tokens[index + 1]));
          continue;
        }
        addNext(index + 1, outputTargets);
        addNext(index + 2, outputTargets);
        continue;
      }
      let cursor = 1;
      let consumesNext = false;
      let tokenConsumed = false;
      let outputValue: string | undefined;
      let outputMatched = false;
      while (cursor < token.length) {
        const option = token[cursor] ?? "";
        if (spec.shortValue.has(option)) {
          if (cursor + 1 < token.length) {
            if (spec.outputShort?.has(option)) {
              outputValue = token.slice(cursor + 1);
              outputMatched = true;
            }
            tokenConsumed = true;
          } else {
            consumesNext = true;
            tokenConsumed = true;
            if (spec.outputShort?.has(option)) {
              outputValue = tokens[index + 1];
              outputMatched = true;
            }
          }
          break;
        }
        if (spec.optionalShortValue?.has(option)) {
          tokenConsumed = true;
          break;
        }
        cursor += 1;
      }
      const nextOutputs = outputMatched && outputValue !== undefined
        ? [...outputTargets, outputValue]
        : outputTargets;
      if (!tokenConsumed) addNext(index + 1, outputTargets);
      else addNext(index + (consumesNext ? 2 : 1), nextOutputs);
    }
    frontier = [...nextFrontier.values()];
  }
  const results = new Map<string, WrapperCandidate>();
  for (const completedCandidate of completed.values()) {
    let index = completedCandidate.index;
    for (let positional = 0; positional < spec.positional && index < tokens.length; positional += 1) {
      if (tokens[index] === "--") {
        index += 1;
      }
      index += 1;
    }
    const result = { index, outputTargets: completedCandidate.outputTargets };
    results.set(JSON.stringify([result.index, result.outputTargets]), result);
  }
  if (results.size > MAX_PREFIX_CANDIDATES) return null;
  return [...results.values()];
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
  assignments: string[];
  errors: string[];
}

function parseEnvPrefix(tokens: string[], start: number): ParsedEnvPrefix {
  let stream = tokens.slice(start);
  let index = 0;
  const assignments: string[] = [];
  const errors: string[] = [];
  let expansions = 0;
  const expandSplit = (value: string, consumed: number): boolean => {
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
    stream = [...stream.slice(0, index), ...split.tokens, ...stream.slice(index + consumed)];
    return true;
  };
  while (index < stream.length) {
    const token = stream[index] ?? "";
    if (token === "--") {
      index += 1;
      break;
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
        return { commandTokens: [], assignments, errors };
      }
      const { option, kind } = resolved;
      if (kind === "required") {
        if (hasInlineValue) {
          if (option === "split-string") {
            if (!expandSplit(inlineValue ?? "", 1)) {
              return { commandTokens: [], assignments, errors };
            }
            continue;
          }
          index += 1;
          continue;
        }
        const value = stream[index + 1];
        if (value === undefined) {
          errors.push(`env option --${option} requires a value`);
          return { commandTokens: [], assignments, errors };
        }
        if (option === "split-string") {
          if (!expandSplit(value, 2)) {
            return { commandTokens: [], assignments, errors };
          }
          continue;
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
        return { commandTokens: [], assignments, errors };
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
        let consumed: number;
        if (cursor + 1 < token.length) {
          value = token.slice(cursor + 1);
          consumed = 1;
        } else {
          const nextValue = stream[index + 1];
          if (nextValue === undefined) {
            errors.push(`env option -${option} requires a value`);
            return { commandTokens: [], assignments, errors };
          }
          value = nextValue;
          consumed = 2;
        }
        if (option === "S") {
          if (!expandSplit(value, consumed)) {
            return { commandTokens: [], assignments, errors };
          }
          advanced = true;
          break;
        }
        index += consumed;
        advanced = true;
        break;
      }
      cursor += 1;
    }
    if (!advanced) index += 1;
  }
  return { commandTokens: stream.slice(index), assignments, errors };
}

function resolvePrefixes(rawTokens: string[]): ResolvedPrefix[] {
  const results: ResolvedPrefix[] = [];
  const queue: PrefixState[] = [
    { tokens: rawTokens, index: 0, assignments: [], errors: [], outputTargets: [], envRounds: 0 },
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
        assignments: [],
        errors: ["ambiguous prefix options exceed guard limit"],
        outputTargets: [],
      }];
    }
    const key = JSON.stringify([
      state.tokens,
      state.index,
      state.assignments,
      state.errors,
      state.outputTargets,
      state.envRounds,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    let tokens = state.tokens;
    let index = state.index;
    let envRounds = state.envRounds;
    const assignments = [...state.assignments];
    const errors = [...state.errors];
    const outputTargets = [...state.outputTargets];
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
            assignments,
            errors: [...errors, "env recursion limit exceeded"],
            outputTargets: [...outputTargets],
          });
          handled = true;
          break;
        }
        const envPrefix = parseEnvPrefix(tokens, index + 1);
        assignments.push(...envPrefix.assignments);
        errors.push(...envPrefix.errors);
        if (errors.length > 0) {
          results.push({ tokens: [], assignments, errors, outputTargets: [...outputTargets] });
          handled = true;
          break;
        }
        tokens = envPrefix.commandTokens;
        index = 0;
        continue;
      }
      if (name === "coproc") {
        let nextIndex = index + 1;
        const possibleName = tokens[nextIndex];
        const following = tokens[nextIndex + 1];
        if (
          possibleName !== undefined
          && SHELL_NAME_PATTERN.test(possibleName)
          && following !== undefined
          && COPROC_COMPOUND_STARTERS.has(following)
        ) {
          nextIndex += 1;
        }
        if (nextIndex >= tokens.length) {
          results.push({
            tokens: tokens.slice(index),
            assignments: [...assignments],
            errors: [...errors],
            outputTargets: [...outputTargets],
          });
          handled = true;
          break;
        }
        index = nextIndex;
        continue;
      }
      const spec = WRAPPER_SPECS[name];
      if (spec !== undefined) {
        const candidates = wrapperOptionCandidateIndices(spec, tokens, index + 1);
        if (candidates === null) {
          results.push({
            tokens: [],
            assignments,
            errors: [...errors, "ambiguous wrapper options exceed guard limit"],
            outputTargets: [...outputTargets],
          });
          handled = true;
          break;
        }
        for (const candidate of candidates) {
          const nextOutputTargets = [...outputTargets, ...candidate.outputTargets];
          if (candidate.index >= tokens.length) {
            results.push({
              tokens: tokens.slice(index),
              assignments: [...assignments],
              errors: [...errors],
              outputTargets: nextOutputTargets,
            });
          } else {
            queue.push({
              tokens,
              index: candidate.index,
              assignments: [...assignments],
              errors: [...errors],
              outputTargets: nextOutputTargets,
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
      results.push({ tokens: tokens.slice(index), assignments, errors, outputTargets });
    }
  }
  if (results.length === 0) {
    return [{ tokens: rawTokens, assignments: [], errors: [], outputTargets: [] }];
  }
  return results;
}

function findSubcommandIndex(tokens: string[], optionsWithValue: Set<string>): number | undefined {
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
  return index < tokens.length ? index : undefined;
}

function findSubcommand(tokens: string[], optionsWithValue: Set<string>): string | undefined {
  const index = findSubcommandIndex(tokens, optionsWithValue);
  if (index === undefined) return undefined;
  return (tokens[index] ?? "").toLowerCase();
}

function blocked(message: string): BashGuardVerdict {
  return { blocked: true, reason: message };
}


function normalizeShellPathToken(token: string, home: string): string {
  const normalizedToken = token.replaceAll(DYNAMIC_EXPANSION_MARKER, "");
  const userHome = process.env.HOME ?? homedir();
  if (normalizedToken === "$PI_KIT_HOME") return home;
  if (normalizedToken.startsWith("$PI_KIT_HOME/")) {
    return `${home}${normalizedToken.slice("$PI_KIT_HOME".length)}`;
  }
  if (normalizedToken === "${PI_KIT_HOME}" || normalizedToken === "${PI_KIT_HOME}/") return home;
  if (normalizedToken.startsWith("${PI_KIT_HOME}/")) {
    return `${home}${normalizedToken.slice("${PI_KIT_HOME}".length)}`;
  }
  if (normalizedToken === "$HOME") return userHome;
  if (normalizedToken.startsWith("$HOME/")) {
    return `${userHome}${normalizedToken.slice("$HOME".length)}`;
  }
  if (normalizedToken === "${HOME}") return userHome;
  if (normalizedToken.startsWith("${HOME}/")) {
    return `${userHome}${normalizedToken.slice("${HOME}".length)}`;
  }
  return normalizedToken;
}

function guardedBashWriteVerdict(
  token: string,
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
  source: string,
): BashGuardVerdict | null {
  if (token.length === 0 || token.startsWith("-")) return null;
  const hasCommandSubstitution = token.includes(COMMAND_SUBSTITUTION_MARKER);
  const hasDynamicExpansion = token.includes(DYNAMIC_EXPANSION_MARKER);
  const cleaned = token.replaceAll(DYNAMIC_EXPANSION_MARKER, "");
  const expanded = normalizeShellPathToken(cleaned, context.home);
  const match = matchGuardedMemoryPath(expanded, context.home, context.sectionBudgets);
  if (match !== null) {
    return blocked(
      `Blocked by the pi-kit memory guard: ${source} writes guarded memory file ${match.relativePath} (cap ${match.cap} chars); use write/edit so content length is checked, move detail to memory/wiki/<page>.md, and mark superseded content`,
    );
  }
  if (hasCommandSubstitution || (hasDynamicExpansion && expanded.includes("$"))) {
    return blocked(
      `Blocked by the pi-kit memory guard: ${source} writes through an unresolved dynamic path expansion; use write/edit so content length is checked, move detail to memory/wiki/<page>.md, and mark superseded content`,
    );
  }
  return null;
}

function reviewerOutputTargetVerdict(target: string | undefined): BashGuardVerdict | null {
  if (target === "/dev/null") return null;
  return blocked(
    `Blocked by the pi-kit reviewer guard: output redirection to ${target === undefined ? "a missing target" : `"${target}"`} is not allowed; only read-only git commands are allowed`,
  );
}

function reviewerOutputRedirectionVerdict(redirections: ShellRedirection[]): BashGuardVerdict | null {
  for (const redirection of redirections) {
    if (redirection.kind !== "output") continue;
    const target = redirection.target;
    if (redirection.operator === ">&" && target !== undefined && (/^\d+$/.test(target) || target === "-")) {
      continue;
    }
    const verdict = reviewerOutputTargetVerdict(target);
    if (verdict !== null) return verdict;
  }
  return null;
}

interface CopyMoveOperands {
  sources: string[];
  destination?: string;
  targetDirectory: boolean;
}

function parseCopyMoveOperands(args: string[]): CopyMoveOperands {
  const operands: string[] = [];
  let targetDirectory: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (arg === "-t" || arg === "--target-directory") {
      targetDirectory = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--target-directory=")) {
      targetDirectory = arg.slice("--target-directory=".length);
      continue;
    }
    if (arg.startsWith("-t") && arg.length > 2) {
      targetDirectory = arg.slice(2);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") continue;
    operands.push(arg);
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

function isDirectoryOperand(
  token: string,
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): boolean {
  if (token.endsWith("/")) return true;
  const expanded = normalizeShellPathToken(token, context.home);
  const resolved = resolveGuardedPath(expanded, context.home);
  if (resolved === null) return false;
  try {
    return statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function sourceBasename(token: string): string {
  const trimmed = token.replace(/\/+$/, "");
  if (trimmed.length === 0) return "";
  return basename(trimmed);
}

function analyzeGuardedCommandWrite(
  name: string,
  args: string[],
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  if (name === "tee") {
    for (const arg of args) {
      const verdict = guardedBashWriteVerdict(arg, context, "tee");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "sed") {
    const inPlace = args.some((arg) => (
      arg === "--in-place"
      || arg.startsWith("--in-place=")
      || /^-[A-Za-z]*i/.test(arg)
    ));
    if (!inPlace) return null;
    for (const arg of args) {
      const verdict = guardedBashWriteVerdict(arg, context, "sed -i");
      if (verdict !== null) return verdict;
    }
    return null;
  }
  if (name === "cp" || name === "mv") {
    const { sources, destination, targetDirectory } = parseCopyMoveOperands(args);
    if (destination === undefined) return null;
    const direct = guardedBashWriteVerdict(destination, context, name);
    if (direct !== null) return direct;
    if (!targetDirectory && !isDirectoryOperand(destination, context)) return null;
    for (const source of sources) {
      const base = sourceBasename(source);
      if (base.length === 0) continue;
      const verdict = guardedBashWriteVerdict(join(destination, base), context, name);
      if (verdict !== null) return verdict;
    }
    return null;
  }
  return null;
}

interface ParsedShellInvocation {
  commandMode: boolean;
  operands: string[];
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
    if (token.length < 2 || (token[0] !== "-" && token[0] !== "+") || token === "-") {
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equalsIndex = body.indexOf("=");
      const name = `--${equalsIndex === -1 ? body : body.slice(0, equalsIndex)}`;
      const hasInlineValue = equalsIndex !== -1;
      if (SHELL_STARTUP_LONG_OPTIONS.has(name)) {
        return { commandMode, operands: [], error: `shell startup/login option ${name} is not allowed` };
      }
      if (SHELL_LONG_OPTIONS_FLAG.has(name)) {
        if (hasInlineValue) {
          return { commandMode, operands: [], error: `shell option ${name} does not take a value` };
        }
        index += 1;
        continue;
      }
      return { commandMode, operands: [], error: `unsupported shell option ${token}` };
    }
    let cursor = 1;
    while (cursor < token.length) {
      const option = token[cursor] ?? "";
      if (SHELL_STARTUP_SHORT_OPTIONS.has(option)) {
        return { commandMode, operands: [], error: `shell interactive/login option -${option} is not allowed` };
      }
      if (option === "c" && token.startsWith("-")) {
        commandMode = true;
        cursor += 1;
        continue;
      }
      if (option === "o" || option === "O") {
        if (cursor + 1 < token.length) {
          cursor = token.length;
          continue;
        }
        if (index + 1 >= args.length) {
          return { commandMode, operands: [], error: `shell option -${option} requires a value` };
        }
        index += 1;
        cursor = token.length;
        continue;
      }
      cursor += 1;
    }
    index += 1;
  }
  return { commandMode, operands: args.slice(index) };
}

function isStdinRedirection(redirection: ShellRedirection): boolean {
  if (redirection.descriptor !== "" && redirection.descriptor !== "0") return false;
  return redirection.operator === "<"
    || redirection.operator === "<&"
    || redirection.operator === "<<"
    || redirection.operator === "<<-"
    || redirection.operator === "<<<"
    || redirection.operator === "<>";
}

function analyzeOrchestratorNestedScript(
  script: string,
  label: string,
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  if (isDynamicScriptText(script)) {
    return blocked(
      `Blocked by the pi-kit orchestrator guard: dynamic ${label} shell script text is not allowed`,
    );
  }
  const nestedVerdict = analyzeBashCommand(script, "orchestrator", context);
  return nestedVerdict.blocked ? nestedVerdict : null;
}

function analyzeOrchestratorShell(
  name: string,
  args: string[],
  redirections: ShellRedirection[],
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  const invocation = parseShellInvocation(args);
  if (invocation.error !== undefined) {
    return blocked(`Blocked by the pi-kit orchestrator guard: ${invocation.error}`);
  }
  if (invocation.commandMode) {
    const nested = invocation.operands[0];
    if (nested === undefined || nested.trim() === "") {
      return blocked(`Blocked by the pi-kit orchestrator guard: shell ${name} -c requires a command`);
    }
    return analyzeOrchestratorNestedScript(nested, `${name} -c`, context);
  }
  if (invocation.operands.length > 0) {
    return blocked(
      `Blocked by the pi-kit orchestrator guard: shell script execution (${invocation.operands[0]}) is not allowed; run commands directly`,
    );
  }
  const stdinRedirections = redirections.filter(isStdinRedirection);
  const lastStdin = stdinRedirections[stdinRedirections.length - 1];
  if (lastStdin !== undefined && lastStdin.operator === "<<<") {
    const nested = lastStdin.target;
    if (nested === undefined) {
      return blocked(`Blocked by the pi-kit orchestrator guard: shell ${name} here-string requires a script`);
    }
    return analyzeOrchestratorNestedScript(nested, `${name} here-string`, context);
  }
  if (lastStdin !== undefined) {
    return blocked(
      `Blocked by the pi-kit orchestrator guard: shell ${name} input redirection is not allowed; run commands directly`,
    );
  }
  return blocked(`Blocked by the pi-kit orchestrator guard: interactive shell ${name} is not allowed`);
}

function analyzeOrchestratorSegment(
  segment: ShellSegment,
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  for (const redirection of segment.redirections) {
    if (redirection.kind !== "output") continue;
    const target = redirection.target;
    if (target === undefined) continue;
    const verdict = guardedBashWriteVerdict(target, context, "output redirection");
    if (verdict !== null) return verdict;
  }
  for (const prefix of resolvePrefixes(segment.tokens)) {
    if (prefix.errors.length > 0) {
      return blocked(
        `Blocked by the pi-kit orchestrator guard: ${prefix.errors[0] ?? "invalid env option"}`,
      );
    }
    for (const target of prefix.outputTargets) {
      const verdict = guardedBashWriteVerdict(target, context, "time -o");
      if (verdict !== null) return verdict;
    }
    const tokens = prefix.tokens;
    if (tokens.length === 0) continue;
    const commandToken = tokens[0] ?? "";
    if (commandToken.includes(COMMAND_SUBSTITUTION_MARKER)) {
      return blocked(
        "Blocked by the pi-kit orchestrator guard: command substitution in command position is not allowed",
      );
    }
    if (isDynamicCommandToken(commandToken)) {
      return blocked(
        "Blocked by the pi-kit orchestrator guard: dynamic variable expansion in command position is not allowed",
      );
    }
    const name = commandName(commandToken);
    const args = tokens.slice(1);
    if (name === "find") {
      const findVerdict = analyzeFindExec(args, "orchestrator", context);
      if (findVerdict !== null) return findVerdict;
      continue;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      const nestedVerdict = analyzeOrchestratorShell(name, args, segment.redirections, context);
      if (nestedVerdict !== null) return nestedVerdict;
      continue;
    }
    if (name === "eval") {
      return blocked("Blocked by the pi-kit orchestrator guard: eval is not allowed");
    }
    if (name === "source" || name === ".") {
      return blocked("Blocked by the pi-kit orchestrator guard: sourcing scripts is not allowed");
    }
    const verdict = analyzeGuardedCommandWrite(name, args, context);
    if (verdict !== null) return verdict;
  }
  return null;
}

function isForbiddenGitGlobalLongOption(name: string): boolean {
  if (name.length === 0) return false;
  for (const option of GIT_FORBIDDEN_GLOBAL_OPTIONS) {
    if (option.startsWith("--") && option.startsWith(`--${name}`)) return true;
  }
  return false;
}

function forbiddenGitGlobalOption(args: string[]): string | undefined {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "--" || !token.startsWith("-")) return undefined;
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equalsIndex = body.indexOf("=");
      const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
      if (isForbiddenGitGlobalLongOption(name)) return token;
    } else if (token.startsWith("-c")) {
      return token;
    }
    if (GIT_OPTIONS_WITH_VALUE.has(token)) index += 2;
    else index += 1;
  }
  return undefined;
}

function isForbiddenReviewerLongOption(name: string): boolean {
  if (name.length === 0) return false;
  for (const option of GIT_FORBIDDEN_REVIEWER_OPTIONS) {
    if (option.startsWith(`--${name}`)) return true;
  }
  return false;
}

function grepLongOptionTakesValue(name: string): boolean {
  if (GIT_GREP_LONG_OPTIONS_WITH_VALUE.has(`--${name}`)) return true;
  const matches = [...GIT_GREP_LONG_OPTIONS_WITH_VALUE].filter((option) => option.slice(2).startsWith(name));
  return matches.length === 1;
}

function forbiddenReviewerOption(args: string[], subcommand: string): string | undefined {
  const subcommandIndex = findSubcommandIndex(args, GIT_OPTIONS_WITH_VALUE);
  if (subcommandIndex === undefined) return undefined;
  let index = subcommandIndex + 1;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "--") break;
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equalsIndex = body.indexOf("=");
      const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
      if (isForbiddenReviewerLongOption(name)) return token;
      if (subcommand === "grep") {
        if (equalsIndex !== -1) {
          index += 1;
          continue;
        }
        if (grepLongOptionTakesValue(name)) {
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      if (subcommand === "grep") {
        let cursor = 1;
        let consumesNext = false;
        while (cursor < token.length) {
          const option = token[cursor] ?? "";
          if (option === "O") return token;
          if (GIT_GREP_SHORT_OPTIONS_WITH_VALUE.has(option)) {
            if (cursor === token.length - 1) consumesNext = true;
            break;
          }
          cursor += 1;
        }
        index += consumesNext ? 2 : 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (subcommand === "grep") {
      if (token === "(" || token === ")") {
        index += 1;
        continue;
      }
      break;
    }
    index += 1;
  }
  return undefined;
}

function findOptionArgumentCount(token: string): number {
  if (FIND_OPTIONS_WITH_TWO_ARGUMENTS.has(token)) return 2;
  if (FIND_OPTIONS_WITH_ONE_ARGUMENT.has(token)) return 1;
  if (/^-newer[aBcm][aBcmt]$/.test(token)) return 1;
  return 0;
}

function analyzeFindExec(
  args: string[],
  mode: BashGuardMode,
  context?: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (FIND_EXEC_OPTIONS.has(token)) {
      let end = index + 1;
      while (
        end < args.length
        && args[end] !== ";"
        && !(args[end] === "+" && end > index + 1 && args[end - 1] === "{}")
      ) {
        end += 1;
      }
      if (end > index + 1) {
        const nestedTokens = args.slice(index + 1, end);
        const verdict = mode === "orchestrator" && context !== undefined
          ? analyzeOrchestratorSegment({ tokens: nestedTokens, redirections: [] }, context)
          : analyzeSegment(nestedTokens, mode);
        if (verdict !== null) return verdict;
      }
      index = end + 1;
      continue;
    }
    index += 1 + findOptionArgumentCount(token);
  }
  return null;
}

function analyzeResolvedPrefix(prefixes: ResolvedPrefix, mode: BashGuardMode): BashGuardVerdict | null {
  if (prefixes.errors.length > 0) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: ${prefixes.errors[0] ?? "invalid env option"}`,
    );
  }
  if (mode === "reviewer") {
    for (const target of prefixes.outputTargets) {
      const verdict = reviewerOutputTargetVerdict(target);
      if (verdict !== null) return verdict;
    }
    if (prefixes.assignments.length > 0) {
      const assignment = prefixes.assignments[0] ?? "";
      return blocked(`Blocked by the pi-kit reviewer guard: environment assignment "${assignment}" is not allowed`);
    }
  }
  const tokens = prefixes.tokens;
  if (tokens.length === 0) return null;
  if ((tokens[0] ?? "").includes(COMMAND_SUBSTITUTION_MARKER)) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: command substitution in command position is not allowed`,
    );
  }
  if (isDynamicCommandToken(tokens[0] ?? "")) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: dynamic variable expansion in command position is not allowed`,
    );
  }
  const name = commandName(tokens[0] ?? "");
  const args = tokens.slice(1);

  if (name === "find") {
    const findVerdict = analyzeFindExec(args, mode);
    if (findVerdict !== null) return findVerdict;
  }

  if (SHELL_INTERPRETERS.has(name)) {
    const invocation = parseShellInvocation(args);
    if (invocation.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: ${invocation.error}`);
    }
    if (invocation.commandMode) {
      const nested = invocation.operands[0];
      if (nested === undefined || nested.trim() === "") {
        return blocked(`Blocked by the pi-kit ${mode} guard: shell ${name} -c requires a command`);
      }
      if (isDynamicScriptText(nested)) {
        return blocked(
          `Blocked by the pi-kit ${mode} guard: dynamic shell -c script text is not allowed`,
        );
      }
      const nestedVerdict = analyzeBashCommand(nested, mode);
      return nestedVerdict.blocked ? nestedVerdict : null;
    }
    if (invocation.operands.length > 0) {
      return blocked(
        `Blocked by the pi-kit ${mode} guard: shell script execution (${invocation.operands[0]}) is not allowed; run commands directly`,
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
      const forbiddenOption = forbiddenReviewerOption(args, subcommand);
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

function analyzeSegment(rawTokens: string[], mode: BashGuardMode): BashGuardVerdict | null {
  for (const prefixes of resolvePrefixes(rawTokens)) {
    const verdict = analyzeResolvedPrefix(prefixes, mode);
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
  if (mode === "orchestrator") {
    const resolvedContext = {
      home: context.home ?? resolve(process.env.PI_KIT_HOME ?? `${homedir()}/.pi-kit`),
      sectionBudgets: resolveMemoryContextSectionBudgets(context.sectionBudgets),
    };
    for (const segment of tokenized.segments) {
      const verdict = analyzeOrchestratorSegment(segment, resolvedContext);
      if (verdict !== null) return verdict;
    }
    return { blocked: false };
  }
  for (const segment of tokenized.segments) {
    if (mode === "reviewer") {
      const redirectionVerdict = reviewerOutputRedirectionVerdict(segment.redirections);
      if (redirectionVerdict !== null) return redirectionVerdict;
    }
    const verdict = analyzeSegment(segment.tokens, mode);
    if (verdict !== null) return verdict;
  }
  return { blocked: false };
}
