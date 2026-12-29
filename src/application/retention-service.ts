import { lstatSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import type { DreamLockReadResult } from "../domain/dream-lock.js";
import { errorMessage } from "../domain/errors.js";
import { readDreamLockReadOnly } from "../infrastructure/dream-lock-repository.js";
import { SystemProcessLiveness } from "../infrastructure/process-liveness.js";
import { readRetentionConfig } from "../infrastructure/runtime-config.js";
import { classifyDreamLockWithLiveness } from "./dream-lock.js";
import { defaultLogger, type Logger } from "./logger.js";
import type { ProcessLiveness } from "./ports.js";

const DAY_MS = 86_400_000;

export const RETENTION_INTERVAL_MS = DAY_MS;

const SAFE_DELEGATED_ROLE = /^[a-z][a-z0-9_-]{0,63}$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_AGENT_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PI_SESSION_FILENAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z_(.+)$/;

export interface RetentionServiceOptions {
  now?: () => Date;
  isAgentRunActive?: (runId: string) => boolean;
  isDelegatedSessionActive?: (role: string, sessionId: string) => boolean;
  liveness?: ProcessLiveness;
  logger?: Logger;
}

type RetentionRootCategory = "delegated_sessions" | "agent_runs";
type DirectoryState = "directory" | "missing" | "unsafe";

export interface RetentionRejectedRoot {
  category: "delegated_sessions" | "agent_runs";
  path: string;
}

export interface RetentionStats {
  delegatedSessions: { files: number; bytes: number };
  agentRuns: { directories: number; files: number; bytes: number };
  rejectedRoots: RetentionRejectedRoot[];
}

export interface DelegatedSessionRetentionResult {
  enabled: boolean;
  days: number;
  files: number;
  bytes: number;
  items: string[];
  skippedActive: number;
}

export interface AgentRunRetentionResult {
  enabled: boolean;
  days: number;
  runs: number;
  files: number;
  bytes: number;
  items: string[];
  skippedActive: number;
  skippedActiveDream: boolean;
}

export interface DreamLeaseInspection {
  active: boolean;
  reason: string;
}

export interface RetentionResult {
  delegatedSessions: DelegatedSessionRetentionResult;
  agentRuns: AgentRunRetentionResult;
  dreamLease: DreamLeaseInspection | null;
  totals: { items: number; bytes: number };
}

interface TreeInfo {
  files: string[];
  bytes: number;
  newestMtimeMs: number;
}

interface DelegatedSessionFile {
  name: string;
  role: string;
  sessionId: string;
  path: string;
  mtimeMs: number;
}

function emptyTree(): TreeInfo {
  return { files: [], bytes: 0, newestMtimeMs: 0 };
}

function inspectTree(root: string): TreeInfo {
  const result = emptyTree();
  let rootStats: Stats;
  try {
    rootStats = lstatSync(root);
  } catch {
    return result;
  }
  result.newestMtimeMs = Number(rootStats.mtimeMs);
  const visit = (path: string, stats: Stats): void => {
    if (stats.isSymbolicLink()) return;
    if (stats.isDirectory()) {
      result.newestMtimeMs = Math.max(result.newestMtimeMs, Number(stats.mtimeMs));
      let entries: Dirent[];
      try {
        entries = readdirSync(path, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        let childStats: Stats;
        try {
          childStats = lstatSync(join(path, entry.name));
        } catch {
          continue;
        }
        visit(join(path, entry.name), childStats);
      }
      return;
    }
    if (stats.isFile()) {
      result.files.push(path);
      result.bytes += Number(stats.size);
      result.newestMtimeMs = Math.max(result.newestMtimeMs, Number(stats.mtimeMs));
    }
  };
  visit(root, rootStats);
  return result;
}

function removeTree(root: string): void {
  let stats: Stats;
  try {
    stats = lstatSync(root);
  } catch {
    return;
  }
  if (stats.isDirectory() && !stats.isSymbolicLink()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      entries = [];
    }
    for (const entry of entries) removeTree(join(root, entry));
    rmdirSync(root);
    return;
  }
  rmSync(root, { force: true });
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function isValidAgentRunId(name: string): boolean {
  return SAFE_AGENT_RUN_ID.test(name);
}

function directoryState(path: string): DirectoryState {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink() ? "directory" : "unsafe";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
}

function isRealDirectory(path: string): boolean {
  return directoryState(path) === "directory";
}

function rootDirectoryState(home: string, root: string): DirectoryState {
  const relativePath = relative(home, root);
  if (
    relativePath === ""
    || relativePath === ".."
    || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath)
  ) {
    return "unsafe";
  }
  let current = home;
  for (const part of relativePath.split(sep)) {
    if (part === "") continue;
    current = join(current, part);
    const state = directoryState(current);
    if (state !== "directory") return state;
  }
  return "directory";
}

// Pi writes session files as <timestamp>_<sessionId>.jsonl; accept the bare <sessionId>.jsonl
// form too for legacy fixtures and manually created files.
function delegatedSessionIdFromFilename(name: string): string | null {
  if (!name.endsWith(".jsonl")) return null;
  const stem = name.slice(0, -".jsonl".length);
  const piMatch = PI_SESSION_FILENAME.exec(stem);
  const candidate = piMatch === null ? stem : (piMatch[1] ?? "");
  return SAFE_SESSION_ID.test(candidate) ? candidate : null;
}

function delegatedSessionFiles(
  paths: RuntimePaths,
  onUnsafeRoot: (category: RetentionRootCategory, root: string) => void,
): DelegatedSessionFile[] {
  const root = resolve(paths.sessionsDirectory, "delegated");
  const state = rootDirectoryState(paths.home, root);
  if (state === "missing") return [];
  if (state === "unsafe") {
    onUnsafeRoot("delegated_sessions", root);
    return [];
  }
  let roleEntries: Dirent[];
  try {
    roleEntries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: DelegatedSessionFile[] = [];
  for (const roleEntry of roleEntries) {
    if (!roleEntry.isDirectory() || roleEntry.isSymbolicLink()) continue;
    if (!SAFE_DELEGATED_ROLE.test(roleEntry.name)) continue;
    const roleDirectory = resolve(root, roleEntry.name);
    if (!roleDirectory.startsWith(`${root}${sep}`)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(roleDirectory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".jsonl")) continue;
      const sessionId = delegatedSessionIdFromFilename(entry.name);
      if (sessionId === null) continue;
      const path = resolve(roleDirectory, entry.name);
      if (!path.startsWith(`${roleDirectory}${sep}`)) continue;
      try {
        const stats = lstatSync(path);
        if (!stats.isFile() || stats.isSymbolicLink()) continue;
        files.push({
          name: entry.name,
          role: roleEntry.name,
          sessionId,
          path,
          mtimeMs: Number(stats.mtimeMs),
        });
      } catch {
        continue;
      }
    }
  }
  return files;
}

export class RetentionService {
  readonly #now: () => Date;
  readonly #isAgentRunActive: ((runId: string) => boolean) | undefined;
  readonly #isDelegatedSessionActive: ((role: string, sessionId: string) => boolean) | undefined;
  readonly #liveness: ProcessLiveness;
  readonly #logger: Logger;

  public constructor(
    private readonly paths: RuntimePaths,
    options: RetentionServiceOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
    this.#isAgentRunActive = options.isAgentRunActive;
    this.#isDelegatedSessionActive = options.isDelegatedSessionActive;
    this.#liveness = options.liveness ?? new SystemProcessLiveness();
    this.#logger = options.logger ?? defaultLogger;
  }

  #warnUnsafeRoot(category: RetentionRootCategory, root: string): void {
    try {
      this.#logger({
        level: "warn",
        event: "retention_root_rejected",
        category,
        path: root,
        message: "retention skipped: root is not a regular directory",
      });
    } catch {
      // Logging must not interrupt retention inspection or purge.
    }
  }

  #delegatedSessionFiles(): DelegatedSessionFile[] {
    return delegatedSessionFiles(this.paths, (category, root) => {
      this.#warnUnsafeRoot(category, root);
    });
  }

  public stats(): RetentionStats {
    const rejectedRoots: RetentionRejectedRoot[] = [];
    const rejectRoot = (category: RetentionRootCategory, root: string): void => {
      rejectedRoots.push({ category, path: root });
      this.#warnUnsafeRoot(category, root);
    };
    const delegated = delegatedSessionFiles(this.paths, rejectRoot);
    const delegatedBytes = delegated.reduce((total, file) => {
      try {
        return total + Number(lstatSync(file.path).size);
      } catch {
        return total;
      }
    }, 0);

    const agentRunsRoot = this.paths.agentRunsDirectory;
    let agentRunDirectories = 0;
    let agentRunFiles = 0;
    let agentRunBytes = 0;
    const agentRunsState = rootDirectoryState(this.paths.home, agentRunsRoot);
    if (agentRunsState === "unsafe") {
      rejectRoot("agent_runs", agentRunsRoot);
    } else if (agentRunsState === "directory") {
      let entries: Dirent[];
      try {
        entries = readdirSync(agentRunsRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!isValidAgentRunId(entry.name)) continue;
        agentRunDirectories += 1;
        const tree = inspectTree(join(agentRunsRoot, entry.name));
        agentRunFiles += tree.files.length;
        agentRunBytes += tree.bytes;
      }
    }

    return {
      delegatedSessions: { files: delegated.length, bytes: delegatedBytes },
      agentRuns: {
        directories: agentRunDirectories,
        files: agentRunFiles,
        bytes: agentRunBytes,
      },
      rejectedRoots,
    };
  }

  public run(): RetentionResult {
    const config = readRetentionConfig(this.paths);
    const nowMs = this.#now().getTime();
    const result: RetentionResult = {
      delegatedSessions: {
        enabled: config.delegatedSessionRetentionDays > 0,
        days: config.delegatedSessionRetentionDays,
        files: 0,
        bytes: 0,
        items: [],
        skippedActive: 0,
      },
      agentRuns: {
        enabled: config.agentRunRetentionDays > 0,
        days: config.agentRunRetentionDays,
        runs: 0,
        files: 0,
        bytes: 0,
        items: [],
        skippedActive: 0,
        skippedActiveDream: false,
      },
      dreamLease: null,
      totals: { items: 0, bytes: 0 },
    };

    if (config.delegatedSessionRetentionDays > 0) {
      const cutoffMs = nowMs - config.delegatedSessionRetentionDays * DAY_MS;
      for (const file of this.#delegatedSessionFiles()) {
        if (file.mtimeMs >= cutoffMs) continue;
        if (
          this.#isDelegatedSessionActive?.(file.role, file.sessionId) === true
          || this.#isAgentRunActive?.(file.sessionId) === true
        ) {
          result.delegatedSessions.skippedActive += 1;
          continue;
        }
        let size: number;
        try {
          size = Number(lstatSync(file.path).size);
        } catch {
          continue;
        }
        rmSync(file.path, { force: true });
        result.delegatedSessions.files += 1;
        result.delegatedSessions.bytes += size;
        result.delegatedSessions.items.push(relativePosix(this.paths.home, file.path));
      }
    }

    if (config.agentRunRetentionDays > 0) {
      const root = this.paths.agentRunsDirectory;
      const rootState = rootDirectoryState(this.paths.home, root);
      if (rootState === "unsafe") {
        this.#warnUnsafeRoot("agent_runs", root);
      }
      const dreamLease = this.#inspectDreamLease();
      result.dreamLease = dreamLease;
      if (dreamLease.active) {
        result.agentRuns.skippedActiveDream = true;
      } else if (rootState === "directory") {
        const cutoffMs = nowMs - config.agentRunRetentionDays * DAY_MS;
        let entries: Dirent[];
        try {
          entries = readdirSync(root, { withFileTypes: true });
        } catch {
          entries = [];
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (!isValidAgentRunId(entry.name)) continue;
          if (this.#isAgentRunActive?.(entry.name) === true) {
            result.agentRuns.skippedActive += 1;
            continue;
          }
          const runDirectory = join(root, entry.name);
          if (!isRealDirectory(runDirectory)) continue;
          const tree = inspectTree(runDirectory);
          if (tree.newestMtimeMs >= cutoffMs) continue;
          removeTree(runDirectory);
          result.agentRuns.runs += 1;
          result.agentRuns.files += tree.files.length;
          result.agentRuns.bytes += tree.bytes;
          result.agentRuns.items.push(relativePosix(this.paths.home, runDirectory));
        }
      }
    }

    result.totals.items = result.delegatedSessions.items.length + result.agentRuns.items.length;
    result.totals.bytes = result.delegatedSessions.bytes + result.agentRuns.bytes;
    return result;
  }

  #inspectDreamLease(): DreamLeaseInspection {
    let snapshot: DreamLockReadResult;
    try {
      snapshot = readDreamLockReadOnly(this.paths.databaseFile);
    } catch (error) {
      return { active: true, reason: `could not inspect Dream lock: ${errorMessage(error)}` };
    }
    if (snapshot.status === "empty") return { active: false, reason: "no Dream lease" };
    if (snapshot.status === "corrupt") {
      return { active: true, reason: snapshot.reason };
    }
    const classification = classifyDreamLockWithLiveness(snapshot.record, this.#liveness, {
      now: this.#now,
    });
    return {
      active: classification.status !== "stale",
      reason: classification.reason,
    };
  }
}
