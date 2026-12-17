import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";

const MAX_SYMLINKS = 40;

/**
 * Resolves an absolute or workspace-relative path by walking every component and expanding
 * symlinks, including dangling links, without normalizing ".." before symlink expansion.
 */
function normalizeToolPath(inputPath: string): string {
  let normalized = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = `${homedir()}${normalized.slice(1)}`;
  return normalized;
}

export function resolveGuardedPath(inputPath: string, workspace: string): string {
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
      if (symlinkCount > MAX_SYMLINKS) return next;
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

export interface WorkerWriteVerdict {
  blocked: boolean;
  reason?: string;
}

export function validateWorkerWrite(
  inputPath: string,
  workspace: string,
  protectedRoots: string[] = [],
): WorkerWriteVerdict {
  if (inputPath.length === 0) {
    return { blocked: true, reason: "Blocked by the pi-kit worker guard: write path is empty" };
  }
  const root = resolveGuardedPath(".", workspace);
  const target = resolveGuardedPath(inputPath, workspace);
  for (const protectedRoot of protectedRoots) {
    const resolvedProtected = resolveGuardedPath(".", protectedRoot);
    if (target === resolvedProtected || target.startsWith(`${resolvedProtected}${sep}`)) {
      return {
        blocked: true,
        reason: `Blocked by the pi-kit worker guard: writes under the protected runtime directory ${protectedRoot} are not allowed`,
      };
    }
  }
  if (target === root || !target.startsWith(`${root}${sep}`)) {
    return {
      blocked: true,
      reason: `Blocked by the pi-kit worker guard: writes must stay inside the project directory ${root}`,
    };
  }
  return { blocked: false };
}
