import { resolve, sep } from "node:path";

const ALLOWED_FILES = ["memory/MEMORY.md"];
const ALLOWED_DIRECTORIES = ["memory/wiki", "memory/staging"];

export function isDreamWriteAllowed(inputPath: string, home: string): boolean {
  const normalized = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  if (normalized.length === 0) return false;
  const root = resolve(home);
  const target = resolve(root, normalized);
  for (const file of ALLOWED_FILES) {
    if (target === resolve(root, file)) return true;
  }
  for (const directory of ALLOWED_DIRECTORIES) {
    const allowedRoot = resolve(root, directory);
    if (target.startsWith(`${allowedRoot}${sep}`)) return true;
  }
  return false;
}
