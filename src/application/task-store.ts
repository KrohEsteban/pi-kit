import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { AppError, errorMessage } from "../domain/errors.js";
import {
  applyTaskPatch,
  cloneTaskRecord,
  createTaskRecord,
  frozenTaskPatchFields,
  isValidTaskId,
  parseTaskPatch,
  renderTaskBrief,
  serializeTaskRecord,
  taskBriefSha256,
  toTaskSummary,
  validateReadyTask,
  validateTaskId,
  validateTaskRecord,
  type TaskDetail,
  type TaskRecord,
  type TaskSummary,
} from "../domain/tasks.js";

export interface TaskStorePaths {
  home?: string;
  tasksDirectory?: string;
}

export interface TaskStoreOptions {
  now?: () => Date;
}

type DirectoryState = "missing" | "directory" | "unsafe";

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function notFound(id: string): AppError {
  return new AppError("task_not_found", `Task "${id}" was not found`, 404);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Durable, chat-independent task store at `PI_KIT_HOME/tasks/<taskId>/task.json` and
 * `brief.md`. Task directories are mode 0700 and files mode 0600, written atomically. Paths
 * are validated UUIDs and symlink/traversal escapes are rejected.
 */
export class TaskStore {
  readonly #rootPath: string;
  readonly #now: () => Date;

  public constructor(paths: TaskStorePaths, options: TaskStoreOptions = {}) {
    const configured = paths.tasksDirectory
      ?? (paths.home === undefined ? undefined : join(paths.home, "tasks"));
    if (configured === undefined || configured.length === 0) {
      throw new AppError("task_store_unavailable", "Task store root is not configured", 500);
    }
    this.#rootPath = resolve(configured);
    this.#now = options.now ?? (() => new Date());
  }

  public list(): TaskSummary[] {
    const root = this.#root();
    if (this.#directoryState(root) !== "directory") return [];
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    const summaries: TaskSummary[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!isValidTaskId(entry.name)) continue;
      summaries.push(toTaskSummary(this.#readTask(entry.name)));
    }
    summaries.sort((left, right) => (
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    ));
    return summaries;
  }

  public get(id: string): TaskRecord {
    return cloneTaskRecord(this.#readTask(validateTaskId(id)));
  }

  public readBrief(id: string): string | null {
    const safeId = validateTaskId(id);
    const root = this.#root();
    const rootState = this.#directoryState(root);
    if (rootState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task store directory is not a regular directory: ${root}`,
        500,
      );
    }
    if (rootState === "missing") return null;
    const directory = this.#taskDirectory(safeId);
    const directoryState = this.#directoryState(directory);
    if (directoryState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task directory is not a regular directory: ${directory}`,
        500,
      );
    }
    if (directoryState === "missing") return null;
    const path = join(directory, "brief.md");
    let stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new AppError(
        "task_store_unavailable",
        `Task brief is not a regular file: ${path}`,
        500,
      );
    }
    return readFileSync(path, "utf8");
  }

  public readWithBrief(id: string): TaskDetail {
    const task = this.get(id);
    return { task, brief: this.readBrief(id) };
  }

  public directoryFor(id: string): string {
    return this.#taskDirectory(validateTaskId(id));
  }

  public pathFor(id: string, file: "task.json" | "brief.md" = "task.json"): string {
    return join(this.directoryFor(id), file);
  }

  public create(input: unknown): TaskRecord {
    const rawId = isRecord(input) && Object.prototype.hasOwnProperty.call(input, "id")
      ? validateTaskId(input.id)
      : randomUUID();
    const now = this.#now().toISOString();
    const task = createTaskRecord(input, { id: rawId, now });
    const root = this.#ensureRootDirectory();
    const directory = this.#taskDirectory(task.id);
    const directoryState = this.#directoryState(directory);
    if (directoryState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task directory is not a regular directory: ${directory}`,
        500,
      );
    }
    if (directoryState === "directory") {
      throw new AppError("task_exists", `Task "${task.id}" already exists`, 409);
    }
    mkdirSync(directory, { recursive: false, mode: 0o700 });
    chmodSync(directory, 0o700);
    try {
      this.#writeAtomic(directory, join(directory, "task.json"), serializeTaskRecord(task));
    } catch (error) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Preserve the primary write failure.
      }
      if (errorCode(error) === "ENOENT" && this.#directoryState(root) !== "directory") {
        throw new AppError("task_store_unavailable", `Task store directory vanished: ${root}`, 500);
      }
      throw error;
    }
    return cloneTaskRecord(task);
  }

  public update(id: string, rawPatch: unknown): TaskRecord {
    const current = this.#readTask(validateTaskId(id));
    const patch = parseTaskPatch(rawPatch);
    if (current.status !== "draft") {
      if (patch.status === "draft") {
        throw new AppError(
          "invalid_task_transition",
          `Task ${current.id} cannot return to draft after leaving draft`,
          409,
        );
      }
      const changed = frozenTaskPatchFields(current, patch);
      if (changed.length > 0) {
        throw new AppError(
          "task_brief_frozen",
          `Task ${current.id} brief fields are frozen after draft: ${changed.join(", ")}`,
          409,
        );
      }
    }
    const now = this.#now().toISOString();
    const candidate = applyTaskPatch(current, patch, now);
    let brief: string | null = null;
    if (candidate.status === "ready" && candidate.briefSha256 === null) {
      validateReadyTask(candidate);
      brief = renderTaskBrief(candidate);
      candidate.briefSha256 = taskBriefSha256(brief);
    }
    const directory = this.#taskDirectory(candidate.id);
    if (brief !== null) {
      this.#writeAtomic(directory, join(directory, "brief.md"), brief);
    }
    this.#writeAtomic(directory, join(directory, "task.json"), serializeTaskRecord(candidate));
    return cloneTaskRecord(candidate);
  }

  #root(): string {
    return this.#rootPath;
  }

  #taskDirectory(id: string): string {
    const root = this.#root();
    const directory = resolve(root, id);
    if (!directory.startsWith(`${root}${sep}`)) {
      throw new AppError("invalid_task_id", "Task id escapes the task store", 400);
    }
    return directory;
  }

  #directoryState(path: string): DirectoryState {
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return "unsafe";
      return "directory";
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "missing";
      throw error;
    }
  }

  #ensureRootDirectory(): string {
    const root = this.#root();
    const state = this.#directoryState(root);
    if (state === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task store directory is not a regular directory: ${root}`,
        500,
      );
    }
    if (state === "missing") {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
    }
    if (this.#directoryState(root) !== "directory") {
      throw new AppError(
        "task_store_unavailable",
        `Task store directory is not a regular directory: ${root}`,
        500,
      );
    }
    return root;
  }

  #readTask(id: string): TaskRecord {
    const safeId = validateTaskId(id);
    const root = this.#root();
    const rootState = this.#directoryState(root);
    if (rootState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task store directory is not a regular directory: ${root}`,
        500,
      );
    }
    if (rootState === "missing") throw notFound(safeId);
    const directory = this.#taskDirectory(safeId);
    const directoryState = this.#directoryState(directory);
    if (directoryState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task directory is not a regular directory: ${directory}`,
        500,
      );
    }
    if (directoryState === "missing") throw notFound(safeId);
    const path = join(directory, "task.json");
    let stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw notFound(safeId);
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new AppError(
        "task_store_unavailable",
        `Task file is not a regular file: ${path}`,
        500,
      );
    }
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw notFound(safeId);
      throw new AppError(
        "task_corrupt",
        `Task file ${path} could not be read: ${errorMessage(error)}`,
        500,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new AppError(
        "task_corrupt",
        `Task file ${path} is not valid JSON: ${errorMessage(error)}`,
        500,
      );
    }
    try {
      return validateTaskRecord(parsed, { id: safeId, path });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "task_corrupt",
        `Task file ${path} is invalid: ${errorMessage(error)}`,
        500,
      );
    }
  }

  #writeAtomic(directory: string, target: string, content: string): void {
    const resolvedDirectory = resolve(directory);
    const resolvedTarget = resolve(target);
    if (!resolvedTarget.startsWith(`${resolvedDirectory}${sep}`)) {
      throw new AppError("invalid_task_id", "Task file escapes the task directory", 400);
    }
    const directoryState = this.#directoryState(resolvedDirectory);
    if (directoryState === "unsafe") {
      throw new AppError(
        "task_store_unavailable",
        `Task directory is not a regular directory: ${resolvedDirectory}`,
        500,
      );
    }
    if (directoryState === "missing") {
      mkdirSync(resolvedDirectory, { recursive: true, mode: 0o700 });
      chmodSync(resolvedDirectory, 0o700);
    }
    const temporary = resolve(
      resolvedDirectory,
      `.${process.pid}-${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporary, resolvedTarget);
      chmodSync(resolvedTarget, 0o600);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the primary write failure.
      }
      throw error;
    }
  }
}
