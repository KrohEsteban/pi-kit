export interface CommandInvocation {
  command: string;
  subcommand: string | undefined;
  flags: string[];
  args: string[];
  tunnel: boolean;
}

export function parseCommandArgs(argv: string[]): CommandInvocation {
  const [rawCommand, ...rest] = argv;
  const command = rawCommand !== undefined && rawCommand !== "" ? rawCommand : "status";
  return {
    command,
    subcommand: rest[0],
    flags: rest.slice(1),
    args: rest,
    tunnel: rest.includes("--tunnel"),
  };
}
