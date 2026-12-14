import { existsSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import type { NewTaskInput, Task, TaskEvent, TaskSummary } from "../domain/task.js";
import { toTaskSummary } from "../domain/task.js";
import { readProjects } from "../infrastructure/runtime-config.js";
import type { TaskRunner } from "./ports.js";
import type { TaskRepository } from "../infrastructure/task-repository.js";

const MAX_TITLE_CHARS = 200;
const MAX_BRIEF_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 200_000;

function truncateOutput(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated]` : text;
}

export class TaskService {
  readonly #listeners = new Set<(event: TaskEvent) => void>();
  readonly #runs = new Map<string, Promise<void>>();

  public constructor(
    private readonly repository: TaskRepository,
    private readonly paths: RuntimePaths,
    private readonly runner: TaskRunner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public recoverInterrupted(): number {
    return this.repository.recoverInterrupted(this.now().toISOString());
  }

  public createTask(input: NewTaskInput): Task {
    const title = input.title.trim();
    const brief = input.brief.trim();
    const projectId = input.project.trim();
    if (title.length === 0 || title.length > MAX_TITLE_CHARS) {
      throw new AppError("invalid_task_title", `Task title must be between 1 and ${MAX_TITLE_CHARS} characters`, 400);
    }
    if (brief.length === 0 || brief.length > MAX_BRIEF_CHARS) {
      throw new AppError("invalid_task_brief", `Task brief must be between 1 and ${MAX_BRIEF_CHARS} characters`, 400);
    }
    const project = readProjects(this.paths).find((candidate) => candidate.id === projectId);
    if (project === undefined) {
      throw new AppError("unknown_project", `Project "${projectId}" is not configured in projects.json`, 400);
    }
    if (!existsSync(project.path) || !statSync(project.path).isDirectory()) {
      throw new AppError("project_path_missing", `Project path does not exist or is not a directory: ${project.path}`, 400);
    }
    const timestamp = this.now().toISOString();
    const task: Task = {
      id: randomUUID(),
      title,
      brief,
      project: project.id,
      cwd: project.path,
      status: "awaiting_approval",
      createdByChatId: input.createdByChatId ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: null,
      finishedAt: null,
      output: "",
      error: null,
    };
    this.repository.create(task);
    this.emit(task);
    return task;
  }

  public listTasks(): TaskSummary[] {
    return this.repository.list();
  }

  public getTask(id: string): Task {
    return this.repository.require(id);
  }

  public approve(id: string): Task {
    const task = this.repository.require(id);
    if (task.status !== "awaiting_approval") {
      throw new AppError("invalid_task_state", `Task is ${task.status} and cannot be approved`, 409);
    }
    if (this.repository.listActiveByCwd(task.cwd).length > 0) {
      throw new AppError("project_busy", "Another task is queued or running for this project", 409);
    }
    const timestamp = this.now().toISOString();
    task.status = "queued";
    task.updatedAt = timestamp;
    this.repository.save(task);
    this.emit(task);
    const run = this.#execute(task.id).finally(() => { this.#runs.delete(task.id); });
    this.#runs.set(task.id, run);
    return task;
  }

  public cancel(id: string): Task {
    const task = this.repository.require(id);
    if (task.status !== "queued" && task.status !== "running") {
      throw new AppError("invalid_task_state", `Task is ${task.status} and cannot be cancelled`, 409);
    }
    if (task.status === "running") this.runner.cancel(task.id);
    const timestamp = this.now().toISOString();
    task.status = "cancelled";
    task.finishedAt = timestamp;
    task.updatedAt = timestamp;
    this.repository.save(task);
    this.emit(task);
    return task;
  }

  public subscribe(listener: (event: TaskEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  public async waitForIdle(): Promise<void> {
    await Promise.all([...this.#runs.values()]);
  }

  public async dispose(): Promise<void> {
    await this.runner.dispose();
    this.repository.close();
    this.#listeners.clear();
  }

  async #execute(id: string): Promise<void> {
    const task = this.repository.require(id);
    if (task.status !== "queued") return;
    task.status = "running";
    task.startedAt = this.now().toISOString();
    task.updatedAt = task.startedAt;
    this.repository.save(task);
    this.emit(task);
    try {
      const result = await this.runner.run(task);
      const current = this.repository.require(id);
      if (current.status === "cancelled" || result.cancelled) {
        if (current.status !== "cancelled") {
          current.status = "cancelled";
          current.finishedAt = this.now().toISOString();
          current.updatedAt = current.finishedAt;
          this.repository.save(current);
          this.emit(current);
        }
        return;
      }
      current.output = truncateOutput(result.stdout);
      current.finishedAt = this.now().toISOString();
      current.updatedAt = current.finishedAt;
      if (result.code === 0) {
        current.status = "succeeded";
        current.error = null;
      } else {
        current.status = "failed";
        current.error = truncateOutput(result.stderr.trim() || result.stdout.trim() || `Worker exited with code ${result.code}`);
      }
      this.repository.save(current);
      this.emit(current);
    } catch (error) {
      const current = this.repository.require(id);
      if (current.status === "cancelled") return;
      current.status = "failed";
      current.error = truncateOutput(errorMessage(error));
      current.finishedAt = this.now().toISOString();
      current.updatedAt = current.finishedAt;
      this.repository.save(current);
      this.emit(current);
    }
  }

  private emit(task: Task): void {
    const event: TaskEvent = { type: "task", task: toTaskSummary(task) };
    for (const listener of this.#listeners) listener(event);
  }
}
