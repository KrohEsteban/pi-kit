import { resolve, sep } from "node:path";
import { resolveGuardedPath } from "./agent-path-guard.js";

const ALLOWED_FILES = ["memory/MEMORY.md"];
const ALLOWED_DIRECTORIES = ["memory/wiki"];

export function isDreamWriteAllowed(inputPath: string, home: string): boolean {
  if (inputPath.length === 0) return false;
  const root = resolveGuardedPath(".", home);
  const target = resolveGuardedPath(inputPath, home);
  if (root === null || target === null) return false;
  for (const file of ALLOWED_FILES) {
    if (target === resolve(root, file)) return true;
  }
  for (const directory of ALLOWED_DIRECTORIES) {
    const allowedRoot = resolve(root, directory);
    if (target.startsWith(`${allowedRoot}${sep}`)) return true;
  }
  return false;
}
