import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import type { NewTaskInput, Task, TaskEvent, TaskKind, TaskSummary, UpdateTaskInput } from "../domain/task.js";
import { TASK_KINDS, toTaskSummary } from "../domain/task.js";
import { readProjects } from "../infrastructure/runtime-config.js";
import type { IssuePublisher, TaskPipeline, TaskRunner } from "./ports.js";
import type { TaskRepository } from "../infrastructure/task-repository.js";

const MAX_TITLE_CHARS = 200;
const MAX_BRIEF_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 200_000;
const MAX_SPLIT_CHILDREN = 20;

function truncateOutput(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated]` : text;
}

function validateTitle(raw: string): string {
  const title = raw.trim();
  if (title.length === 0 || title.length > MAX_TITLE_CHARS) {
    throw new AppError("invalid_task_title", `Task title must be between 1 and ${MAX_TITLE_CHARS} characters`, 400);
  }
  return title;
}

function validateBrief(raw: string): string {
  const brief = raw.trim();
  if (brief.length === 0 || brief.length > MAX_BRIEF_CHARS) {
    throw new AppError("invalid_task_brief", `Task brief must be between 1 and ${MAX_BRIEF_CHARS} characters`, 400);
  }
  return brief;
}

export class TaskService {
  readonly #listeners = new Set<(event: TaskEvent) => void>();
  readonly #runs = new Map<string, Promise<void>>();

  public constructor(
    private readonly repository: TaskRepository,
    private readonly paths: RuntimePaths,
    private readonly runner: TaskRunner,
    private readonly publisher: IssuePublisher,
    private readonly now: () => Date = () => new Date(),
    private readonly pipeline: TaskPipeline | null = null,
  ) {}

  public recoverInterrupted(): number {
    return this.repository.recoverInterrupted(this.now().toISOString());
  }

  public createTask(input: NewTaskInput): Task {
    const title = validateTitle(input.title);
    const brief = validateBrief(input.brief);
    const project = this.#resolveProject(input.project);
    const kind = input.kind ?? (project.repository === null ? "personal" : "repo_change");
    if (!TASK_KINDS.includes(kind)) {
      throw new AppError("invalid_task_kind", `Task kind must be one of: ${TASK_KINDS.join(", ")}`, 400);
    }
    if (kind === "repo_change" && project.repository === null) {
      throw new AppError("invalid_task_kind", "repo_change tasks require a project with a repository", 400);
    }
    const timestamp = this.now().toISOString();
    const task: Task = {
      id: randomUUID(),
      title,
      brief,
      project: project.id,
      cwd: project.path,
      repository: project.repository,
      kind,
      source: "local",
      requiresPublish: kind === "repo_change" && project.repository !== null,
      issueNumber: null,
      issueUrl: null,
      publishedAt: null,
      briefSha256: null,
      parentTaskId: input.parentTaskId ?? null,
      phase: null,
      branch: null,
      baseBranch: null,
      baseSha: null,
      prNumber: null,
      prUrl: null,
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

  public updateTask(id: string, input: UpdateTaskInput): Task {
    const task = this.repository.require(id);
    if (task.status !== "awaiting_approval") {
      throw new AppError("invalid_task_state", `Task is ${task.status} and cannot be edited`, 409);
    }
    if (input.title !== undefined) task.title = validateTitle(input.title);
    if (input.brief !== undefined) task.brief = validateBrief(input.brief);
    if (input.project !== undefined) {
      const project = this.#resolveProject(input.project);
      if (task.kind === "repo_change" && project.repository === null) {
        throw new AppError("invalid_task_kind", "repo_change tasks require a project with a repository", 400);
      }
      task.project = project.id;
      task.cwd = project.path;
      task.repository = project.repository;
      task.requiresPublish = task.kind === "repo_change" && project.repository !== null;
    }
    task.updatedAt = this.now().toISOString();
    this.repository.save(task);
    this.emit(task);
    return task;
  }

  public splitTask(id: string, children: { title: string; brief: string }[]): { parent: Task; children: Task[] } {
    const parent = this.repository.require(id);
    if (parent.status !== "awaiting_approval") {
      throw new AppError("invalid_task_state", `Task is ${parent.status} and cannot be split`, 409);
    }
    if (children.length === 0 || children.length > MAX_SPLIT_CHILDREN) {
      throw new AppError("invalid_task_split", `Split requires between 1 and ${MAX_SPLIT_CHILDREN} child tasks`, 400);
    }
    const prepared = children.map((child) => ({ title: validateTitle(child.title), brief: validateBrief(child.brief) }));
    const created = prepared.map((child) => this.createTask({
      title: child.title,
      brief: child.brief,
      project: parent.project,
      kind: parent.kind,
      parentTaskId: parent.id,
    }));
    parent.status = "superseded";
    parent.updatedAt = this.now().toISOString();
    this.repository.save(parent);
    this.emit(parent);
    return { parent, children: created };
  }

  public async publishIssue(id: string): Promise<Task> {
    const task = this.repository.require(id);
    if (task.status !== "awaiting_approval") {
      throw new AppError("invalid_task_state", `Task is ${task.status} and cannot be published`, 409);
    }
    if (!task.requiresPublish || task.repository === null) {
      throw new AppError("publish_not_supported", "Only repo_change tasks on projects with a repository can publish issues", 400);
    }
    const issue = await this.publisher.createIssue({
      repository: task.repository,
      title: task.title,
      body: task.brief,
    });
    const timestamp = this.now().toISOString();
    task.source = "github";
    task.issueNumber = issue.number;
    task.issueUrl = issue.url;
    task.publishedAt = timestamp;
    task.briefSha256 = createHash("sha256").update(task.brief).digest("hex");
    task.status = "ready";
    task.updatedAt = timestamp;
    this.repository.save(task);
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
    if (task.status === "awaiting_approval" && task.requiresPublish) {
      throw new AppError("issue_required", "Publish the GitHub issue before approving this task", 409);
    }
    if (task.status !== "ready" && task.status !== "awaiting_approval") {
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
    const cancellable = ["awaiting_approval", "ready", "queued", "running"];
    if (!cancellable.includes(task.status)) {
      throw new AppError("invalid_task_state", `Task is ${task.status} and cannot be cancelled`, 409);
    }
    if (task.status === "running") {
      this.runner.cancel(task.id);
      this.pipeline?.cancel(task.id);
    }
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

  #resolveProject(projectId: string) {
    const project = readProjects(this.paths).find((candidate) => candidate.id === projectId.trim());
    if (project === undefined) {
      throw new AppError("unknown_project", `Project "${projectId}" is not configured in projects.json`, 400);
    }
    if (!existsSync(project.path) || !statSync(project.path).isDirectory()) {
      throw new AppError("project_path_missing", `Project path does not exist or is not a directory: ${project.path}`, 400);
    }
    return project;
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
      if (task.kind === "repo_change") {
        if (this.pipeline === null) {
          throw new AppError("pipeline_not_configured", "Phase pipeline is not configured", 500);
        }
        const pipelineResult = await this.pipeline.run(task, (patch) => {
          const current = this.repository.require(id);
          if (current.status === "cancelled") return;
          Object.assign(current, patch);
          current.updatedAt = this.now().toISOString();
          this.repository.save(current);
          this.emit(current);
        });
        const current = this.repository.require(id);
        if (current.status === "cancelled") return;
        current.output = truncateOutput(pipelineResult.output);
        current.status = "succeeded";
        current.error = null;
        current.finishedAt = this.now().toISOString();
        current.updatedAt = current.finishedAt;
        this.repository.save(current);
        this.emit(current);
        return;
      }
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
        this.#saveOutputArtifact(id, current.output);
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

  #saveOutputArtifact(taskId: string, output: string): void {
    const directory = join(this.paths.tasksDirectory, taskId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const body = output.endsWith("\n") || output.length === 0 ? output : `${output}\n`;
    writeFileSync(join(directory, "output.md"), body, { encoding: "utf8", mode: 0o600 });
  }

  private emit(task: Task): void {
    const event: TaskEvent = { type: "task", task: toTaskSummary(task) };
    for (const listener of this.#listeners) listener(event);
  }
}
