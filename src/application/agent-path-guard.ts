import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

const MAX_SYMLINKS = 40;

function normalizeToolPath(inputPath: string): string {
  let normalized = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = `${homedir()}${normalized.slice(1)}`;
  return normalized;
}

/**
 * Resolves an absolute or workspace-relative path by walking every component and expanding
 * symlinks, including dangling links, without normalizing ".." before symlink expansion.
 * Returns null when symlink expansion exceeds the budget so callers fail closed.
 */
export function resolveGuardedPath(inputPath: string, workspace: string): string | null {
  const normalizedInput = normalizeToolPath(inputPath);
  const workspaceRoot = resolve(workspace);
  const combined = normalizedInput.startsWith("/")
    ? normalizedInput
    : `${workspaceRoot}/${normalizedInput}`;
  const queue = combined.split("/").filter((part) => part !== "" && part !== ".");
  let current = "/";
  let symlinkCount = 0;
  while (queue.length > 0) {
    const part = queue.shift() ?? "";
    if (part === "..") {
      const parent = current.slice(0, current.lastIndexOf("/"));
      current = parent === "" ? "/" : parent;
      continue;
    }
    const next = current === "/" ? `/${part}` : `${current}/${part}`;
    let stat;
    try {
      stat = lstatSync(next);
    } catch {
      current = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      symlinkCount += 1;
      if (symlinkCount > MAX_SYMLINKS) return null;
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        current = next;
        continue;
      }
      const combinedTarget = linkTarget.startsWith("/") ? linkTarget : `${current}/${linkTarget}`;
      const targetParts = combinedTarget.split("/").filter((targetPart) => targetPart !== "" && targetPart !== ".");
      current = "/";
      queue.unshift(...targetParts);
      continue;
    }
    current = next;
  }
  return current;
}

export interface AgentWriteVerdict {
  blocked: boolean;
  reason?: string;
}

export interface AgentReadPolicy {
  runtimeHome: string;
  homeDirectory?: string;
  agentDirectory?: string;
}

function pathIsSameOrInside(path: string, root: string): boolean {
  if (path === root) return true;
  if (root === sep) return path.startsWith(sep);
  return path.startsWith(`${root}${sep}`);
}

interface ProtectedReadPath {
  path: string;
  label: string;
}

function protectedReadPaths(policy: AgentReadPolicy): ProtectedReadPath[] {
  const home = policy.homeDirectory ?? homedir();
  const paths: ProtectedReadPath[] = [
    { path: join(policy.runtimeHome, ".env"), label: "PI_KIT_HOME/.env" },
    { path: join(policy.runtimeHome, "run"), label: "PI_KIT_HOME/run" },
    { path: join(policy.runtimeHome, "state"), label: "PI_KIT_HOME/state" },
    { path: join(home, ".ssh"), label: "~/.ssh" },
    { path: join(home, ".pi", "agent", "auth.json"), label: "~/.pi/agent/auth.json" },
  ];
  if (policy.agentDirectory !== undefined) {
    const authPath = join(policy.agentDirectory, "auth.json");
    if (!paths.some((entry) => resolve(entry.path) === resolve(authPath))) {
      paths.push({ path: authPath, label: "Pi agent auth.json" });
    }
  }
  return paths;
}

/**
 * Blocks delegate reads of runtime secrets and operator credentials. Symlinks are expanded
 * through the same path walker as the write guard, and resolution overflow fails closed.
 */
export function validateAgentRead(
  inputPath: string,
  workspace: string,
  policy: AgentReadPolicy,
): AgentWriteVerdict {
  if (inputPath.length === 0) {
    return { blocked: true, reason: "Blocked by the pi-kit read guard: read path is empty" };
  }
  const target = resolveGuardedPath(inputPath, workspace);
  if (target === null) {
    return {
      blocked: true,
      reason: `Blocked by the pi-kit read guard: path resolution exceeds the maximum symlink expansion depth (${MAX_SYMLINKS})`,
    };
  }
  for (const protectedPath of protectedReadPaths(policy)) {
    const resolvedProtected = resolveGuardedPath(protectedPath.path, workspace);
    if (resolvedProtected === null) {
      return {
        blocked: true,
        reason: `Blocked by the pi-kit read guard: protected path resolution exceeds the maximum symlink expansion depth (${MAX_SYMLINKS})`,
      };
    }
    const targetInside = pathIsSameOrInside(target, resolvedProtected);
    const protectedInside = pathIsSameOrInside(resolvedProtected, target);
    if (targetInside || protectedInside) {
      return {
        blocked: true,
        reason: targetInside
          ? `Blocked by the pi-kit read guard: reads of ${protectedPath.label} are not allowed`
          : `Blocked by the pi-kit read guard: search root contains protected path ${protectedPath.label}`,
      };
    }
  }
  return { blocked: false };
}

export function validateAgentWrite(
  inputPath: string,
  workspace: string,
  protectedRoots: string[] = [],
): AgentWriteVerdict {
  if (inputPath.length === 0) {
    return { blocked: true, reason: "Blocked by the pi-kit developer guard: write path is empty" };
  }
  const root = resolveGuardedPath(".", workspace);
  const target = resolveGuardedPath(inputPath, workspace);
  if (root === null || target === null) {
    return {
      blocked: true,
      reason: `Blocked by the pi-kit developer guard: path resolution exceeds the maximum symlink expansion depth (${MAX_SYMLINKS})`,
    };
  }
  for (const protectedRoot of protectedRoots) {
    const resolvedProtected = resolveGuardedPath(".", protectedRoot);
    if (resolvedProtected === null) {
      return {
        blocked: true,
        reason: `Blocked by the pi-kit developer guard: protected runtime directory resolution exceeds the maximum symlink expansion depth (${MAX_SYMLINKS})`,
      };
    }
    if (target === resolvedProtected || target.startsWith(`${resolvedProtected}${sep}`)) {
      return {
        blocked: true,
        reason: `Blocked by the pi-kit developer guard: writes under the protected runtime directory ${protectedRoot} are not allowed`,
      };
    }
  }
  if (target === root || !target.startsWith(`${root}${sep}`)) {
    return {
      blocked: true,
      reason: `Blocked by the pi-kit developer guard: writes must stay inside the project directory ${root}`,
    };
  }
  return { blocked: false };
}
