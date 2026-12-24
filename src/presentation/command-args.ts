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
}

export interface ParseCommandArgsOptions {
  allowExtensionOnly?: boolean;
}

const COMMAND_SPECS = new Map<string, CommandSpec>([
  ["start", { flags: ["--tunnel"], maxPositionals: 0 }],
  ["stop", { flags: [], maxPositionals: 0 }],
  ["restart", { flags: ["--tunnel"], maxPositionals: 0 }],
  ["update", { flags: ["--tunnel"], maxPositionals: 0 }],
  ["status", { flags: [], maxPositionals: 0 }],
  ["doctor", { flags: [], maxPositionals: 0 }],
  ["memory", { flags: [], requiredSubcommand: "status", maxPositionals: 1 }],
  ["dream", { flags: ["--recover-lock"], maxPositionals: 0 }],
  ["backup", { flags: [], maxPositionals: 1 }],
  ["compact", { flags: [], maxPositionals: 0 }],
  ["rotate-secrets", { flags: [], maxPositionals: 0 }],
  ["service", { flags: [], requiredSubcommand: "install", maxPositionals: 1 }],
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
