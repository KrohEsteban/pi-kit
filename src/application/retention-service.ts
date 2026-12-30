import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

// Linux dirfd-relative operations are exposed through /proc/self/fd because Node has no openat.
const OPEN_DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export interface RetentionServiceOptions {
  now?: () => Date;
  isAgentRunActive?: (runId: string) => boolean;
  isDelegatedSessionActive?: (role: string, sessionId: string) => boolean;
  liveness?: ProcessLiveness;
  logger?: Logger;
}

type RetentionRootCategory = "delegated_sessions" | "agent_runs";

const NOT_REGULAR_DIRECTORY_REASON = "not a regular directory";

export interface RetentionRejectedRoot {
  category: "delegated_sessions" | "agent_runs";
  path: string;
  reason: string;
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

type TreeInspection =
  | { status: "readable"; tree: TreeInfo }
  | { status: "rejected"; path: string; reason: string }
  | { status: "skipped" };

type OpenFailure =
  | { status: "missing" }
  | { status: "unsafe"; reason: string }
  | { status: "unreadable"; reason: string };

type OpenedDirectory =
  | { status: "directory"; fd: number; stats: Stats }
  | OpenFailure;

function emptyTree(): TreeInfo {
  return { files: [], bytes: 0, newestMtimeMs: 0 };
}

function procFdPath(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

function dirEntryPath(parentFd: number, name: string): string {
  return `${procFdPath(parentFd)}/${name}`;
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function openFailure(error: unknown, kind: "path" | "directory"): OpenFailure {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return { status: "missing" };
  if (code === "ELOOP" || code === "ENOTDIR") {
    return { status: "unsafe", reason: NOT_REGULAR_DIRECTORY_REASON };
  }
  const label = kind === "directory" ? "unreadable directory" : "unreadable path";
  return { status: "unreadable", reason: `${label}: ${errorMessage(error)}` };
}

function openDirectoryFrom(home: string, target: string): OpenedDirectory {
  const relativePath = relative(home, target);
  if (
    relativePath === ""
    || relativePath === ".."
    || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath)
  ) {
    return { status: "unsafe", reason: NOT_REGULAR_DIRECTORY_REASON };
  }
  const parts = relativePath.split(sep).filter((part) => part !== "");
  let currentFd: number;
  try {
    currentFd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (error) {
    return openFailure(error, "path");
  }
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    let nextFd: number;
    try {
      nextFd = openSync(dirEntryPath(currentFd, part), OPEN_DIRECTORY_FLAGS);
    } catch (error) {
      closeSync(currentFd);
      return openFailure(error, index < parts.length - 1 ? "path" : "directory");
    }
    closeSync(currentFd);
    currentFd = nextFd;
  }
  try {
    return { status: "directory", fd: currentFd, stats: fstatSync(currentFd) };
  } catch (error) {
    closeSync(currentFd);
    return { status: "unreadable", reason: `unreadable path: ${errorMessage(error)}` };
  }
}

function openChildDirectory(parentFd: number, name: string): OpenedDirectory {
  let fd: number;
  try {
    fd = openSync(dirEntryPath(parentFd, name), OPEN_DIRECTORY_FLAGS);
  } catch (error) {
    return openFailure(error, "directory");
  }
  try {
    return { status: "directory", fd, stats: fstatSync(fd) };
  } catch (error) {
    closeSync(fd);
    return openFailure(error, "directory");
  }
}

function inspectTree(home: string, root: string): TreeInspection {
  const result = emptyTree();
  const opened = openDirectoryFrom(home, root);
  if (opened.status === "missing" || opened.status === "unsafe") return { status: "skipped" };
  if (opened.status === "unreadable") {
    return { status: "rejected", path: root, reason: opened.reason };
  }
  result.newestMtimeMs = Number(opened.stats.mtimeMs);
  let rejection: { path: string; reason: string } | undefined;
  const reject = (path: string, reason: string): void => {
    if (rejection === undefined) rejection = { path, reason };
  };
  const visitDirectory = (fd: number, path: string, stats: Stats): void => {
    if (rejection !== undefined) return;
    result.newestMtimeMs = Math.max(result.newestMtimeMs, Number(stats.mtimeMs));
    let entries: Dirent[];
    try {
      entries = readdirSync(procFdPath(fd), { withFileTypes: true });
    } catch (error) {
      if (!isEnoent(error)) reject(path, `unreadable directory: ${errorMessage(error)}`);
      return;
    }
    for (const entry of entries) {
      if (rejection !== undefined) return;
      const childPath = join(path, entry.name);
      let childStats: Stats;
      try {
        childStats = lstatSync(dirEntryPath(fd, entry.name));
      } catch (error) {
        if (!isEnoent(error)) reject(childPath, `unreadable path: ${errorMessage(error)}`);
        continue;
      }
      if (childStats.isSymbolicLink()) continue;
      if (childStats.isDirectory()) {
        const child = openChildDirectory(fd, entry.name);
        if (child.status === "missing" || child.status === "unsafe") continue;
        if (child.status === "unreadable") {
          reject(childPath, child.reason);
          continue;
        }
        try {
          visitDirectory(child.fd, childPath, child.stats);
        } finally {
          closeSync(child.fd);
        }
        continue;
      }
      if (childStats.isFile()) {
        result.files.push(childPath);
        result.bytes += Number(childStats.size);
        result.newestMtimeMs = Math.max(result.newestMtimeMs, Number(childStats.mtimeMs));
      }
    }
  };
  try {
    visitDirectory(opened.fd, root, opened.stats);
  } finally {
    closeSync(opened.fd);
  }
  if (rejection !== undefined) return { status: "rejected", path: rejection.path, reason: rejection.reason };
  return { status: "readable", tree: result };
}

function safeRegularFileStats(home: string, path: string): Stats | null {
  const opened = openDirectoryFrom(home, dirname(path));
  if (opened.status !== "directory") return null;
  try {
    let stats: Stats;
    try {
      stats = lstatSync(dirEntryPath(opened.fd, basename(path)));
    } catch {
      return null;
    }
    return stats.isFile() && !stats.isSymbolicLink() ? stats : null;
  } finally {
    closeSync(opened.fd);
  }
}

function removeRegularFile(home: string, path: string): number | null {
  const opened = openDirectoryFrom(home, dirname(path));
  if (opened.status !== "directory") return null;
  try {
    const entryPath = dirEntryPath(opened.fd, basename(path));
    let stats: Stats;
    try {
      stats = lstatSync(entryPath);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    if (!stats.isFile() || stats.isSymbolicLink()) return null;
    try {
      unlinkSync(entryPath);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    return Number(stats.size);
  } finally {
    closeSync(opened.fd);
  }
}

function removeDirectoryContents(fd: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync(procFdPath(fd));
  } catch (error) {
    if (isEnoent(error)) return true;
    throw error;
  }
  for (const name of entries) {
    const entryPath = dirEntryPath(fd, name);
    let stats: Stats;
    try {
      stats = lstatSync(entryPath);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      let childFd: number;
      try {
        childFd = openSync(entryPath, OPEN_DIRECTORY_FLAGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        if (code === "ELOOP" || code === "ENOTDIR") return false;
        throw error;
      }
      let removed: boolean;
      try {
        removed = removeDirectoryContents(childFd);
      } finally {
        closeSync(childFd);
      }
      if (!removed) return false;
      try {
        rmdirSync(entryPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        if (code === "ELOOP" || code === "ENOTDIR") return false;
        throw error;
      }
      continue;
    }
    try {
      unlinkSync(entryPath);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
  return true;
}

function removeTree(home: string, root: string): boolean {
  const opened = openDirectoryFrom(home, root);
  if (opened.status === "missing") return true;
  if (opened.status !== "directory") return false;
  try {
    if (!removeDirectoryContents(opened.fd)) return false;
  } finally {
    closeSync(opened.fd);
  }
  const parent = openDirectoryFrom(home, dirname(root));
  if (parent.status === "missing") return true;
  if (parent.status !== "directory") return false;
  try {
    try {
      rmdirSync(dirEntryPath(parent.fd, basename(root)));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return true;
      if (code === "ELOOP" || code === "ENOTDIR") return false;
      throw error;
    }
    return true;
  } finally {
    closeSync(parent.fd);
  }
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function isValidAgentRunId(name: string): boolean {
  return SAFE_AGENT_RUN_ID.test(name);
}

type RootListing =
  | { status: "missing" }
  | { status: "rejected"; reason: string }
  | { status: "readable"; entries: Dirent[] };

function listRoot(home: string, root: string): RootListing {
  const opened = openDirectoryFrom(home, root);
  if (opened.status === "missing") return { status: "missing" };
  if (opened.status !== "directory") return { status: "rejected", reason: opened.reason };
  try {
    return {
      status: "readable",
      entries: readdirSync(procFdPath(opened.fd), { withFileTypes: true }),
    };
  } catch (error) {
    if (isEnoent(error)) return { status: "missing" };
    return { status: "rejected", reason: `unreadable directory: ${errorMessage(error)}` };
  } finally {
    closeSync(opened.fd);
  }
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
  onRejectedRoot: (category: RetentionRootCategory, root: string, reason: string) => void,
): DelegatedSessionFile[] {
  const root = resolve(paths.sessionsDirectory, "delegated");
  const listing = listRoot(paths.home, root);
  if (listing.status === "missing") return [];
  if (listing.status === "rejected") {
    onRejectedRoot("delegated_sessions", root, listing.reason);
    return [];
  }
  const files: DelegatedSessionFile[] = [];
  for (const roleEntry of listing.entries) {
    if (!roleEntry.isDirectory() || roleEntry.isSymbolicLink()) continue;
    if (!SAFE_DELEGATED_ROLE.test(roleEntry.name)) continue;
    const roleDirectory = resolve(root, roleEntry.name);
    if (!roleDirectory.startsWith(`${root}${sep}`)) continue;
    const roleOpened = openDirectoryFrom(paths.home, roleDirectory);
    if (roleOpened.status === "missing") continue;
    if (roleOpened.status !== "directory") {
      onRejectedRoot("delegated_sessions", roleDirectory, roleOpened.reason);
      continue;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(procFdPath(roleOpened.fd), { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) continue;
      onRejectedRoot(
        "delegated_sessions",
        roleDirectory,
        `unreadable directory: ${errorMessage(error)}`,
      );
      continue;
    } finally {
      closeSync(roleOpened.fd);
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".jsonl")) continue;
      const sessionId = delegatedSessionIdFromFilename(entry.name);
      if (sessionId === null) continue;
      const path = resolve(roleDirectory, entry.name);
      if (!path.startsWith(`${roleDirectory}${sep}`)) continue;
      const stats = safeRegularFileStats(paths.home, path);
      if (stats === null) continue;
      files.push({
        name: entry.name,
        role: roleEntry.name,
        sessionId,
        path,
        mtimeMs: Number(stats.mtimeMs),
      });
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

  #warnRejectedRoot(category: RetentionRootCategory, root: string, reason: string): void {
    try {
      this.#logger({
        level: "warn",
        event: "retention_root_rejected",
        category,
        path: root,
        reason,
        message: `retention skipped: ${reason}`,
      });
    } catch {
      // Logging must not interrupt retention inspection or purge.
    }
  }

  #delegatedSessionFiles(): DelegatedSessionFile[] {
    return delegatedSessionFiles(this.paths, (category, root, reason) => {
      this.#warnRejectedRoot(category, root, reason);
    });
  }

  public stats(): RetentionStats {
    const rejectedRoots: RetentionRejectedRoot[] = [];
    const rejectRoot = (category: RetentionRootCategory, root: string, reason: string): void => {
      rejectedRoots.push({ category, path: root, reason });
      this.#warnRejectedRoot(category, root, reason);
    };
    const delegated = delegatedSessionFiles(this.paths, rejectRoot);
    const delegatedBytes = delegated.reduce((total, file) => {
      const stats = safeRegularFileStats(this.paths.home, file.path);
      return total + (stats === null ? 0 : Number(stats.size));
    }, 0);

    const agentRunsRoot = this.paths.agentRunsDirectory;
    let agentRunDirectories = 0;
    let agentRunFiles = 0;
    let agentRunBytes = 0;
    const agentRunsListing = listRoot(this.paths.home, agentRunsRoot);
    if (agentRunsListing.status === "rejected") {
      rejectRoot("agent_runs", agentRunsRoot, agentRunsListing.reason);
    } else if (agentRunsListing.status === "readable") {
      for (const entry of agentRunsListing.entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!isValidAgentRunId(entry.name)) continue;
        const runDirectory = join(agentRunsRoot, entry.name);
        const inspection = inspectTree(this.paths.home, runDirectory);
        if (inspection.status === "skipped") continue;
        agentRunDirectories += 1;
        if (inspection.status === "rejected") {
          rejectRoot("agent_runs", inspection.path, inspection.reason);
          continue;
        }
        agentRunFiles += inspection.tree.files.length;
        agentRunBytes += inspection.tree.bytes;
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
        const size = removeRegularFile(this.paths.home, file.path);
        if (size === null) continue;
        result.delegatedSessions.files += 1;
        result.delegatedSessions.bytes += size;
        result.delegatedSessions.items.push(relativePosix(this.paths.home, file.path));
      }
    }

    if (config.agentRunRetentionDays > 0) {
      const root = this.paths.agentRunsDirectory;
      const rootListing = listRoot(this.paths.home, root);
      if (rootListing.status === "rejected") {
        this.#warnRejectedRoot("agent_runs", root, rootListing.reason);
      }
      const dreamLease = this.#inspectDreamLease();
      result.dreamLease = dreamLease;
      if (dreamLease.active) {
        result.agentRuns.skippedActiveDream = true;
      } else if (rootListing.status === "readable") {
        const cutoffMs = nowMs - config.agentRunRetentionDays * DAY_MS;
        for (const entry of rootListing.entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (!isValidAgentRunId(entry.name)) continue;
          if (this.#isAgentRunActive?.(entry.name) === true) {
            result.agentRuns.skippedActive += 1;
            continue;
          }
          const runDirectory = join(root, entry.name);
          const inspection = inspectTree(this.paths.home, runDirectory);
          if (inspection.status === "skipped") continue;
          if (inspection.status === "rejected") {
            this.#warnRejectedRoot("agent_runs", inspection.path, inspection.reason);
            continue;
          }
          const tree = inspection.tree;
          if (tree.newestMtimeMs >= cutoffMs) continue;
          if (!removeTree(this.paths.home, runDirectory)) continue;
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
