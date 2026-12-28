import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";

export interface PackagedSkillCollision {
  name: string;
  winnerPath: string;
  packagePath: string;
}

export interface PackagedSkillsInspection {
  ok: boolean;
  checked: number;
  collisions: PackagedSkillCollision[];
  detail: string;
}

interface ParsedSkill {
  name: string;
  description: string;
}

interface HostSkill {
  name: string;
  path: string;
}

interface FrontmatterValue {
  value: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function parseSkillFile(path: string): ParsedSkill | null {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) return null;

  const fields = new Map<string, FrontmatterValue>();
  for (let index = 1; index < closing; index += 1) {
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(lines[index] ?? "");
    if (match === null) continue;
    const key = match[1];
    if (key === undefined || fields.has(key)) continue;
    fields.set(key, { value: unquote(match[2] ?? "") });
  }
  return {
    name: fields.get("name")?.value ?? "",
    description: fields.get("description")?.value ?? "",
  };
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readDirectory(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((left, right) => (
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    ));
  } catch {
    return [];
  }
}

function isInside(target: string, root: string): boolean {
  const relativePath = relative(resolve(root), resolve(target));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

type HostSkillMode = "pi" | "agents";

function followEntry(path: string, entry: Dirent): { isDirectory: boolean; isFile: boolean } | null {
  let isDirectory = entry.isDirectory();
  let isFile = entry.isFile();
  if (entry.isSymbolicLink()) {
    try {
      const stats = statSync(path);
      isDirectory = stats.isDirectory();
      isFile = stats.isFile();
    } catch {
      return null;
    }
  }
  return { isDirectory, isFile };
}

function discoverPackageSkills(packageRoot: string): { name: string; path: string }[] {
  const skillsRoot = resolve(packageRoot, "skills");
  const discovered: { name: string; path: string }[] = [];
  for (const entry of readDirectory(skillsRoot)) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const skillDir = resolve(skillsRoot, entry.name);
    const kind = followEntry(skillDir, entry);
    if (kind === null || !kind.isDirectory) continue;
    const skillFile = join(skillDir, "SKILL.md");
    if (!isRegularFile(skillFile)) continue;
    const parsed = parseSkillFile(skillFile);
    const name = parsed?.name.trim() || entry.name;
    discovered.push({ name, path: skillFile });
  }
  return discovered.sort((left, right) => (
    left.name < right.name ? -1 : left.name > right.name ? 1 : left.name === right.name
      ? (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
      : 0
  ));
}

function discoverHostSkills(root: string, packageRoot: string, mode: HostSkillMode): HostSkill[] {
  const resolvedRoot = resolve(root);
  const discovered: HostSkill[] = [];
  const visitedDirectories = new Set<string>();

  const addSkill = (skillFile: string, fallbackName: string): void => {
    if (isInside(skillFile, packageRoot)) return;
    const parsed = parseSkillFile(skillFile);
    if (parsed === null || parsed.description.trim().length === 0) return;
    discovered.push({
      name: parsed.name.trim() || fallbackName,
      path: skillFile,
    });
  };

  const scan = (directory: string): void => {
    let realDirectory: string;
    try {
      realDirectory = realpathSync(directory);
    } catch {
      return;
    }
    if (visitedDirectories.has(realDirectory)) return;
    visitedDirectories.add(realDirectory);

    // Pi treats a directory containing SKILL.md as a skill root and does not recurse further.
    const rootSkillFile = join(directory, "SKILL.md");
    if (isRegularFile(rootSkillFile)) {
      addSkill(rootSkillFile, basename(directory));
      return;
    }

    for (const entry of readDirectory(directory)) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules") continue;
      const entryPath = resolve(directory, entry.name);
      if (isInside(entryPath, packageRoot)) continue;
      const kind = followEntry(entryPath, entry);
      if (kind === null) continue;
      if (kind.isDirectory) {
        scan(entryPath);
        continue;
      }
      if (!kind.isFile || !entry.name.endsWith(".md")) continue;
      const includeMarkdown = mode === "pi"
        ? directory === resolvedRoot
        : directory !== resolvedRoot;
      if (!includeMarkdown) continue;
      // Pi uses the parent directory name as the name fallback for loose Markdown skills.
      addSkill(entryPath, basename(directory));
    }
  };

  scan(resolvedRoot);
  return discovered;
}

function hostSkillRoots(
  paths: Pick<RuntimePaths, "agentDirectory" | "userHome">,
): { path: string; mode: HostSkillMode }[] {
  const candidates: { path: string; mode: HostSkillMode }[] = [
    { path: join(paths.agentDirectory, "skills"), mode: "pi" },
    { path: join(paths.userHome, ".agents", "skills"), mode: "agents" },
  ];
  const roots: { path: string; mode: HostSkillMode }[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    roots.push({ path: resolved, mode: candidate.mode });
  }
  return roots;
}

function collisionDetail(collision: PackagedSkillCollision): string {
  return `packaged skill '${collision.name}' is shadowed: Pi loads ${collision.winnerPath} instead of ${collision.packagePath}; review the host skill and keep it as an intentional override, rename it, or remove it (no files were changed)`;
}

/**
 * Read-only diagnostic for Pi's default user auto-discovery skill roots. It reports host skills
 * that share a name with a packaged skill; the first host skill by Pi precedence wins. Project-local
 * skills and custom settings roots are outside this check and remain covered by Pi's startup
 * warning. No files or discovery precedence are changed.
 */
export function inspectPackagedSkills(
  packageRoot: string,
  paths: Pick<RuntimePaths, "agentDirectory" | "userHome">,
): PackagedSkillsInspection {
  const resolvedPackageRoot = resolve(packageRoot);
  const packagedSkills = discoverPackageSkills(resolvedPackageRoot);
  const hostByName = new Map<string, HostSkill>();
  for (const root of hostSkillRoots(paths)) {
    if (isInside(root.path, resolvedPackageRoot)) continue;
    for (const skill of discoverHostSkills(root.path, resolvedPackageRoot, root.mode)) {
      if (!hostByName.has(skill.name)) hostByName.set(skill.name, skill);
    }
  }

  const collisions: PackagedSkillCollision[] = [];
  const seenNames = new Set<string>();
  for (const packaged of packagedSkills) {
    if (seenNames.has(packaged.name)) continue;
    seenNames.add(packaged.name);
    const host = hostByName.get(packaged.name);
    if (host === undefined) continue;
    collisions.push({
      name: packaged.name,
      winnerPath: host.path,
      packagePath: packaged.path,
    });
  }
  const detail = collisions.length === 0
    ? `no shadowed packaged skills (${packagedSkills.length} checked)`
    : collisions.map(collisionDetail).join("; ");
  return {
    ok: collisions.length === 0,
    checked: packagedSkills.length,
    collisions,
    detail,
  };
}

export interface PackagedPromptCollision {
  name: string;
  winnerPath: string;
  packagePath: string;
}

export interface PackagedPromptsInspection {
  ok: boolean;
  checked: number;
  collisions: PackagedPromptCollision[];
  detail: string;
}

interface PromptFile {
  name: string;
  path: string;
}

function discoverPackagePrompts(packageRoot: string): PromptFile[] {
  const promptsRoot = resolve(packageRoot, "prompts");
  const discovered: PromptFile[] = [];
  for (const entry of readDirectory(promptsRoot)) {
    if (!entry.name.endsWith(".md")) continue;
    const promptPath = resolve(promptsRoot, entry.name);
    const kind = followEntry(promptPath, entry);
    if (kind === null || !kind.isFile) continue;
    discovered.push({
      name: entry.name.slice(0, -3),
      path: promptPath,
    });
  }
  return discovered.sort((left, right) => (
    left.name < right.name ? -1 : left.name > right.name ? 1 : left.name === right.name
      ? (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
      : 0
  ));
}

function discoverHostPrompts(promptsRoot: string): Map<string, PromptFile> {
  const discovered = new Map<string, PromptFile>();
  for (const entry of readDirectory(promptsRoot)) {
    if (!entry.name.endsWith(".md")) continue;
    const promptPath = resolve(promptsRoot, entry.name);
    const kind = followEntry(promptPath, entry);
    if (kind === null || !kind.isFile) continue;
    const name = entry.name.slice(0, -3);
    if (!discovered.has(name)) discovered.set(name, { name, path: promptPath });
  }
  return discovered;
}

function promptCollisionDetail(collision: PackagedPromptCollision): string {
  return `packaged prompt '${collision.name}' is shadowed: Pi loads ${collision.winnerPath} instead of ${collision.packagePath}; review the host prompt and keep it as an intentional override, rename it, or remove it (no files were changed)`;
}

/**
 * Read-only diagnostic for user prompt templates under `<agentDirectory>/prompts` that share a
 * filename with a packaged prompt template under `<packageRoot>/prompts`. Pi gives user prompt
 * templates precedence over package resources, so the host file wins. Project-local and custom
 * settings prompt roots are outside this check. No files or discovery precedence are changed.
 */
export function inspectPackagedPrompts(
  packageRoot: string,
  paths: Pick<RuntimePaths, "agentDirectory">,
): PackagedPromptsInspection {
  const resolvedPackageRoot = resolve(packageRoot);
  const packagedPrompts = discoverPackagePrompts(resolvedPackageRoot);
  const hostPromptsRoot = resolve(paths.agentDirectory, "prompts");
  const hostPrompts = isInside(hostPromptsRoot, resolvedPackageRoot)
    ? new Map<string, PromptFile>()
    : discoverHostPrompts(hostPromptsRoot);

  const collisions: PackagedPromptCollision[] = [];
  const seenNames = new Set<string>();
  for (const packaged of packagedPrompts) {
    if (seenNames.has(packaged.name)) continue;
    seenNames.add(packaged.name);
    const host = hostPrompts.get(packaged.name);
    if (host === undefined) continue;
    collisions.push({
      name: packaged.name,
      winnerPath: host.path,
      packagePath: packaged.path,
    });
  }
  const detail = collisions.length === 0
    ? `no shadowed packaged prompts (${packagedPrompts.length} checked)`
    : collisions.map(promptCollisionDetail).join("; ");
  return {
    ok: collisions.length === 0,
    checked: packagedPrompts.length,
    collisions,
    detail,
  };
}
