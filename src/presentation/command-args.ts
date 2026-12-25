import { AppError } from "../domain/errors.js";

export type CommandSubcommand = "status" | "install";

export interface CommandInvocation {
  command: string;
  subcommand: CommandSubcommand | undefined;
  flags: string[];
  args: string[];
  tunnel: boolean;
  recoverLock: boolean;
  destination: string | undefined;
}

interface CommandSpec {
  readonly flags: readonly string[];
  readonly requiredSubcommand?: CommandSubcommand;
  readonly maxPositionals: number;
  readonly description: string;
}

export interface CommandCompletionItem {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

const SUBCOMMAND_DESCRIPTIONS: Record<CommandSubcommand, string> = {
  status: "Report memory files, context budgets, history, and Dream state",
  install: "Install and enable the pi-kit systemd user units",
};

const FLAG_DESCRIPTIONS: Record<string, string> = {
  "--tunnel": "Include the Cloudflare Tunnel Compose profile",
  "--recover-lock": "Clear a stale or unverifiable Dream lock without running Dream",
};

export interface ParseCommandArgsOptions {
  allowExtensionOnly?: boolean;
}

const COMMAND_SPECS = new Map<string, CommandSpec>([
  ["start", {
    flags: ["--tunnel"],
    maxPositionals: 0,
    description: "Install units, start the engine, and start Compose services",
  }],
  ["stop", {
    flags: [],
    maxPositionals: 0,
    description: "Stop the Compose services",
  }],
  ["restart", {
    flags: ["--tunnel"],
    maxPositionals: 0,
    description: "Restart the engine and services (detached from web chat)",
  }],
  ["update", {
    flags: ["--tunnel"],
    maxPositionals: 0,
    description: "Run the detached package update transaction from an engine-managed scope",
  }],
  ["status", {
    flags: [],
    maxPositionals: 0,
    description: "Show the status of the Compose services",
  }],
  ["doctor", {
    flags: [],
    maxPositionals: 0,
    description: "Check prerequisites, Docker daemon, and runtime state",
  }],
  ["memory", {
    flags: [],
    requiredSubcommand: "status",
    maxPositionals: 1,
    description: "Inspect durable memory state",
  }],
  ["dream", {
    flags: ["--recover-lock"],
    maxPositionals: 0,
    description: "Consolidate pending history into memory and the wiki",
  }],
  ["compact", {
    flags: [],
    maxPositionals: 0,
    description: "Compact the current Pi session context",
  }],
  ["backup", {
    flags: [],
    maxPositionals: 1,
    description: "Create a gzipped tar backup of PI_KIT_HOME",
  }],
  ["rotate-secrets", {
    flags: [],
    maxPositionals: 0,
    description: "Rotate engine, web, and SearXNG secrets from an external host terminal",
  }],
  ["service", {
    flags: [],
    requiredSubcommand: "install",
    maxPositionals: 1,
    description: "Install and enable the systemd user units",
  }],
]);

const CLI_ONLY_COMMANDS = new Set(["job", "serve", "prune"]);
const EXTENSION_ONLY_COMMANDS = new Set(["compact"]);

function usageError(command: string, detail: string): AppError {
  return new AppError("invalid_command_usage", `${command}: ${detail}`, 400);
}

function parseSpec(command: string, spec: CommandSpec, rest: string[]): CommandInvocation {
  const flags: string[] = [];
  const args: string[] = [];
  for (const token of rest) {
    if (token.startsWith("--")) {
      if (!spec.flags.includes(token)) {
        throw usageError(command, `flag ${token} is not allowed`);
      }
      if (flags.includes(token)) {
        throw usageError(command, `duplicate flag ${token}`);
      }
      flags.push(token);
      continue;
    }
    if (args.length >= spec.maxPositionals) {
      throw usageError(
        command,
        spec.maxPositionals === 0
          ? `unexpected argument ${token}`
          : `unexpected extra argument ${token}`,
      );
    }
    args.push(token);
  }

  let subcommand: CommandSubcommand | undefined;
  if (spec.requiredSubcommand !== undefined) {
    const candidate = args[0];
    if (candidate === undefined) {
      throw usageError(command, `missing required subcommand ${spec.requiredSubcommand}`);
    }
    if (candidate !== spec.requiredSubcommand) {
      throw usageError(
        command,
        `unexpected argument ${candidate}; expected subcommand ${spec.requiredSubcommand}`,
      );
    }
    subcommand = spec.requiredSubcommand;
  }

  return {
    command,
    subcommand,
    flags,
    args,
    tunnel: flags.includes("--tunnel"),
    recoverLock: flags.includes("--recover-lock"),
    destination: command === "backup" ? args[0] : undefined,
  };
}

export function getPiKitArgumentCompletions(
  argumentPrefix: string,
): CommandCompletionItem[] | null {
  const raw = argumentPrefix.trimStart();
  if (!/\s/.test(raw)) {
    const matches = [...COMMAND_SPECS.entries()]
      .filter(([command]) => command.startsWith(raw))
      .map(([command, spec]) => ({
        value: `${command} `,
        label: command,
        description: spec.description,
      }));
    return matches.length > 0 ? matches : null;
  }

  const trimmedEnd = raw.trimEnd();
  const trailingWhitespace = trimmedEnd.length !== raw.length;
  const words = trimmedEnd.split(/\s+/);
  const command = words[0];
  if (command === undefined) return null;
  const spec = COMMAND_SPECS.get(command);
  if (spec === undefined || command === "backup") return null;

  const rest = words.slice(1);
  const partial = trailingWhitespace ? "" : rest[rest.length - 1] ?? "";
  const completed = trailingWhitespace ? rest : rest.slice(0, -1);

  if (spec.requiredSubcommand !== undefined) {
    if (completed.length > 0) return null;
    const subcommand = spec.requiredSubcommand;
    if (!subcommand.startsWith(partial)) return null;
    return [{
      value: `${command} ${subcommand}`,
      label: subcommand,
      description: SUBCOMMAND_DESCRIPTIONS[subcommand],
    }];
  }

  for (const token of completed) {
    if (!spec.flags.includes(token)) return null;
  }
  if (new Set(completed).size !== completed.length) return null;
  const matches = spec.flags
    .filter((flag) => flag.startsWith(partial) && !completed.includes(flag))
    .map((flag) => ({
      value: `${command} ${[...completed, flag].join(" ")}`,
      label: flag,
      description: FLAG_DESCRIPTIONS[flag] ?? flag,
    }));
  return matches.length > 0 ? matches : null;
}

export function parseCommandArgs(
  argv: string[],
  options: ParseCommandArgsOptions = {},
): CommandInvocation {
  const [rawCommand, ...rest] = argv;
  const command = rawCommand !== undefined && rawCommand !== "" ? rawCommand : "status";
  if (EXTENSION_ONLY_COMMANDS.has(command) && options.allowExtensionOnly !== true) {
    throw usageError(command, `extension-only command; use /pi-kit ${command} in Pi sessions`);
  }
  const spec = COMMAND_SPECS.get(command);
  if (spec === undefined) {
    const message = CLI_ONLY_COMMANDS.has(command)
      ? `command ${command} is only available through the pi-kit CLI`
      : `unknown command ${command}`;
    throw new AppError("invalid_command", message, 400);
  }
  return parseSpec(command, spec, rest);
}
