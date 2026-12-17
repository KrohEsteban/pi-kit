export type BashGuardMode = "developer" | "reviewer";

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

function tokenize(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let hasToken = false;
  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  const endSegment = (): void => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };
  let index = 0;
  while (index < command.length) {
    const character = command[index] ?? "";
    if (character === "'") {
      index += 1;
      while (index < command.length && command[index] !== "'") {
        token += command[index] ?? "";
        hasToken = true;
        index += 1;
      }
      index += 1;
      continue;
    }
    if (character === '"') {
      index += 1;
      while (index < command.length && command[index] !== '"') {
        const next = command[index] ?? "";
        if (next === "\\" && index + 1 < command.length) {
          const escaped = command[index + 1] ?? "";
          if (escaped === '"' || escaped === "\\" || escaped === "$" || escaped === "`") {
            token += escaped;
            hasToken = true;
            index += 2;
            continue;
          }
        }
        if (next === "`") {
          endSegment();
          index += 1;
          let nested = "";
          while (index < command.length && command[index] !== "`") {
            if (command[index] === "\\" && index + 1 < command.length) {
              nested += command[index + 1] ?? "";
              index += 2;
              continue;
            }
            nested += command[index] ?? "";
            index += 1;
          }
          index += 1;
          for (const nestedSegment of tokenize(nested)) segments.push(nestedSegment);
          continue;
        }
        if (next === "$" && command[index + 1] === "(") {
          endSegment();
          index += 2;
          let depth = 1;
          let nested = "";
          while (index < command.length && depth > 0) {
            const current = command[index] ?? "";
            if (current === "(") {
              depth += 1;
              nested += current;
              index += 1;
              continue;
            }
            if (current === ")") {
              depth -= 1;
              index += 1;
              if (depth === 0) break;
              nested += current;
              continue;
            }
            nested += current;
            index += 1;
          }
          for (const nestedSegment of tokenize(nested)) segments.push(nestedSegment);
          continue;
        }
        token += next;
        hasToken = true;
        index += 1;
      }
      index += 1;
      continue;
    }
    if (character === "\\" && index + 1 < command.length) {
      token += command[index + 1] ?? "";
      hasToken = true;
      index += 2;
      continue;
    }
    if (character === "`" || (character === "$" && command[index + 1] === "(")) {
      endSegment();
      index += character === "$" ? 2 : 1;
      continue;
    }
    if (";\n|&()".includes(character)) {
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
  return segments;
}

function commandName(token: string): string {
  const normalized = token.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.toLowerCase();
}

function stripPrefixes(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "env" || token === "command" || token === "exec" || token === "time" || token === "nohup") {
      index += 1;
      while (index < tokens.length) {
        const candidate = tokens[index] ?? "";
        if (candidate.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function leadingAssignment(tokens: string[]): string | undefined {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) return token;
    if (token === "env" || token === "command" || token === "exec" || token === "time" || token === "nohup") {
      index += 1;
      while (index < tokens.length) {
        const candidate = tokens[index] ?? "";
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) return candidate;
        if (candidate.startsWith("-")) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return undefined;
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

function analyzeSegment(rawTokens: string[], mode: BashGuardMode): BashGuardVerdict | null {
  if (mode === "reviewer") {
    const assignment = leadingAssignment(rawTokens);
    if (assignment !== undefined) {
      return blocked(`Blocked by the pi-kit reviewer guard: environment assignment "${assignment}" is not allowed`);
    }
  }
  const tokens = stripPrefixes(rawTokens);
  if (tokens.length === 0) return null;
  const name = commandName(tokens[0] ?? "");
  const args = tokens.slice(1);

  if (SHELL_INTERPRETERS.has(name)) {
    for (let index = 0; index < args.length; index += 1) {
      const argument = args[index] ?? "";
      if (argument === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(argument)) {
        const nested = args[index + 1];
        if (nested === undefined || nested.trim() === "") {
          return blocked(`Blocked by the pi-kit ${mode} guard: shell ${name} -c requires a command`);
        }
        const nestedVerdict = analyzeBashCommand(nested, mode);
        return nestedVerdict.blocked ? nestedVerdict : null;
      }
      if (!argument.startsWith("-")) {
        return blocked(
          `Blocked by the pi-kit ${mode} guard: shell script execution (${argument}) is not allowed; run commands directly`,
        );
      }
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

export function analyzeBashCommand(command: string, mode: BashGuardMode): BashGuardVerdict {
  for (const segment of tokenize(command)) {
    const verdict = analyzeSegment(segment, mode);
    if (verdict !== null) return verdict;
  }
  return { blocked: false };
}
