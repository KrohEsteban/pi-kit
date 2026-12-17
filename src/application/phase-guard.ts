import { analyzeBashCommand } from "./bash-guard.js";

export function isPhaseBashBlocked(command: string): boolean {
  return analyzeBashCommand(command, "phase").blocked;
}
