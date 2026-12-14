import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type {
  MemoryFileStatus,
  MemoryHistoryRecord,
  MemoryProposalResult,
  MemorySearchMatch,
  MemoryStatus,
} from "../domain/memory.js";

const MAX_SNIPPET_CHARS = 200;

export const PROFILE_FILES = [
  "SOUL.md",
  "USER.md",
  "AGENTS.md",
  "memory/MEMORY.md",
  "memory/wiki/index.md",
] as const;

const SEED_FILES: Record<string, string> = {
  "SOUL.md": [
    "# Identity",
    "",
    "Edit this file with the assistant identity and tone pi-kit should use.",
    "",
  ].join("\n"),
  "USER.md": [
    "# User",
    "",
    "Edit this file with stable facts about the operator.",
    "",
  ].join("\n"),
  "AGENTS.md": [
    "# Operating rules",
    "",
    "Edit this file with durable rules for the orchestrator.",
    "",
  ].join("\n"),
  "memory/MEMORY.md": [
    "# Long-term memory",
    "",
    "Keep this index short. Link durable details in `memory/wiki/`.",
    "",
  ].join("\n"),
  "memory/wiki/index.md": [
    "# Wiki index",
    "",
    "- No pages yet.",
    "",
  ].join("\n"),
};

function writeFileAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode });
  renameSync(temporary, path);
  chmodSync(path, mode);
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function listFiles(directory: string, root: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(fullPath, root, predicate));
    else if (entry.isFile() && predicate(entry.name)) files.push(relativePosix(root, fullPath));
  }
  return files;
}

export class MemoryStore {
  public ensureSeed(paths: RuntimePaths): void {
    mkdirSync(paths.memoryDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(join(paths.memoryDirectory, "wiki"), { recursive: true, mode: 0o700 });
    for (const [relativePath, content] of Object.entries(SEED_FILES)) {
      const target = join(paths.home, relativePath);
      if (!existsSync(target)) writeFileAtomic(target, content, 0o600);
    }
    const history = join(paths.memoryDirectory, "history.jsonl");
    if (!existsSync(history)) writeFileAtomic(history, "", 0o600);
  }

  public readText(paths: RuntimePaths, relativePath: string): string {
    const target = resolve(paths.home, relativePath);
    if (!existsSync(target)) return "";
    return readFileSync(target, "utf8");
  }

  public status(paths: RuntimePaths): MemoryStatus {
    const profileFiles: MemoryFileStatus[] = PROFILE_FILES.map((relativePath) => {
      const target = join(paths.home, relativePath);
      const present = existsSync(target);
      return {
        path: relativePath,
        exists: present,
        bytes: present ? statSync(target).size : 0,
      };
    });
    const historyPath = join(paths.memoryDirectory, "history.jsonl");
    const historyLines = existsSync(historyPath)
      ? readFileSync(historyPath, "utf8").split("\n").filter((line) => line.trim() !== "").length
      : 0;
    return {
      home: paths.home,
      profileFiles,
      wikiFiles: listFiles(join(paths.memoryDirectory, "wiki"), paths.home, (name) => name.endsWith(".md")),
      historyLines,
      stagingFiles: listFiles(join(paths.memoryDirectory, "staging"), paths.home, () => true),
    };
  }

  public search(paths: RuntimePaths, query: string, limit: number): MemorySearchMatch[] {
    const needle = query.toLowerCase();
    const wiki = listFiles(join(paths.memoryDirectory, "wiki"), paths.home, (name) => name.endsWith(".md"));
    const searchable = [...PROFILE_FILES, ...wiki];
    const matches: MemorySearchMatch[] = [];
    for (const relativePath of searchable) {
      const content = this.readText(paths, relativePath);
      if (content.length === 0) continue;
      const lines = content.split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        if (!line.toLowerCase().includes(needle)) continue;
        matches.push({
          path: relativePath,
          line: index + 1,
          snippet: line.trim().slice(0, MAX_SNIPPET_CHARS),
        });
        if (matches.length >= limit) return matches;
      }
    }
    return matches;
  }

  public propose(paths: RuntimePaths, relativeFile: string, content: string): MemoryProposalResult {
    const stagingRoot = resolve(paths.memoryDirectory, "staging");
    const target = resolve(stagingRoot, relativeFile);
    if (target !== stagingRoot && !target.startsWith(`${stagingRoot}${sep}`)) {
      throw new AppError("invalid_memory_proposal", "Memory proposals must stay inside memory/staging", 400);
    }
    writeFileAtomic(target, content, 0o600);
    return {
      path: relativePosix(paths.home, target),
      bytes: Buffer.byteLength(content, "utf8"),
    };
  }

  public appendHistory(paths: RuntimePaths, record: MemoryHistoryRecord): void {
    mkdirSync(paths.memoryDirectory, { recursive: true, mode: 0o700 });
    appendFileSync(join(paths.memoryDirectory, "history.jsonl"), `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  public writeContext(paths: RuntimePaths, content: string): string {
    const target = join(paths.memoryDirectory, "context.md");
    writeFileAtomic(target, content, 0o600);
    return target;
  }
}
