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

  public historyRecords(paths: RuntimePaths): MemoryHistoryRecord[] {
    const historyPath = join(paths.memoryDirectory, "history.jsonl");
    if (!existsSync(historyPath)) return [];
    const lines = readFileSync(historyPath, "utf8").split("\n").filter((line) => line.trim() !== "");
    return lines.map((line, index) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new AppError("invalid_history", `history.jsonl line ${index + 1} is not valid JSON`, 500);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new AppError("invalid_history", `history.jsonl line ${index + 1} must be an object`, 500);
      }
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.timestamp !== "string" ||
        typeof record.chat_id !== "string" ||
        typeof record.text !== "string" ||
        (record.role !== "user" && record.role !== "assistant")
      ) {
        throw new AppError("invalid_history", `history.jsonl line ${index + 1} has an invalid record`, 500);
      }
      return {
        timestamp: record.timestamp,
        chat_id: record.chat_id,
        role: record.role,
        text: record.text,
      };
    });
  }

  public readDreamCursor(paths: RuntimePaths): number {
    const cursorPath = join(paths.memoryDirectory, ".dream_cursor");
    if (!existsSync(cursorPath)) return 0;
    const raw = readFileSync(cursorPath, "utf8").trim();
    if (!/^\d+$/.test(raw)) {
      throw new AppError("invalid_dream_cursor", "Dream cursor must be a non-negative integer", 500);
    }
    return Number.parseInt(raw, 10);
  }

  public writeDreamCursor(paths: RuntimePaths, cursor: number): void {
    writeFileAtomic(join(paths.memoryDirectory, ".dream_cursor"), `${cursor}\n`, 0o600);
  }

  public listStagingProposals(paths: RuntimePaths): string[] {
    const excluded = new Set(["memory/staging/dream-slice.jsonl", "memory/staging/dream-report.md"]);
    return listFiles(join(paths.memoryDirectory, "staging"), paths.home, () => true)
      .filter((file) => !excluded.has(file));
  }

  public archiveStaging(paths: RuntimePaths, files: string[], timestamp: string): string {
    const stagingRoot = join(paths.memoryDirectory, "staging");
    const archiveRoot = join(paths.memoryDirectory, "archive", `staging-${timestamp}`);
    for (const relativePath of files) {
      const source = join(paths.home, relativePath);
      if (!existsSync(source)) continue;
      const insideStaging = relative(stagingRoot, source);
      const target = join(archiveRoot, insideStaging);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(source, target);
    }
    return relativePosix(paths.home, archiveRoot);
  }

  public writeSlice(paths: RuntimePaths, records: MemoryHistoryRecord[]): string {
    const relativePath = "memory/staging/dream-slice.jsonl";
    const target = join(paths.home, relativePath);
    const content = records.map((record) => JSON.stringify(record)).join("\n");
    writeFileAtomic(target, `${content}\n`, 0o600);
    return relativePath;
  }
}
