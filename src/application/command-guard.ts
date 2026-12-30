export interface CommandGuardVerdict { blocked: boolean; reason?: string; }
type Token = { kind: "w" | "o"; value: string; dynamic: boolean; ansi: boolean };
const word = (value: string, dynamic = false, ansi = false): Token => ({ kind: "w", value, dynamic, ansi });
const op = (value: string): Token => ({ kind: "o", value, dynamic: false, ansi: false });
const GIT_SUBS = new Set("status diff log show blame rev-parse ls-files ls-tree cat-file merge-base describe grep shortlog for-each-ref show-ref branch tag remote".split(" "));
const GIT_GLOBAL_FLAGS = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs", "--no-replace-objects"]);
const GIT_BAD_FLAGS = ["--output", "--ext-diff", "--textconv", "--open-files-in-pager", "--filters"];
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const CONTROL = new Set("if then elif else fi for while until do done in ! { } esac".split(" "));
const SEPS = new Set(["\n", ";", ";;", ";&", ";;&", "&&", "||", "|", "|&", "&", "(", ")"]);
const REDIRS = new Set([">", ">>", ">|", "<", "<<", "<<-", "<>", ">&", "<&", "&>", "&>>"]);
const ENV_LONG = ["--ignore-environment", "--unset", "--chdir", "--argv0", "--split-string", "--null"];
const ENV_FLAGS = new Set(["--ignore-environment", "--null"]);
const XARGS_VALUE = ["--max-args", "--max-chars", "--delimiter", "--arg-file", "--process-slot-var", "--max-procs"];
const XARGS_OPTIONAL = ["--eof", "--replace", "--max-lines"];
const XARGS_FLAGS = ["--null", "--no-run-if-empty", "--verbose", "--interactive", "--exit", "--open-tty", "--show-limits", "--help", "--version"];
interface OptSpec { shortValue: string; shortFlags: string; longValue: string[]; longFlags: string[]; optionalLong?: string[]; operands?: number; }
const WRAPPERS: Record<string, OptSpec> = { exec: { shortValue: "a", shortFlags: "cl", longValue: [], longFlags: [] },
  time: { shortValue: "fo", shortFlags: "apvq", longValue: ["--format", "--output"], longFlags: ["--append", "--portability", "--verbose", "--quiet"] },
  nice: { shortValue: "n", shortFlags: "", longValue: ["--adjustment"], longFlags: ["--help", "--version"] },
  nohup: { shortValue: "", shortFlags: "", longValue: [], longFlags: ["--help", "--version"] },
  timeout: { shortValue: "sk", shortFlags: "v", longValue: ["--signal", "--kill-after"], longFlags: ["--preserve-status", "--foreground", "--verbose"], operands: 1 },
  stdbuf: { shortValue: "ioe", shortFlags: "", longValue: ["--input", "--output", "--error"], longFlags: [] },
  setsid: { shortValue: "", shortFlags: "", longValue: [], longFlags: ["--ctty", "--fork", "--wait"] },
  ionice: { shortValue: "cn", shortFlags: "t", longValue: ["--class", "--classdata"], longFlags: ["--ignore"] }, };
const baseName = (v: string): string => v.replace(/\/+$/, "").split("/").pop() ?? "";
const isOption = (v: string): boolean => v.startsWith("-") && v !== "-" && v !== "--";
const isAssignment = (v: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(v);
const longParts = (v: string): [string, string | undefined] => { const e = v.indexOf("="); return e < 0 ? [v, undefined] : [v.slice(0, e), v.slice(e + 1)]; };
const commandSyntaxReason = (token: Token): string | null => { if (token.dynamic) return "dynamic command position is not analyzable";
  if (token.ansi) return "ANSI-C escape in command position is not analyzable";
  if (/[*?]|\[[^\]]*\]/.test(token.value)) return "glob expansion in command position is not analyzable";
  if (/[{}]/.test(token.value)) return "brace expansion in command position is not analyzable";
  return null; };
const matchLong = (option: string, names: readonly string[]): string | null => { if (names.includes(option)) return option;
  const m = option.length < 4 ? [] : names.filter((name) => name.startsWith(option));
  return m.length === 1 ? m[0]! : null; };
const skipBacktick = (input: string, start: number): { content: string; end: number } | null => { for (let i = start; i < input.length; i += input[i] === "\\" ? 2 : 1) if (input[i] === "`") return { content: input.slice(start, i), end: i + 1 };
  return null; };
function readSubstitution(input: string, start: number): { content: string; end: number } | null { let depth = 1, quote = "", i = start + 2; const begin = i;
  while (i < input.length) { const ch = input[i]!;
    if (quote === "'") { if (ch === "'") quote = ""; i += 1; continue; }
    if (quote === '"' && ch !== "\\" && ch !== '"' && ch !== "`") { i += 1; continue; }
    if (quote === '"' && ch === '"') { quote = ""; i += 1; continue; }
    if (ch === "\\") { i += 2; continue; }
    if (quote === "" && (ch === "'" || ch === '"')) { quote = ch; i += 1; continue; }
    if (ch === "`") { const nested = skipBacktick(input, i + 1); if (nested === null) return null; i = nested.end; continue; }
    if (quote === "") { if (ch === "(") depth += 1; if (ch === ")" && --depth === 0) return { content: input.slice(begin, i), end: i + 1 }; }
    i += 1; }
  return null; }
function decodeAnsiC(body: string): string | null { const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"' };
  let out = "";
  for (let i = 0; i < body.length; i += 1) { const ch = body[i]!, next = body[i + 1];
    if (ch !== "\\" || next === undefined) { out += ch; continue; }
    if (simple[next] !== undefined) { out += simple[next]; i += 1; continue; }
    if (next === "x" && /^[0-9a-fA-F]{2}/.test(body.slice(i + 2))) { out += String.fromCharCode(Number.parseInt(body.slice(i + 2, i + 4), 16)); i += 3; continue; }
    return null; }
  return out; }
function lexShell(input: string): { tokens: Token[]; subs: string[]; error?: string } { const tokens: Token[] = [], subs: string[] = [];
  let value = "", dynamic = false, started = false, ansi = false, error: string | undefined, i = 0;
  const pushWord = (): void => { if (!started) return; tokens.push(word(value, dynamic, ansi)); value = ""; dynamic = false; started = false; ansi = false; };
  const pushOp = (name: string): void => { pushWord(); tokens.push(op(name)); };
  const addVar = (at: number): number => { dynamic = true; started = true; const next = input[at + 1];
    if (next !== "{") return at + (next !== undefined && /[A-Za-z0-9_@*#?$!-]/.test(next) ? 2 : 1);
    for (let depth = 1, j = at + 2; j < input.length; j += input[j] === "\\" ? 2 : 1) { const ch = input[j]!;
      if (ch === "{") depth += 1;
      if (ch === "}" && --depth === 0) { const inner = lexShell(input.slice(at + 2, j));
        if (inner.error !== undefined) error = inner.error;
        subs.push(...inner.subs); return j + 1; } }
    error = "unterminated variable expansion"; return input.length; };
  const readSub = (kind: string): void => { const sub = kind === "$" ? readSubstitution(input, i) : skipBacktick(input, i + 1);
    if (sub === null) { error = `unterminated ${kind === "$" ? "command" : "backtick"} substitution`; return; }
    subs.push(sub.content); dynamic = true; i = sub.end; };
  const readDouble = (): void => { started = true; i += 1;
    while (i < input.length && input[i] !== '"') { const inner = input[i]!;
      if (inner === "\\" && i + 1 < input.length) { if (input[i + 1] !== "\n") value += input[i + 1]; i += 2; continue; }
      if (inner === "$" && input[i + 1] !== "(") { const end = addVar(i); if (error !== undefined) return; i = end; continue; }
      if (inner === "$" || inner === "`") { readSub(inner); continue; }
      value += inner; i += 1; }
    if (i >= input.length) error = "unterminated double quote"; else i += 1; };
  while (i < input.length && error === undefined) { const ch = input[i]!;
    if (ch === "\n" || /\s/.test(ch)) { if (ch === "\n") pushOp("\n"); else pushWord(); i += 1; continue; }
    if (ch === "#" && !started) { while (i < input.length && input[i] !== "\n") i += 1; continue; }
    if (ch === "\\") { if (input[i + 1] === "\n") { i += 2; continue; } if (i + 1 < input.length) value += input[i + 1]; started = true; i += 2; continue; }
    if (ch === "'") { const end = input.indexOf("'", i + 1); if (end < 0) { error = "unterminated single quote"; break; } value += input.slice(i + 1, end); started = true; i = end + 1; continue; }
    if (ch === '"') { readDouble(); continue; }
    if (ch === "$" && input[i + 1] === "'") { let j = i + 2, body = "";
      while (j < input.length && input[j] !== "'") { if (input[j] === "\\" && j + 1 < input.length) { body += input[j]! + input[j + 1]!; j += 2; } else { body += input[j]!; j += 1; } }
      if (j >= input.length) { error = "unterminated $'...' quote"; break; }
      const decoded = decodeAnsiC(body);
      if (decoded === null) { error = "unsupported ANSI-C escape"; break; }
      value += decoded; ansi = true; started = true; i = j + 1; continue; }
    if (ch === "$" && input[i + 1] !== "(") { const end = addVar(i); if (error !== undefined) break; i = end; continue; }
    if (ch === "$" || ch === "`") { readSub(ch); started = true; continue; }
    const three = input.slice(i, i + 3), two = input.slice(i, i + 2);
    const operator = ["<<-", "&>>", ";;&"].includes(three) ? three
      : ["&&", "||", "|&", ";;", ";&", "<<", ">>", "<>", ">|", ">&", "<&", "&>"].includes(two) ? two
        : [";", "|", "&", "(", ")", "<", ">"].includes(ch) ? ch : null;
    if (operator !== null) { if ((operator.startsWith(">") || operator.startsWith("<") || operator.startsWith("&>")) && /^\d+$/.test(value)) { value = ""; started = false; }
      pushOp(operator); i += operator.length; continue; }
    value += ch; started = true; i += 1; }
  if (error === undefined) pushWord();
  return error === undefined ? { tokens, subs } : { tokens, subs, error }; }
function splitEnvString(input: string): Token[] { const tokens: Token[] = []; let value = "", dynamic = false, started = false, i = 0;
  const push = (): void => { if (!started) return; tokens.push(word(value, dynamic)); value = ""; dynamic = false; started = false; };
  const skipVar = (at: number): number => { dynamic = true; started = true;
    if (input[at + 1] === "{") { const end = input.indexOf("}", at + 2); return end < 0 ? input.length : end + 1; }
    return at + 2; };
  while (i < input.length) { const ch = input[i]!;
    if (ch === "\\") { const next = input[i + 1]; if (next === undefined || next === "c") break; if (next === "_") { push(); i += 2; continue; } value += next; started = true; i += 2; continue; }
    if (ch === "'") { const end = input.indexOf("'", i + 1); value += input.slice(i + 1, end < 0 ? input.length : end); started = true; i = end < 0 ? input.length : end + 1; continue; }
    if (ch === '"') { started = true; i += 1;
      while (i < input.length && input[i] !== '"') { if (input[i] === "\\" && i + 1 < input.length) { value += input[i + 1]!; i += 2; continue; }
        if (input[i] === "$") { i = skipVar(i); continue; }
        value += input[i]!; i += 1; }
      if (i < input.length) i += 1;
      continue; }
    if (ch === "#" && !started) break;
    if (/\s/.test(ch)) { push(); i += 1; continue; }
    if (ch === "$") { i = skipVar(i); continue; }
    value += ch; started = true; i += 1; }
  push(); return tokens; }
function parseOptions(args: Token[], start: number, spec: OptSpec, label: string): { index: number } | { error: string } { let i = start;
  while (i < args.length) { const token = args[i]!, value = token.value;
    if (token.dynamic) return { error: `dynamic ${label} argument is not analyzable` };
    if (value === "--") return { index: i + 1 };
    if (!isOption(value)) break;
    if (value.startsWith("--")) { const [option, attached] = longParts(value), canonical = matchLong(option, [...spec.longValue, ...spec.longFlags, ...(spec.optionalLong ?? [])]);
      if (canonical === null) return { error: `${label} option ${option} is not analyzable` };
      if (spec.longValue.includes(canonical) && attached === undefined) { const next = args[i + 1];
        if (next === undefined || next.dynamic) return { error: `${label} ${canonical} requires a static value` };
        i += 2;
      } else i += 1;
      continue; }
    let j = 1, consumedNext = false;
    while (j < value.length) { const ch = value[j]!;
      if (spec.shortValue.includes(ch)) { if (j === value.length - 1) { const next = args[i + 1]; if (next === undefined || next.dynamic) return { error: `${label} -${ch} requires a static value` }; consumedNext = true; }
        j = value.length;
      } else if (spec.shortFlags.includes(ch) || /^[0-9]$/.test(ch)) j += 1;
      else return { error: `${label} option -${ch} is not analyzable` }; }
    i += consumedNext ? 2 : 1; }
  return { index: i }; }
function parseXargs(args: Token[]): { index: number; replacement: string | null } | { error: string } { let i = 0, replacement: string | null = null;
  while (i < args.length) { const token = args[i]!, value = token.value;
    if (token.dynamic) return { error: "dynamic xargs argument is not analyzable" };
    if (value === "--") return { index: i + 1, replacement };
    if (!isOption(value)) return { index: i, replacement };
    if (value.startsWith("--")) { const [option, attached] = longParts(value), canonical = matchLong(option, [...XARGS_VALUE, ...XARGS_OPTIONAL, ...XARGS_FLAGS]);
      if (canonical === null) return { error: `xargs option ${option} is not analyzable` };
      if (XARGS_VALUE.includes(canonical)) { let argValue = attached;
        if (argValue === undefined) { const next = args[i + 1]; if (next === undefined || next.dynamic) return { error: `xargs ${canonical} requires a static value` }; argValue = next.value; i += 1; }
        i += 1; continue; }
      if (canonical === "--replace") { replacement = attached === undefined ? "{}" : attached;
        if (replacement === "") return { error: "xargs replacement cannot be empty" }; }
      i += 1; continue; }
    let j = 1;
    while (j < value.length) { const ch = value[j]!;
      if ("adEILnPs".includes(ch)) { let argValue = value.slice(j + 1);
        if (argValue.length === 0) { const next = args[i + 1]; if (next === undefined || next.dynamic) return { error: `xargs -${ch} requires a static value` }; argValue = next.value; i += 1; }
        if (ch === "I") { replacement = argValue; if (replacement === "") return { error: "xargs replacement cannot be empty" }; }
        j = value.length; break; }
      if (ch === "i") { const attached = value.slice(j + 1);
        replacement = attached.length === 0 ? "{}" : attached;
        if (replacement === "") return { error: "xargs replacement cannot be empty" };
        j = value.length; break; }
      if (ch === "l" || ch === "e") { j = value.length; break; }
      if ("0oprtx".includes(ch)) { j += 1; continue; }
      return { error: `xargs option -${ch} is not analyzable` }; }
    i += 1; }
  return { index: i, replacement }; }
function checkGit(args: Token[]): string | null { let i = 0;
  while (i < args.length) { const token = args[i]!, value = token.value;
    if (token.dynamic) return "dynamic git invocation is not analyzable";
    if (value === "--") { i += 1; break; }
    if (!isOption(value)) break;
    if (value === "-C") { const next = args[i + 1];
      if (next === undefined || next.dynamic) return "git -C requires a static path";
      i += 2; continue; }
    if (value.startsWith("-C") && value.length > 2) { i += 1; continue; }
    if (!GIT_GLOBAL_FLAGS.has(value)) return `git global option ${value} is not allowed`;
    i += 1; }
  const sub = args[i];
  if (sub === undefined) return "git requires an allowlisted read-only subcommand";
  if (sub.dynamic) return "dynamic git subcommand is not analyzable";
  if (!GIT_SUBS.has(sub.value)) return `git subcommand ${sub.value || "(empty)"} is not allowlisted`;
  const rest = args.slice(i + 1);
  if (rest.some((token) => token.dynamic)) return "dynamic git arguments are not analyzable";
  if (sub.value === "branch") return checkBranchOrTag(rest, "branch");
  if (sub.value === "tag") return checkBranchOrTag(rest, "tag");
  if (sub.value === "remote") return checkRemote(rest);
  for (const token of rest) { if (!isOption(token.value)) continue;
    const [option] = longParts(token.value);
    if (option === "-O" || option.startsWith("-O")) return "git flag -O is not allowed";
    if (GIT_BAD_FLAGS.some((flag) => flag === option || (option.startsWith("--") && flag.startsWith(option)))) return `git flag ${option} is not allowed`; }
  return null; }
function checkBranchOrTag(args: Token[], kind: "branch" | "tag"): string | null { const valueOptions = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort"]);
  const flags = new Set(["--list", "--all", "--remotes", "--verbose", "--show-current", "--color", "--no-color", "--abbrev", "--no-abbrev", "--column", "--no-column", "--ignore-case", "--no-ignore-case", "--omit-empty", "-a", "-r", "-v", "-vv", "-l", "-i"]);
  let list = false, positionals = 0;
  for (let i = 0; i < args.length; i += 1) { const value = args[i]!.value;
    if (value === "--") { positionals += args.length - i - 1; break; }
    if (!isOption(value)) { positionals += 1; continue; }
    const [option, attached] = longParts(value);
    if (flags.has(option)) { if (option === "--list" || option === "-l") list = true; continue; }
    if (valueOptions.has(option)) { if (attached === undefined) i += 1; continue; }
    return `git ${kind} option ${option} is not allowed`; }
  return positionals > 0 && !list ? `git ${kind} may only list existing refs` : null; }
function checkRemote(args: Token[]): string | null { let i = 0;
  while (i < args.length && ["-v", "--verbose"].includes(args[i]!.value)) i += 1;
  if (i >= args.length) return null;
  const first = args[i]!.value;
  if (first !== "get-url") return `git remote subcommand ${first} is not allowed`;
  for (const token of args.slice(i + 1)) { if (["--push", "--all", "--"].includes(token.value)) continue;
    if (token.value.startsWith("-")) return `git remote get-url option ${token.value} is not allowed`;
    return null; }
  return "git remote get-url requires a remote name"; }
function checkEnv(args: Token[], depth: number, placeholders: readonly string[] = []): string | null { if (depth > 8) return "command nesting is too deep to analyze";
  const split = (text: string, rest: Token[]): string | null => checkEnv([...splitEnvString(text), ...rest], depth + 1, placeholders);
  for (let i = 0; i < args.length; ) { const token = args[i]!, value = token.value;
    if (token.dynamic) return "dynamic env command is not analyzable";
    if (value === "--") return checkWords(args.slice(i + 1), depth, placeholders);
    if (isAssignment(value) || value === "-") { i += 1; continue; }
    if (!isOption(value)) return checkWords(args.slice(i), depth, placeholders);
    if (value.startsWith("--")) { const [option, attached] = longParts(value), canonical = matchLong(option, ENV_LONG);
      if (canonical === null) return `env option ${option} is not analyzable`;
      if (ENV_FLAGS.has(canonical)) { i += 1; continue; }
      if (canonical === "--split-string") { const next = attached === undefined ? args[i + 1] : undefined, text = attached ?? next?.value;
        if (text === undefined || next?.dynamic === true) return "dynamic env -S is not analyzable";
        return split(text, args.slice(attached === undefined ? i + 2 : i + 1)); }
      if (attached === undefined) { const next = args[i + 1]; if (next === undefined || next.dynamic) return `env ${canonical} requires a static value`; i += 2; } else i += 1;
      continue; }
    let j = 1, consumedNext = false;
    for (; j < value.length; ) { const ch = value[j]!;
      if ("i0v".includes(ch)) { j += 1; continue; }
      if (ch === "S") { const attached = value.slice(j + 1), next = attached.length === 0 ? args[i + 1] : undefined, text = attached.length > 0 ? attached : next?.value;
        if (text === undefined || next?.dynamic === true) return "dynamic env -S is not analyzable";
        return split(text, args.slice(i + (attached.length > 0 ? 1 : 2))); }
      if ("uCa".includes(ch)) { if (value.slice(j + 1).length === 0) { const next = args[i + 1]; if (next === undefined || next.dynamic) return `env -${ch} requires a static value`; consumedNext = true; }
        j = value.length; break; }
      return `env option -${ch} is not analyzable`; }
    i += consumedNext ? 2 : 1; }
  return null; }
function checkShell(args: Token[], depth: number, placeholders: readonly string[] = []): string | null { if (depth > 8) return "command nesting is too deep to analyze";
  let sawC = false, i = 0;
  for (; i < args.length; ) { const token = args[i]!, value = token.value;
    if (token.dynamic) return "dynamic shell option is not analyzable";
    if (value === "--") { i += 1; break; }
    if (!isOption(value)) { if (!sawC) return null; break; }
    if (value.startsWith("--")) { i += ["--rcfile", "--init-file"].includes(value) ? 2 : 1; continue; }
    let needsValue = false;
    for (let j = 1; j < value.length; j += 1) { const ch = value[j]!;
      if (ch === "c") sawC = true;
      if ((ch === "o" || ch === "O") && j === value.length - 1) needsValue = true; }
    i += needsValue ? 2 : 1; }
  if (!sawC) return null;
  const command = args[i];
  if (command === undefined) return "shell -c is missing its command string";
  if (command.dynamic) return "dynamic shell -c command is not analyzable";
  if (command.ansi) return "ANSI-C escape in shell -c command is not analyzable";
  return checkCommand(command.value, depth + 1, placeholders); }
function checkFind(args: Token[], depth: number, placeholders: readonly string[] = []): string | null { for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(token.value)) continue;
    const command: Token[] = []; let j = i + 1;
    for (; j < args.length; j += 1) { if (args[j]!.value === ";" || args[j]!.value === "+") break; command.push(args[j]!); }
    if (j >= args.length) return `find ${token.value} is missing its terminator`;
    if (command.length === 0) return `find ${token.value} is missing its command`;
    const reason = checkWords(command, depth, placeholders); if (reason !== null) return reason;
    i = j; }
  return null; }
function checkWatch(args: Token[], depth: number, placeholders: readonly string[] = []): string | null { const parsed = parseOptions(args, 0, { shortValue: "nq", shortFlags: "dxtbwpeCg", longValue: ["--interval", "--equexit"], longFlags: ["--differences", "--no-title", "--exec", "--beep", "--color", "--no-color", "--no-wrap", "--precise", "--chgexit", "--errexit"] }, "watch");
  if ("error" in parsed) return parsed.error;
  const remaining = args.slice(parsed.index);
  if (remaining.length === 0) return null;
  if (remaining.some((token) => token.dynamic)) return "dynamic watch command is not analyzable";
  if (remaining.some((token) => token.ansi)) return "ANSI-C escape in watch command is not analyzable";
  return checkCommand(remaining.map((token) => token.value).join(" "), depth + 1, placeholders); }
function checkWords(words: Token[], depth: number, placeholders: readonly string[] = []): string | null { if (depth > 8) return "command nesting is too deep to analyze";
  let i = 0;
  while (i < words.length && !words[i]!.dynamic && isAssignment(words[i]!.value)) i += 1;
  while (i < words.length && !words[i]!.dynamic && CONTROL.has(words[i]!.value)) i += 1;
  const command = words[i];
  if (command === undefined) return null;
  const syntax = commandSyntaxReason(command);
  if (syntax !== null) return syntax;
  if (placeholders.some((p) => p !== "" && command.value.includes(p))) return "xargs placeholder in command position is not analyzable";
  const name = baseName(command.value), args = words.slice(i + 1);
  const indirect = SHELLS.has(name) || name === "env" || name === "command" || name === "builtin" || WRAPPERS[name] !== undefined || name === "find" || name === "xargs" || name === "watch";
  if (indirect && placeholders.some((p) => p !== "" && args.some((token) => token.value.includes(p)))) return "xargs placeholder in indirect command is not analyzable";
  if (name === "gh") return "gh is not allowed for the developer role";
  if (name === "git") return checkGit(args);
  if (SHELLS.has(name)) return checkShell(args, depth, placeholders);
  if (name === "env") return checkEnv(args, depth, placeholders);
  if (name === "command") { let j = 0, lookup = false;
    while (j < args.length && isOption(args[j]!.value)) { const value = args[j]!.value;
      if (value === "--") { j += 1; break; }
      if (value.includes("v") || value.includes("V")) lookup = true;
      j += 1; }
    return lookup || j >= args.length ? null : checkWords(args.slice(j), depth, placeholders); }
  if (name === "builtin") { let j = 0;
    while (j < args.length && isOption(args[j]!.value) && args[j]!.value !== "--") j += 1;
    if (args[j]?.value === "--") j += 1;
    return j >= args.length ? null : checkWords(args.slice(j), depth, placeholders); }
  if (WRAPPERS[name] !== undefined) { const wrapper = WRAPPERS[name]!, parsed = parseOptions(args, 0, wrapper, name);
    if ("error" in parsed) return parsed.error;
    const index = parsed.index + (wrapper.operands ?? 0);
    return index >= args.length ? null : checkWords(args.slice(index), depth, placeholders); }
  if (name === "xargs") { const parsed = parseXargs(args);
    if ("error" in parsed) return parsed.error;
    const nextPlaceholders = parsed.replacement === null ? placeholders : [...placeholders, parsed.replacement];
    return parsed.index >= args.length ? null : checkWords(args.slice(parsed.index), depth, nextPlaceholders); }
  if (name === "find") return checkFind(args, depth, placeholders);
  if (name === "watch") return checkWatch(args, depth, placeholders);
  return null; }
function checkTokens(tokens: Token[], depth: number, placeholders: readonly string[] = []): string | null { let words: Token[] = [], inCase = false, caseState = "none";
  const flush = (): string | null => { if (words.length === 0) return null; const segment = words; words = []; return checkWords(segment, depth, placeholders); };
  for (let i = 0; i < tokens.length; i += 1) { const token = tokens[i]!;
    if (token.kind === "o") { if (SEPS.has(token.value)) {
        const reason = flush(); if (reason !== null) return reason;
        if (token.value === ")" && caseState === "pattern") caseState = "none";
        if ([";;", ";&", ";;&"].includes(token.value) && inCase) caseState = "pattern";
      } else if (REDIRS.has(token.value) && tokens[i + 1]?.kind === "w") i += 1;
      continue; }
    if (caseState === "header") { if (token.value === "in") caseState = "pattern"; continue; }
    if (caseState === "pattern") { if (token.value === "esac") { caseState = "none"; inCase = false; } continue; }
    if (words.length === 0 && token.value === "case") { inCase = true; caseState = "header"; continue; }
    if (words.length === 0 && token.value === "esac") { inCase = false; continue; }
    words.push(token); }
  return flush(); }
function checkCommand(command: string, depth: number, placeholders: readonly string[] = []): string | null { if (depth > 8) return "command nesting is too deep to analyze";
  const lexed = lexShell(command);
  if (lexed.error !== undefined) return `cannot parse shell command (${lexed.error})`;
  for (const substitution of lexed.subs) { const reason = checkCommand(substitution, depth + 1, placeholders); if (reason !== null) return reason; }
  return checkTokens(lexed.tokens, depth, placeholders); }
export function analyzeCommand(command: string): CommandGuardVerdict { const reason = checkCommand(command, 0);
  return reason === null ? { blocked: false } : { blocked: true, reason: `Blocked by the pi-kit developer guard: ${reason}` }; }
