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
const SHELL_STARTUP_ENV_VARS = new Set(["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS"]);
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
const COMMAND_SUBSTITUTION_MARKER = "\u0000";
const MAX_ENV_SPLIT_EXPANSIONS = 32;
const MAX_PREFIX_CANDIDATES = 64;
const MAX_PREFIX_STATES = 256;

interface TokenizedCommand {
  segments: string[][];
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
  assignments: string[];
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

function tokenize(command: string): TokenizedCommand {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let hasToken = false;
  let tokenQuoted = false;
  let error: string | undefined;
  const pendingHeredocDelimiters: PendingHeredoc[] = [];
  let pendingHeredocOperator: { stripTabs: boolean } | null = null;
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
      token = "";
      hasToken = false;
      tokenQuoted = false;
    }
  };
  const endSegment = (): void => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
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
    token += COMMAND_SUBSTITUTION_MARKER;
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
    { tokens: rawTokens, index: 0, assignments: [], errors: [], envRounds: 0 },
  ];
  const seen = new Set<string>();
  let processed = 0;
  while (queue.length > 0) {
    const state = queue.pop();
    if (state === undefined) break;
    processed += 1;
    if (processed > MAX_PREFIX_STATES) {
      return [{ tokens: [], assignments: [], errors: ["ambiguous prefix options exceed guard limit"] }];
    }
    const key = JSON.stringify([
      state.tokens,
      state.index,
      state.assignments,
      state.errors,
      state.envRounds,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    let tokens = state.tokens;
    let index = state.index;
    let envRounds = state.envRounds;
    const assignments = [...state.assignments];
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
            assignments,
            errors: [...errors, "env recursion limit exceeded"],
          });
          handled = true;
          break;
        }
        const envPrefix = parseEnvPrefix(tokens, index + 1);
        assignments.push(...envPrefix.assignments);
        errors.push(...envPrefix.errors);
        if (errors.length > 0) {
          results.push({ tokens: [], assignments, errors });
          handled = true;
          break;
        }
        tokens = envPrefix.commandTokens;
        index = 0;
        continue;
      }
      const spec = WRAPPER_SPECS[name];
      if (spec !== undefined) {
        const nextIndices = wrapperOptionCandidateIndices(spec, tokens, index + 1);
        if (nextIndices === null) {
          results.push({
            tokens: [],
            assignments,
            errors: [...errors, "ambiguous wrapper options exceed guard limit"],
          });
          handled = true;
          break;
        }
        for (const nextIndex of nextIndices) {
          if (nextIndex >= tokens.length) {
            results.push({
              tokens: tokens.slice(index),
              assignments: [...assignments],
              errors: [...errors],
            });
          } else {
            queue.push({
              tokens,
              index: nextIndex,
              assignments: [...assignments],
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
      results.push({ tokens: tokens.slice(index), assignments, errors });
    }
  }
  if (results.length === 0) {
    return [{ tokens: rawTokens, assignments: [], errors: [] }];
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

function hasUnsupportedPathExpansion(token: string, home: string): boolean {
  const normalized = normalizeShellPathToken(token, home);
  return (
    normalized.includes(COMMAND_SUBSTITUTION_MARKER)
    || normalized.includes("$")
    || normalized.includes("`")
  );
}

function normalizeShellPathToken(token: string, home: string): string {
  const userHome = process.env.HOME ?? homedir();
  if (token === "$PI_KIT_HOME") return home;
  if (token.startsWith("$PI_KIT_HOME/")) return `${home}${token.slice("$PI_KIT_HOME".length)}`;
  if (token === "${PI_KIT_HOME}" || token === "${PI_KIT_HOME}/") return home;
  if (token.startsWith("${PI_KIT_HOME}/")) return `${home}${token.slice("${PI_KIT_HOME}".length)}`;
  if (token === "$HOME") return userHome;
  if (token.startsWith("$HOME/")) return `${userHome}${token.slice("$HOME".length)}`;
  if (token === "${HOME}") return userHome;
  if (token.startsWith("${HOME}/")) return `${userHome}${token.slice("${HOME}".length)}`;
  return token;
}

function guardedBashWriteVerdict(
  token: string,
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
  source: string,
): BashGuardVerdict | null {
  if (token.length === 0 || token.startsWith("-")) return null;
  if (hasUnsupportedPathExpansion(token, context.home)) {
    return blocked(
      `Blocked by the pi-kit orchestrator guard: ${source} target "${token}" uses an unsupported dynamic expansion`,
    );
  }
  const expanded = normalizeShellPathToken(token, context.home);
  const match = matchGuardedMemoryPath(expanded, context.home, context.sectionBudgets);
  if (match === null) return null;
  return blocked(
    `Blocked by the pi-kit memory guard: ${source} writes guarded memory file ${match.relativePath} (cap ${match.cap} chars); use write/edit so content length is checked, move detail to memory/wiki/<page>.md, and mark superseded content`,
  );
}

function redirectionOperatorKind(token: string): "input" | "output" | null {
  const operator = token.replace(/^(?:\d+|\{[^}]+\})/, "");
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

function redirectionTargets(tokens: string[]): string[] {
  const targets: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const kind = redirectionOperatorKind(tokens[index] ?? "");
    if (kind === null) continue;
    const target = tokens[index + 1];
    if (target === undefined) continue;
    if (redirectionOperatorKind(target) !== null) continue;
    index += 1;
    if (kind === "output") targets.push(target);
  }
  return targets;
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

function analyzeOrchestratorSegment(
  rawTokens: string[],
  context: Required<Pick<BashGuardContext, "home">> & { sectionBudgets: MemoryContextSectionBudgets },
): BashGuardVerdict | null {
  for (const target of redirectionTargets(rawTokens)) {
    const verdict = guardedBashWriteVerdict(target, context, "output redirection");
    if (verdict !== null) return verdict;
  }
  for (const prefix of resolvePrefixes(rawTokens)) {
    const tokens = prefix.tokens;
    if (tokens.length === 0) continue;
    const name = commandName(tokens[0] ?? "");
    const args = tokens.slice(1);
    if (SHELL_INTERPRETERS.has(name)) {
      const shell = parseShellInvocation(args);
      if (shell.error !== undefined) {
        return blocked(`Blocked by the pi-kit orchestrator guard: ${name} ${shell.error}`);
      }
      if (shell.nestedCommand !== undefined) {
        const nestedVerdict = analyzeBashCommand(shell.nestedCommand, "orchestrator", context);
        if (nestedVerdict.blocked) return nestedVerdict;
      }
      continue;
    }
    const verdict = analyzeGuardedCommandWrite(name, args, context);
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

function analyzeFindExec(args: string[], mode: BashGuardMode): BashGuardVerdict | null {
  for (let index = 0; index < args.length; index += 1) {
    if (!FIND_EXEC_OPTIONS.has(args[index] ?? "")) continue;
    let end = index + 1;
    while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
    if (end > index + 1) {
      const verdict = analyzeSegment(args.slice(index + 1, end), mode);
      if (verdict !== null) return verdict;
    }
    index = end;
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

function forbiddenStartupEnvironmentCommand(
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
        `Blocked by the pi-kit developer guard: startup environment ${name} ${variable} is not allowed`,
      );
    }
  }
  return null;
}

function analyzeResolvedPrefix(prefixes: ResolvedPrefix, mode: BashGuardMode): BashGuardVerdict | null {
  if (prefixes.errors.length > 0) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: ${prefixes.errors[0] ?? "invalid env option"}`,
    );
  }
  if (mode === "reviewer" && prefixes.assignments.length > 0) {
    const assignment = prefixes.assignments[0] ?? "";
    return blocked(`Blocked by the pi-kit reviewer guard: environment assignment "${assignment}" is not allowed`);
  }
  if (mode === "developer") {
    for (const assignment of prefixes.assignments) {
      const variable = assignmentVariableName(assignment);
      if (variable !== undefined && SHELL_STARTUP_ENV_VARS.has(variable)) {
        return blocked(
          `Blocked by the pi-kit developer guard: startup environment assignment "${assignment}" is not allowed`,
        );
      }
    }
  }
  const tokens = prefixes.tokens;
  if (tokens.length === 0) return null;
  if ((tokens[0] ?? "").includes(COMMAND_SUBSTITUTION_MARKER)) {
    return blocked(
      `Blocked by the pi-kit ${mode} guard: command substitution in command position is not allowed`,
    );
  }
  const name = commandName(tokens[0] ?? "");
  const args = tokens.slice(1);

  if (name === "find") {
    const findVerdict = analyzeFindExec(args, mode);
    if (findVerdict !== null) return findVerdict;
  }

  if (SHELL_INTERPRETERS.has(name)) {
    const shell = parseShellInvocation(args);
    if (shell.error !== undefined) {
      return blocked(`Blocked by the pi-kit ${mode} guard: ${name} ${shell.error}`);
    }
    if (shell.nestedCommand !== undefined) {
      const nestedVerdict = analyzeBashCommand(shell.nestedCommand, mode);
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
  if (mode === "developer") {
    const startupVerdict = forbiddenStartupEnvironmentCommand(name, args);
    if (startupVerdict !== null) return startupVerdict;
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
      for (const token of segment) {
        if (redirectionOperatorKind(token) === "output") {
          return blocked(
            `Blocked by the pi-kit reviewer guard: write redirection "${token}" is not allowed`,
          );
        }
      }
    }
    const verdict = analyzeSegment(segment, mode);
    if (verdict !== null) return verdict;
  }
  return { blocked: false };
}
