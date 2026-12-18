import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";

export const MANAGED_AGENTS_MARKER =
  "<!-- pi-kit-managed: roles/AGENTS.md; overwritten by pi-kit start, restart, and service install -->";

/** Pi's context-file precedence within one directory; only the first existing file is loaded. */
export const AGENT_CONTEXT_FILE_CANDIDATES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
] as const;

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function conflictingContextFiles(agentDirectory: string, destination: string): string[] {
  const conflicts: string[] = [];
  for (const name of AGENT_CONTEXT_FILE_CANDIDATES) {
    if (name === "AGENTS.md") continue;
    const candidate = join(agentDirectory, name);
    if (!isRegularFile(candidate)) continue;
    if (isRegularFile(destination) && sameFile(candidate, destination)) continue;
    conflicts.push(name);
  }
  return conflicts;
}

export function sharedAgentsSourcePath(packageRoot: string): string {
  return resolve(packageRoot, "roles", "AGENTS.md");
}

export function readSharedAgentsInstructions(packageRoot: string): string {
  const source = sharedAgentsSourcePath(packageRoot);
  try {
    return readFileSync(source, "utf8");
  } catch (error) {
    throw new AppError(
      "orchestrator_instructions_missing",
      `Missing ${source}: ${errorMessage(error)}`,
      500,
    );
  }
}

export interface InstallSharedAgentsResult {
  path: string;
  installed: boolean;
  conflict: boolean;
}

/**
 * Installs the package orchestrator instructions at `<agent dir>/AGENTS.md`, which both terminal
 * `pi` sessions and the engine's chat RPC process discover as a context file. Pi loads only one
 * context file per directory (`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`,
 * `CLAUDE.MD` in that order), so any other existing candidate is treated as a conflict and
 * `AGENTS.md` is not written. A managed file is refreshed; an operator-authored file without the
 * managed marker is left untouched and reported as a conflict.
 */
export function installSharedAgentsInstructions(
  packageRoot: string,
  paths: RuntimePaths,
): InstallSharedAgentsResult {
  const content = readSharedAgentsInstructions(packageRoot);
  if (!content.startsWith(MANAGED_AGENTS_MARKER)) {
    throw new AppError(
      "invalid_orchestrator_instructions",
      "roles/AGENTS.md must start with the pi-kit managed marker",
      500,
    );
  }
  const destination = join(paths.agentDirectory, "AGENTS.md");
  if (conflictingContextFiles(paths.agentDirectory, destination).length > 0) {
    return { path: destination, installed: false, conflict: true };
  }
  if (existsSync(destination)) {
    if (!isRegularFile(destination)) return { path: destination, installed: false, conflict: true };
    const existing = readFileSync(destination, "utf8");
    if (existing === content) return { path: destination, installed: false, conflict: false };
    if (!existing.startsWith(MANAGED_AGENTS_MARKER)) {
      return { path: destination, installed: false, conflict: true };
    }
  }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
  const temporary = `${destination}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o644 });
  renameSync(temporary, destination);
  chmodSync(destination, 0o644);
  return { path: destination, installed: true, conflict: false };
}

export function sharedAgentsStatus(
  packageRoot: string,
  paths: RuntimePaths,
): { ok: boolean; detail: string } {
  const destination = join(paths.agentDirectory, "AGENTS.md");
  const conflicts = conflictingContextFiles(paths.agentDirectory, destination);
  if (conflicts.length > 0) {
    return {
      ok: false,
      detail: `conflicting agent-directory context file present (${conflicts.join(", ")}); pi-kit left it untouched (${paths.agentDirectory})`,
    };
  }
  if (!existsSync(destination)) {
    return {
      ok: false,
      detail: `not installed; run /pi-kit start, pi-kit restart, or pi-kit service install (${destination})`,
    };
  }
  if (!isRegularFile(destination)) {
    return { ok: false, detail: `agent-directory AGENTS.md is not a file (${destination})` };
  }
  let expected: string;
  try {
    expected = readSharedAgentsInstructions(packageRoot);
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof AppError ? error.message : errorMessage(error),
    };
  }
  const existing = readFileSync(destination, "utf8");
  if (existing === expected) return { ok: true, detail: destination };
  if (!existing.startsWith(MANAGED_AGENTS_MARKER)) {
    return {
      ok: false,
      detail: `operator-authored AGENTS.md present; pi-kit left it untouched (${destination})`,
    };
  }
  return {
    ok: false,
    detail: `stale; run /pi-kit start, pi-kit restart, or pi-kit service install (${destination})`,
  };
}
