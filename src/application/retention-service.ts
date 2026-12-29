import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import type { ChatSummary } from "../domain/chat.js";
import type { RuntimePaths } from "../domain/config.js";
import type { DreamLockReadResult } from "../domain/dream-lock.js";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
import {
  MAX_NOTIFICATION_BODY_CHARS,
  type NotificationPublisher,
  type NotificationRecord,
} from "../domain/notification.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { readDreamLockReadOnly } from "../infrastructure/dream-lock-repository.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { SystemProcessLiveness } from "../infrastructure/process-liveness.js";
import { readRetentionConfig } from "../infrastructure/runtime-config.js";
import { classifyDreamLockWithLiveness, probeProcessStatus } from "./dream-lock.js";
import type { ProcessLiveness } from "./ports.js";

const DAY_MS = 86_400_000;
const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ARCHIVE_SUFFIX = 9_999;

export const RETENTION_INTERVAL_MS = DAY_MS;
export const RETENTION_LOCK_FILE = "retention.lock";

export interface RetentionChatStore {
  listAll(): ChatSummary[];
  delete(id: string): boolean;
}

export interface RetentionServiceOptions {
  chats?: RetentionChatStore;
  notifications?: NotificationPublisher;
  now?: () => Date;
  isBusy?: (chatId: string) => boolean;
  isAgentRunActive?: (runId: string) => boolean;
  isDelegatedSessionActive?: (role: string, sessionId: string) => boolean;
  onChatDeleted?: (chatId: string) => void;
  liveness?: ProcessLiveness;
}

export interface PruneRequest {
  sessions?: boolean;
  agentRuns?: boolean;
  artifacts?: boolean;
  olderThanDays?: number;
  dryRun?: boolean;
  isBusy?: (chatId: string) => boolean;
}

export interface RetentionClassSummary {
  enabled: boolean;
  days: number;
  files: number;
  bytes: number;
  items: string[];
}

export interface RetentionResult {
  dryRun: boolean;
  sessions: RetentionClassSummary & {
    chats: number;
    orphanFiles: number;
    skippedBusy: number;
    skippedActive: number;
    skippedActiveDelegated: number;
  };
  agentRuns: RetentionClassSummary & { runs: number; skippedActiveDream: boolean };
  artifacts: RetentionClassSummary & { directories: number; skippedBusy: number };
  uploads: {
    files: number;
    bytes: number;
    directories: number;
    items: string[];
  };
  memoryHistory: {
    enabled: boolean;
    days: number;
    records: number;
    bytes: number;
    keptRecords: number;
    items: string[];
    skippedActiveDream: boolean;
  };
  dreamLease: DreamLeaseInspection | null;
  totals: { items: number; bytes: number };
  notification: NotificationRecord | null;
}

export interface RetentionStats {
  sessions: { files: number; bytes: number };
  agentRuns: { directories: number; files: number; bytes: number };
  artifacts: { directories: number; files: number; bytes: number };
  uploads: { directories: number; files: number; bytes: number };
  memoryHistory: { records: number; bytes: number };
}

interface TreeInfo {
  files: string[];
  bytes: number;
  newestMtimeMs: number;
}

interface SessionFile {
  name: string;
  path: string;
  mtimeMs: number;
}

interface DelegatedSessionFile extends SessionFile {
  role: string;
  sessionId: string;
}

interface RetentionLockRecord {
  version: 1;
  pid: number;
  bootId: string | null;
  starttime: string | null;
  acquiredAt: string;
}

export interface DreamLeaseInspection {
  active: boolean;
  reason: string;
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

function readChatsReadOnly(databaseFile: string): ChatSummary[] {
  if (!existsSync(databaseFile)) return [];
  let database: DatabaseSync | null = null;
  try {
    if (existsSync(`${databaseFile}-wal`)) {
      database = new DatabaseSync(databaseFile, { readOnly: true });
    } else {
      const url = pathToFileURL(databaseFile);
      url.searchParams.set("immutable", "1");
      database = new DatabaseSync(url, { readOnly: true });
    }
    const rows = database.prepare(
      "SELECT id, title, created_at, updated_at FROM chats ORDER BY updated_at DESC, id DESC",
    ).all() as Array<{ id: string; title: string; created_at: string; updated_at: string }>;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      busy: false,
    }));
  } catch (error) {
    throw new AppError(
      "chat_store_read_failed",
      `Could not read chat rows from ${databaseFile}: ${errorMessage(error)}`,
      500,
    );
  } finally {
    database?.close();
  }
}

function readRetentionLock(path: string): RetentionLockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.version !== 1
      || typeof record.pid !== "number"
      || !Number.isSafeInteger(record.pid)
      || record.pid <= 0
      || (record.bootId !== null && typeof record.bootId !== "string")
      || (record.starttime !== null && typeof record.starttime !== "string")
      || typeof record.acquiredAt !== "string"
      || record.acquiredAt.length === 0
    ) {
      return null;
    }
    return {
      version: 1,
      pid: record.pid,
      bootId: record.bootId,
      starttime: record.starttime,
      acquiredAt: record.acquiredAt,
    };
  } catch {
    return null;
  }
}

function sessionFiles(paths: RuntimePaths): SessionFile[] {
  if (!existsSync(paths.sessionsDirectory)) return [];
  let entries;
  try {
    entries = readdirSync(paths.sessionsDirectory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: SessionFile[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".jsonl")) continue;
    const path = resolve(paths.sessionsDirectory, entry.name);
    if (!path.startsWith(`${resolve(paths.sessionsDirectory)}${sep}`)) continue;
    try {
      const stats = lstatSync(path);
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      files.push({ name: entry.name, path, mtimeMs: Number(stats.mtimeMs) });
    } catch {
      continue;
    }
  }
  return files;
}

const SAFE_DELEGATED_ROLE = /^[a-z][a-z0-9_-]{0,63}$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PI_SESSION_FILENAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z_(.+)$/;

// Pi writes session files as <timestamp>_<sessionId>.jsonl; accept the bare <sessionId>.jsonl
// form too for legacy fixtures and manually created files.
function delegatedSessionIdFromFilename(name: string): string | null {
  if (!name.endsWith(".jsonl")) return null;
  const stem = name.slice(0, -".jsonl".length);
  const piMatch = PI_SESSION_FILENAME.exec(stem);
  const candidate = piMatch === null ? stem : (piMatch[1] ?? "");
  return SAFE_SESSION_ID.test(candidate) ? candidate : null;
}

function delegatedSessionFiles(paths: RuntimePaths): DelegatedSessionFile[] {
  const root = resolve(paths.sessionsDirectory, "delegated");
  if (!existsSync(root)) return [];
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

function uploadDirectories(paths: RuntimePaths): Array<{ name: string; path: string }> {
  const root = join(paths.home, "uploads");
  if (!existsSync(root)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const directories: Array<{ name: string; path: string }> = [];
  for (const entry of entries) {
    if (!SAFE_CHAT_ID.test(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      const stats = lstatSync(path);
      if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    directories.push({ name: entry.name, path });
  }
  return directories;
}

function isRealDirectory(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function artifactDirectories(paths: RuntimePaths): Array<{ name: string; path: string }> {
  const root = paths.artifactsDirectory;
  if (!isRealDirectory(root)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const directories: Array<{ name: string; path: string }> = [];
  for (const entry of entries) {
    if (!SAFE_CHAT_ID.test(entry.name)) continue;
    const path = join(root, entry.name);
    if (!isRealDirectory(path)) continue;
    directories.push({ name: entry.name, path });
  }
  return directories;
}

function matchSessionChat(
  file: SessionFile,
  knownIds: ReadonlySet<string>,
  sortedIds: string[],
): string | null {
  const base = file.name.slice(0, -".jsonl".length);
  if (knownIds.has(base)) return base;
  for (const id of sortedIds) {
    if (base.endsWith(`_${id}`)) return id;
  }
  return null;
}

function emptyClass(days: number): RetentionClassSummary {
  return { enabled: days > 0, days, files: 0, bytes: 0, items: [] };
}

export class RetentionService {
  readonly #chats: RetentionChatStore | undefined;
  readonly #notifications: NotificationPublisher | undefined;
  readonly #now: () => Date;
  readonly #defaultIsBusy: ((chatId: string) => boolean) | undefined;
  readonly #isAgentRunActive: ((runId: string) => boolean) | undefined;
  readonly #isDelegatedSessionActive: ((role: string, sessionId: string) => boolean) | undefined;
  readonly #onChatDeleted: ((chatId: string) => void) | undefined;
  readonly #liveness: ProcessLiveness;

  public constructor(
    private readonly paths: RuntimePaths,
    options: RetentionServiceOptions = {},
  ) {
    this.#chats = options.chats;
    this.#notifications = options.notifications;
    this.#now = options.now ?? (() => new Date());
    this.#defaultIsBusy = options.isBusy;
    this.#isAgentRunActive = options.isAgentRunActive;
    this.#isDelegatedSessionActive = options.isDelegatedSessionActive;
    this.#onChatDeleted = options.onChatDeleted;
    this.#liveness = options.liveness ?? new SystemProcessLiveness();
  }

  public stats(): RetentionStats {
    const sessions = sessionFiles(this.paths);
    const delegated = delegatedSessionFiles(this.paths);
    const sessionBytes = [...sessions, ...delegated].reduce(
      (total, file) => total + statSync(file.path).size,
      0,
    );

    const agentRunsRoot = this.paths.agentRunsDirectory;
    let agentRunDirectories = 0;
    let agentRunFiles = 0;
    let agentRunBytes = 0;
    if (existsSync(agentRunsRoot)) {
      let entries: Dirent[];
      try {
        entries = readdirSync(agentRunsRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        agentRunDirectories += 1;
        const tree = inspectTree(join(agentRunsRoot, entry.name));
        agentRunFiles += tree.files.length;
        agentRunBytes += tree.bytes;
      }
    }

    const artifactsRoot = this.paths.artifactsDirectory;
    let artifactDirectoriesCount = 0;
    let artifactFiles = 0;
    let artifactBytes = 0;
    if (isRealDirectory(artifactsRoot)) {
      let entries: Dirent[];
      try {
        entries = readdirSync(artifactsRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!SAFE_CHAT_ID.test(entry.name)) continue;
        artifactDirectoriesCount += 1;
        const tree = inspectTree(join(artifactsRoot, entry.name));
        artifactFiles += tree.files.length;
        artifactBytes += tree.bytes;
      }
    }

    const uploadsRoot = join(this.paths.home, "uploads");
    let uploadDirectories = 0;
    let uploadFiles = 0;
    let uploadBytes = 0;
    if (existsSync(uploadsRoot)) {
      let entries: Dirent[];
      try {
        entries = readdirSync(uploadsRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        uploadDirectories += 1;
        const tree = inspectTree(join(uploadsRoot, entry.name));
        uploadFiles += tree.files.length;
        uploadBytes += tree.bytes;
      }
    }

    const historyPath = join(this.paths.memoryDirectory, "history.jsonl");
    let historyRecords = 0;
    let historyBytes = 0;
    if (existsSync(historyPath)) {
      try {
        const stats = statSync(historyPath);
        historyBytes = Number(stats.size);
        historyRecords = readFileSync(historyPath, "utf8")
          .split("\n")
          .filter((line) => line.trim() !== "").length;
      } catch {
        historyRecords = 0;
        historyBytes = 0;
      }
    }

    return {
      sessions: { files: sessions.length + delegated.length, bytes: sessionBytes },
      agentRuns: {
        directories: agentRunDirectories,
        files: agentRunFiles,
        bytes: agentRunBytes,
      },
      artifacts: { directories: artifactDirectoriesCount, files: artifactFiles, bytes: artifactBytes },
      uploads: { directories: uploadDirectories, files: uploadFiles, bytes: uploadBytes },
      memoryHistory: { records: historyRecords, bytes: historyBytes },
    };
  }

  public run(request: PruneRequest = {}): RetentionResult {
    const config = readRetentionConfig(this.paths);
    const dryRun = request.dryRun === true;
    const explicitSelection = request.sessions === true
      || request.agentRuns === true
      || request.artifacts === true;
    const selectSessions = explicitSelection ? request.sessions === true : true;
    const selectAgentRuns = explicitSelection ? request.agentRuns === true : true;
    const selectArtifacts = explicitSelection ? request.artifacts === true : true;
    const selectMemoryHistory = explicitSelection ? false : true;
    const override = request.olderThanDays;
    const sessionDays = selectSessions ? (override ?? config.sessionRetentionDays) : 0;
    const agentRunDays = selectAgentRuns ? (override ?? config.agentRunRetentionDays) : 0;
    const artifactDays = selectArtifacts ? (override ?? config.artifactRetentionDays) : 0;
    const memoryHistoryDays = selectMemoryHistory
      ? (override ?? config.memoryHistoryRetentionDays)
      : 0;
    const nowMs = this.#now().getTime();
    const isBusy = request.isBusy ?? this.#defaultIsBusy;

    const result: RetentionResult = {
      dryRun,
      sessions: {
        ...emptyClass(sessionDays),
        chats: 0,
        orphanFiles: 0,
        skippedBusy: 0,
        skippedActive: 0,
        skippedActiveDelegated: 0,
      },
      agentRuns: { ...emptyClass(agentRunDays), runs: 0, skippedActiveDream: false },
      artifacts: { ...emptyClass(artifactDays), directories: 0, skippedBusy: 0 },
      uploads: { files: 0, bytes: 0, directories: 0, items: [] },
      memoryHistory: {
        enabled: memoryHistoryDays > 0,
        days: memoryHistoryDays,
        records: 0,
        bytes: 0,
        keptRecords: 0,
        items: [],
        skippedActiveDream: false,
      },
      dreamLease: null,
      totals: { items: 0, bytes: 0 },
      notification: null,
    };

    if (sessionDays <= 0 && agentRunDays <= 0 && memoryHistoryDays <= 0 && artifactDays <= 0) {
      return result;
    }

    const releaseLock = dryRun ? () => {} : this.#acquireLock();
    try {
      const chatStore = this.#openChatStore(dryRun);
      try {
        const chats = chatStore.store === null ? [] : chatStore.store.listAll();
        const known = new Set(chats.map((chat) => chat.id));
        const sortedIds = [...known].sort((left, right) => right.length - left.length);

        const sessionArtifactPaths = new Set<string>();
        if (sessionDays > 0) {
          const cutoffMs = nowMs - sessionDays * DAY_MS;
          const files = sessionFiles(this.paths);
          const filesByChat = new Map<string, SessionFile[]>();
          const orphanSessions: SessionFile[] = [];
          for (const file of files) {
            const chatId = matchSessionChat(file, known, sortedIds);
            if (chatId === null) {
              orphanSessions.push(file);
              continue;
            }
            const list = filesByChat.get(chatId);
            if (list === undefined) filesByChat.set(chatId, [file]);
            else list.push(file);
          }
          const uploadsByChat = new Map(uploadDirectories(this.paths).map((dir) => [dir.name, dir.path]));
          const artifactsByChat = new Map(
            artifactDirectories(this.paths).map((dir) => [dir.name, dir.path]),
          );

          for (const chat of chats) {
            const chatFiles = filesByChat.get(chat.id) ?? [];
            const uploadDir = uploadsByChat.get(chat.id);
            const uploadTree = uploadDir === undefined ? emptyTree() : inspectTree(uploadDir);
            const artifactDir = artifactsByChat.get(chat.id);
            const artifactTree = artifactDir === undefined ? emptyTree() : inspectTree(artifactDir);
            if (isBusy?.(chat.id) === true) {
              result.sessions.skippedBusy += 1;
              continue;
            }
            const updatedMs = Date.parse(chat.updatedAt);
            if (!Number.isFinite(updatedMs)) {
              result.sessions.skippedActive += 1;
              continue;
            }
            let newestMs = updatedMs;
            for (const file of chatFiles) newestMs = Math.max(newestMs, file.mtimeMs);
            newestMs = Math.max(newestMs, uploadTree.newestMtimeMs);
            for (const file of artifactTree.files) {
              newestMs = Math.max(newestMs, Number(lstatSync(file).mtimeMs));
            }
            if (newestMs >= cutoffMs) {
              result.sessions.skippedActive += 1;
              continue;
            }

            const chatSessionItems = chatFiles.map((file) => relativePosix(this.paths.home, file.path));
            const rowOnly = chatSessionItems.length === 0
              && uploadDir === undefined
              && artifactDir === undefined;
            const nextBytes = chatFiles.reduce(
              (total, file) => total + statSync(file.path).size,
              0,
            );
            if (uploadDir !== undefined) {
              result.uploads.directories += 1;
              result.uploads.files += uploadTree.files.length;
              result.uploads.bytes += uploadTree.bytes;
              result.uploads.items.push(relativePosix(this.paths.home, uploadDir));
            }
            if (artifactDir !== undefined) {
              sessionArtifactPaths.add(artifactDir);
              result.artifacts.directories += 1;
              result.artifacts.files += artifactTree.files.length;
              result.artifacts.bytes += artifactTree.bytes;
              result.artifacts.items.push(relativePosix(this.paths.home, artifactDir));
            }
            result.sessions.chats += 1;
            result.sessions.files += chatFiles.length;
            result.sessions.bytes += nextBytes;
            result.sessions.items.push(...chatSessionItems);
            if (rowOnly) result.sessions.items.push(`chats/${chat.id}`);

            if (!dryRun) {
              const deleted = chatStore.store?.delete(chat.id) === true;
              if (deleted) this.#onChatDeleted?.(chat.id);
              const targets: Array<{ source: string; bytes: number }> = [];
              for (const file of chatFiles) {
                targets.push({ source: file.path, bytes: this.#archiveFile(file.path) });
              }
              if (uploadDir !== undefined) {
                for (const file of uploadTree.files) {
                  targets.push({ source: file, bytes: this.#archiveFile(file) });
                }
              }
              if (artifactDir !== undefined) {
                for (const file of artifactTree.files) {
                  targets.push({ source: file, bytes: this.#archiveFile(file) });
                }
              }
              for (const target of targets) removeTree(target.source);
              if (uploadDir !== undefined) removeTree(uploadDir);
              if (artifactDir !== undefined) removeTree(artifactDir);
            }
          }

          for (const file of orphanSessions) {
            if (file.mtimeMs >= cutoffMs) continue;
            result.sessions.orphanFiles += 1;
            result.sessions.files += 1;
            result.sessions.bytes += statSync(file.path).size;
            result.sessions.items.push(relativePosix(this.paths.home, file.path));
            if (!dryRun) {
              this.#archiveFile(file.path);
              removeTree(file.path);
            }
          }

          for (const file of delegatedSessionFiles(this.paths)) {
            if (file.mtimeMs >= cutoffMs) continue;
            if (
              this.#isDelegatedSessionActive?.(file.role, file.sessionId) === true
              || this.#isAgentRunActive?.(file.sessionId) === true
            ) {
              result.sessions.skippedActive += 1;
              result.sessions.skippedActiveDelegated += 1;
              continue;
            }
            result.sessions.orphanFiles += 1;
            result.sessions.files += 1;
            result.sessions.bytes += statSync(file.path).size;
            result.sessions.items.push(relativePosix(this.paths.home, file.path));
            if (!dryRun) {
              this.#archiveFile(file.path);
              removeTree(file.path);
            }
          }

          for (const directory of uploadDirectories(this.paths)) {
            if (known.has(directory.name)) continue;
            const tree = inspectTree(directory.path);
            if (tree.newestMtimeMs >= cutoffMs) continue;
            result.uploads.directories += 1;
            result.uploads.files += tree.files.length;
            result.uploads.bytes += tree.bytes;
            result.uploads.items.push(relativePosix(this.paths.home, directory.path));
            if (!dryRun) {
              for (const file of tree.files) this.#archiveFile(file);
              removeTree(directory.path);
            }
          }

          for (const directory of artifactDirectories(this.paths)) {
            if (known.has(directory.name)) continue;
            const tree = inspectTree(directory.path);
            const newestFileMtimeMs = tree.files.reduce(
              (newest, file) => Math.max(newest, Number(lstatSync(file).mtimeMs)),
              0,
            );
            const newestMs = tree.files.length === 0 ? tree.newestMtimeMs : newestFileMtimeMs;
            if (newestMs >= cutoffMs) continue;
            sessionArtifactPaths.add(directory.path);
            result.artifacts.directories += 1;
            result.artifacts.files += tree.files.length;
            result.artifacts.bytes += tree.bytes;
            result.artifacts.items.push(relativePosix(this.paths.home, directory.path));
            if (!dryRun) {
              for (const file of tree.files) this.#archiveFile(file);
              removeTree(directory.path);
            }
          }
        }

        const dreamLease = agentRunDays > 0 || memoryHistoryDays > 0
          ? this.#inspectDreamLease()
          : null;
        result.dreamLease = dreamLease;

        if (artifactDays > 0) {
          const cutoffMs = nowMs - artifactDays * DAY_MS;
          for (const directory of artifactDirectories(this.paths)) {
            if (sessionArtifactPaths.has(directory.path)) continue;
            if (isBusy?.(directory.name) === true) {
              result.artifacts.skippedBusy += 1;
              continue;
            }
            const tree = inspectTree(directory.path);
            let prunedFiles = 0;
            for (const file of tree.files) {
              const stats = lstatSync(file);
              if (Number(stats.mtimeMs) >= cutoffMs) continue;
              prunedFiles += 1;
              result.artifacts.files += 1;
              result.artifacts.bytes += Number(stats.size);
              result.artifacts.items.push(relativePosix(this.paths.home, file));
              if (!dryRun) {
                this.#archiveFile(file);
                removeTree(file);
              }
            }
            if (prunedFiles > 0) {
              result.artifacts.directories += 1;
              if (!dryRun && prunedFiles === tree.files.length) removeTree(directory.path);
            }
          }
        }

        if (agentRunDays > 0) {
          if (dreamLease?.active === true) {
            result.agentRuns.skippedActiveDream = true;
          } else {
            const cutoffMs = nowMs - agentRunDays * DAY_MS;
            if (existsSync(this.paths.agentRunsDirectory)) {
              let entries: Dirent[];
              try {
                entries = readdirSync(this.paths.agentRunsDirectory, { withFileTypes: true });
              } catch {
                entries = [];
              }
              for (const entry of entries) {
                if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
                if (this.#isAgentRunActive?.(entry.name) === true) continue;
                const runDirectory = join(this.paths.agentRunsDirectory, entry.name);
                const tree = inspectTree(runDirectory);
                if (tree.newestMtimeMs >= cutoffMs) continue;
                result.agentRuns.runs += 1;
                result.agentRuns.files += tree.files.length;
                result.agentRuns.bytes += tree.bytes;
                result.agentRuns.items.push(relativePosix(this.paths.home, runDirectory));
                if (!dryRun) {
                  for (const file of tree.files) this.#archiveFile(file);
                  removeTree(runDirectory);
                }
              }
            }
          }
        }

        if (memoryHistoryDays > 0) {
          if (dreamLease?.active === true) {
            result.memoryHistory.skippedActiveDream = true;
          } else {
            this.#pruneMemoryHistory(
              result,
              nowMs - memoryHistoryDays * DAY_MS,
              dryRun,
            );
          }
        }
      } finally {
        chatStore.close();
      }

      result.totals.items = result.sessions.items.length
        + result.uploads.items.length
        + result.artifacts.items.length
        + result.agentRuns.items.length
        + result.memoryHistory.items.length;
      result.totals.bytes = result.sessions.bytes
        + result.uploads.bytes
        + result.artifacts.bytes
        + result.agentRuns.bytes
        + result.memoryHistory.bytes;

      if (!dryRun && result.totals.items > 0 && this.#notifications !== undefined) {
        result.notification = this.#publishNotification(result);
      }
      return result;
    } finally {
      releaseLock();
    }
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

  #acquireLock(): () => void {
    mkdirSync(this.paths.runDirectory, { recursive: true, mode: 0o700 });
    const lockPath = join(this.paths.runDirectory, RETENTION_LOCK_FILE);
    const record: RetentionLockRecord = {
      version: 1,
      pid: process.pid,
      bootId: this.#liveness.currentBootId(),
      starttime: this.#liveness.selfStarttime(),
      acquiredAt: this.#now().toISOString(),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const temporary = `${lockPath}.${process.pid}.${attempt}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
      try {
        linkSync(temporary, lockPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw new AppError(
            "retention_lock_failed",
            `Could not acquire retention lock ${lockPath}: ${errorMessage(error)}`,
            500,
          );
        }
        const existing = readRetentionLock(lockPath);
        if (existing === null) {
          throw new AppError(
            "retention_lock_corrupt",
            `Retention lock ${lockPath} is unreadable; confirm no prune is running and remove it`,
            500,
          );
        }
        const status = probeProcessStatus(
          this.#liveness,
          existing.pid,
          existing.starttime,
          existing.bootId,
        );
        if (status !== "dead") {
          throw new AppError(
            "retention_lock_held",
            `Retention prune is already running (pid ${existing.pid}); retry when it finishes`,
            409,
          );
        }
        rmSync(lockPath, { force: true });
        continue;
      } finally {
        rmSync(temporary, { force: true });
      }
      return () => {
        const current = readRetentionLock(lockPath);
        if (
          current !== null
          && current.pid === record.pid
          && current.acquiredAt === record.acquiredAt
        ) {
          rmSync(lockPath, { force: true });
        }
      };
    }
    throw new AppError("retention_lock_held", "Retention prune lock could not be acquired", 409);
  }

  #openChatStore(dryRun: boolean): {
    store: RetentionChatStore | null;
    close: () => void;
  } {
    if (this.#chats !== undefined) {
      return { store: this.#chats, close: () => {} };
    }
    if (dryRun) {
      const chats = readChatsReadOnly(this.paths.databaseFile);
      return {
        store: {
          listAll: () => chats,
          delete: () => false,
        },
        close: () => {},
      };
    }
    if (!existsSync(this.paths.databaseFile)) {
      return { store: null, close: () => {} };
    }
    const repository = new ChatRepository(this.paths.databaseFile);
    return {
      store: {
        listAll: () => repository.listAll(),
        delete: (id) => repository.delete(id),
      },
      close: () => { repository.close(); },
    };
  }

  #archiveRelative(relativeToHome: string, content: Buffer): void {
    const clean = relativeToHome.split("\\").join("/");
    if (clean.length === 0 || clean.startsWith("/") || clean.split("/").includes("..")) {
      throw new AppError("invalid_archive_path", "Artifact path must stay inside PI_KIT_HOME", 500);
    }
    this.#writeArchive(join(this.paths.archiveDirectory, `${clean}.gz`), content);
  }

  #writeArchive(targetBase: string, content: Buffer): void {
    mkdirSync(dirname(targetBase), { recursive: true, mode: 0o700 });
    let target = targetBase;
    if (existsSync(target)) {
      const stem = targetBase.slice(0, -".gz".length);
      let found = false;
      for (let index = 1; index <= MAX_ARCHIVE_SUFFIX; index += 1) {
        const candidate = `${stem}.${index}.gz`;
        if (!existsSync(candidate)) {
          target = candidate;
          found = true;
          break;
        }
      }
      if (!found) {
        throw new AppError(
          "archive_collision_exhausted",
          `No free archive path for ${targetBase} after ${MAX_ARCHIVE_SUFFIX} collision suffixes`,
          500,
        );
      }
    }
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, gzipSync(content), { mode: 0o600 });
    renameSync(temporary, target);
  }

  #archiveFile(source: string): number {
    const stats = lstatSync(source);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new AppError("invalid_archive_source", `Cannot archive non-regular file: ${source}`, 500);
    }
    const content = readFileSync(source);
    this.#archiveRelative(relativePosix(this.paths.home, source), content);
    return stats.size;
  }

  #pruneMemoryHistory(result: RetentionResult, cutoffMs: number, dryRun: boolean): void {
    const historyPath = join(this.paths.memoryDirectory, "history.jsonl");
    if (!existsSync(historyPath)) return;
    let raw: string;
    try {
      raw = readFileSync(historyPath, "utf8");
    } catch {
      return;
    }
    const lines = raw.split("\n").filter((line) => line.trim() !== "");
    if (lines.length === 0) return;
    const oldIndices: number[] = [];
    const oldLines: string[] = [];
    const keptLines: string[] = [];
    for (const [index, line] of lines.entries()) {
      let timestampMs = Number.NaN;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const timestamp = (parsed as Record<string, unknown>).timestamp;
          if (typeof timestamp === "string") timestampMs = Date.parse(timestamp);
        }
      } catch {
        timestampMs = Number.NaN;
      }
      if (Number.isFinite(timestampMs) && timestampMs < cutoffMs) {
        oldIndices.push(index);
        oldLines.push(line);
      } else {
        keptLines.push(line);
      }
    }
    if (oldLines.length === 0) return;
    result.memoryHistory.records = oldLines.length;
    result.memoryHistory.bytes = Buffer.byteLength(`${oldLines.join("\n")}\n`, "utf8");
    result.memoryHistory.keptRecords = keptLines.length;
    result.memoryHistory.items.push("memory/history.jsonl");
    if (dryRun) return;

    const stamp = this.#now().toISOString().replace(/[:.]/g, "-");
    this.#writeArchive(
      join(this.paths.archiveDirectory, "memory", `history-${stamp}.jsonl.gz`),
      Buffer.from(`${oldLines.join("\n")}\n`, "utf8"),
    );
    mkdirSync(this.paths.memoryDirectory, { recursive: true, mode: 0o700 });
    const temporary = join(this.paths.memoryDirectory, `.history.jsonl.${process.pid}.tmp`);
    const keptContent = keptLines.length === 0 ? "" : `${keptLines.join("\n")}\n`;
    writeFileSync(temporary, keptContent, { mode: 0o600 });
    renameSync(temporary, historyPath);

    const store = new MemoryStore();
    const cursorPath = join(this.paths.memoryDirectory, ".dream_cursor");
    if (existsSync(cursorPath)) {
      const oldCursor = store.readDreamCursor(this.paths);
      const removedBefore = oldIndices.filter((index) => index < oldCursor).length;
      const newCursor = Math.min(
        keptLines.length,
        Math.max(0, oldCursor - removedBefore),
      );
      if (newCursor !== oldCursor) store.writeDreamCursor(this.paths, newCursor);
    }
  }

  #publishNotification(result: RetentionResult): NotificationRecord | null {
    if (this.#notifications === undefined) return null;
    const lines = [
      `Cutoff policy: sessions ${result.sessions.days}d, agent-runs ${result.agentRuns.days}d, memory-history ${result.memoryHistory.days}d, artifacts ${result.artifacts.days}d`,
      `Sessions: ${result.sessions.files} files, ${result.sessions.chats} inactive chats, ${result.sessions.orphanFiles} orphan files, ${result.sessions.bytes} bytes`,
      `Uploads: ${result.uploads.files} files in ${result.uploads.directories} directories, ${result.uploads.bytes} bytes`,
      `Artifacts: ${result.artifacts.files} files in ${result.artifacts.directories} directories, ${result.artifacts.bytes} bytes (${result.artifacts.skippedBusy} busy skipped)`,
      `Agent runs: ${result.agentRuns.runs} runs (${result.agentRuns.files} files), ${result.agentRuns.bytes} bytes`,
      `Memory history: ${result.memoryHistory.records} records archived, ${result.memoryHistory.keptRecords} kept, ${result.memoryHistory.bytes} bytes`,
      `Skipped active chats: ${result.sessions.skippedActive - result.sessions.skippedActiveDelegated}, active delegated sessions: ${result.sessions.skippedActiveDelegated}, busy chats: ${result.sessions.skippedBusy}`,
      ...(result.agentRuns.skippedActiveDream || result.memoryHistory.skippedActiveDream
        ? [`Skipped live-state pruning while Dream lease is active/unverifiable/corrupt: ${result.dreamLease?.reason ?? "unknown reason"}`]
        : []),
      `Archive: ${this.paths.archiveDirectory}`,
    ];
    const body = lines.join("\n").slice(0, MAX_NOTIFICATION_BODY_CHARS);
    try {
      return this.#notifications.publish({
        level: "info",
        source: "retention",
        title: "Retention archived artifacts",
        body,
        ref: "/operations",
      });
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        code: "notification_publish_failed",
        message: errorMessage(error),
        stack: errorStack(error),
      }));
      return null;
    }
  }
}
