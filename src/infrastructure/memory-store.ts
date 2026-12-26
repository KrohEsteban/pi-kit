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
import { MEMORY_CONTEXT_SECTION_SPECS } from "../domain/memory.js";
import type {
  MemoryFileStatus,
  MemoryHistoryRecord,
  MemoryProposalResult,
  MemorySearchMatch,
  MemoryStatusBase,
} from "../domain/memory.js";

const MAX_SNIPPET_CHARS = 200;

function tokenize(text: string): string[] {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(tokens)];
}

function fileTitleTokens(lines: string[]): Set<string> {
  const first = lines.find((line) => line.trim().length > 0) ?? "";
  const title = first.replace(/^\s{0,3}#{1,6}\s+/, "");
  return new Set(tokenize(title));
}

export const PROFILE_FILES = MEMORY_CONTEXT_SECTION_SPECS.map((spec) => spec.path);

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
    "## Preferences",
    "",
    "- Keep this file a short curated core (at most 3,800 characters); link durable details in `memory/wiki/` and use `memory_search` for detail.",
    "",
    "## Topics",
    "",
  ].join("\n"),
  "memory/wiki/index.md": [
    "# Wiki index",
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

function pathSearchTokens(relativePath: string): Set<string> {
  const segments = relativePath.split("/");
  const prefixLength = relativePath.startsWith("memory/wiki/")
    ? 2
    : relativePath.startsWith("memory/")
      ? 1
      : 0;
  const meaningful = segments.slice(prefixLength);
  const tokens = new Set<string>();
  for (const [index, segment] of meaningful.entries()) {
    const value = index === meaningful.length - 1 ? segment.replace(/\.[^.]+$/, "") : segment;
    for (const token of tokenize(value)) tokens.add(token);
  }
  return tokens;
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

  public status(paths: RuntimePaths): MemoryStatusBase {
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
      dreamCursor: this.readDreamCursor(paths),
    };
  }

  public search(paths: RuntimePaths, query: string, limit: number): MemorySearchMatch[] {
    const tokens = tokenize(query);
    const queryLower = query.toLowerCase();
    const wiki = listFiles(join(paths.memoryDirectory, "wiki"), paths.home, (name) => name.endsWith(".md"));
    const searchable = [...new Set([...PROFILE_FILES, ...wiki])];
    const ranked: Array<MemorySearchMatch & { tier: number; score: number }> = [];
    for (const relativePath of searchable) {
      const content = this.readText(paths, relativePath);
      if (content.length === 0) continue;
      const lines = content.split("\n");
      const pathTokens = pathSearchTokens(relativePath);
      const titleTokens = fileTitleTokens(lines);
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const lineLower = line.toLowerCase();
        const lineTokens = new Set(tokenize(line));
        const matched = tokens.length === 0
          ? (lineLower.includes(queryLower) ? [queryLower] : [])
          : tokens.filter((token) => lineTokens.has(token));
        if (matched.length === 0) continue;
        const allTokens = tokens.length === 0 || matched.length === tokens.length;
        const heading = /^\s{0,3}#{1,6}\s/.test(line);
        let score = matched.length * 10;
        for (const token of matched) {
          if (heading) score += 30;
          if (titleTokens.has(token)) score += 15;
          if (pathTokens.has(token)) score += 20;
        }
        ranked.push({
          path: relativePath,
          line: index + 1,
          snippet: line.trim().slice(0, MAX_SNIPPET_CHARS),
          tier: allTokens ? 2 : 1,
          score,
        });
      }
    }
    ranked.sort((left, right) => (
      right.tier - left.tier
      || right.score - left.score
      || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
      || left.line - right.line
    ));
    return ranked.slice(0, limit).map(({ path, line, snippet }) => ({ path, line, snippet }));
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

  public writeText(paths: RuntimePaths, relativePath: string, content: string, mode = 0o600): void {
    const root = resolve(paths.home);
    const target = resolve(root, relativePath);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new AppError("invalid_memory_path", "Memory write must stay inside the runtime home", 400);
    }
    writeFileAtomic(target, content, mode);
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
    return listFiles(join(paths.memoryDirectory, "staging"), paths.home, () => true);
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

}
