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
const PUBLISH_CLAIM_TTL_MS = 3 * 60_000;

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
    private readonly restoreWorktree?: (cwd: string, baseBranch: string, branch: string) => Promise<void>,
  ) {}

  public async recoverInterrupted(): Promise<number> {
    let recovered = 0;
    for (const task of this.repository.listRunning()) {
      let detail = "Interrupted by engine restart";
      if (task.kind === "repo_change") {
        if (task.baseBranch !== null && task.branch !== null) {
          if (this.restoreWorktree === undefined) {
            detail += `; manual recovery required for ${task.cwd}: worktree restoration is unavailable`;
          } else {
            try {
              await this.restoreWorktree(task.cwd, task.baseBranch, task.branch);
              detail += `; restored ${task.branch} to ${task.baseBranch} (${task.cwd})`;
            } catch (error) {
              detail += `; manual recovery required for ${task.cwd}: ${errorMessage(error)}`;
            }
          }
        } else {
          detail += `; manual recovery required for ${task.cwd}: no recorded base branch or task branch`;
        }
      }
      const updated = this.repository.transaction(() => {
        const current = this.repository.find(task.id);
        if (current === null || current.status !== "running") return null;
        const finishedAt = this.now().toISOString();
        current.status = "failed";
        current.error = truncateOutput(detail);
        current.finishedAt = finishedAt;
        current.updatedAt = finishedAt;
        this.repository.save(current);
        return current;
      });
      if (updated !== null) {
        recovered += 1;
        this.emit(updated);
      }
    }
    const queued = this.repository.transaction(() => {
      return this.repository.failQueued(this.now().toISOString(), "Interrupted by engine restart while queued");
    });
    return recovered + queued;
  }

  public createTask(input: NewTaskInput): Task {
    const task = this.#createTaskRecord(input, this.now().toISOString());
    this.emit(task);
    return task;
  }

  #createTaskRecord(input: NewTaskInput, timestamp: string): Task {
    const title = validateTitle(input.title);
    const brief = validateBrief(input.brief);
    const project = this.#resolveProject(input.project);
    const kind = input.kind ?? (project.repository === null ? "local" : "repo_change");
    if (!TASK_KINDS.includes(kind)) {
      throw new AppError("invalid_task_kind", `Task kind must be one of: ${TASK_KINDS.join(", ")}`, 400);
    }
    if (kind === "repo_change" && project.repository === null) {
      throw new AppError("invalid_task_kind", "repo_change tasks require a project with a repository", 400);
    }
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
    return task;
  }

  public updateTask(id: string, input: UpdateTaskInput): Task {
    const timestamp = this.now().toISOString();
    const task = this.repository.transaction(() => {
      const current = this.repository.require(id);
      if (current.status !== "awaiting_approval") {
        throw new AppError("invalid_task_state", `Task is ${current.status} and cannot be edited`, 409);
      }
      this.#assertNoPublishClaim(id, timestamp);
      if (input.title !== undefined) current.title = validateTitle(input.title);
      if (input.brief !== undefined) current.brief = validateBrief(input.brief);
      if (input.project !== undefined) {
        const project = this.#resolveProject(input.project);
        if (current.kind === "repo_change" && project.repository === null) {
          throw new AppError("invalid_task_kind", "repo_change tasks require a project with a repository", 400);
        }
        current.project = project.id;
        current.cwd = project.path;
        current.repository = project.repository;
        current.requiresPublish = current.kind === "repo_change" && project.repository !== null;
      }
      current.updatedAt = timestamp;
      this.repository.save(current);
      return current;
    });
    this.emit(task);
    return task;
  }

  public splitTask(id: string, children: { title: string; brief: string }[]): { parent: Task; children: Task[] } {
    if (children.length === 0 || children.length > MAX_SPLIT_CHILDREN) {
      throw new AppError("invalid_task_split", `Split requires between 1 and ${MAX_SPLIT_CHILDREN} child tasks`, 400);
    }
    const prepared = children.map((child) => ({ title: validateTitle(child.title), brief: validateBrief(child.brief) }));
    const timestamp = this.now().toISOString();
    const result = this.repository.transaction(() => {
      const parent = this.repository.require(id);
      if (parent.status !== "awaiting_approval") {
        throw new AppError("invalid_task_state", `Task is ${parent.status} and cannot be split`, 409);
      }
      this.#assertNoPublishClaim(id, timestamp);
      const created = prepared.map((child) => this.#createTaskRecord({
        title: child.title,
        brief: child.brief,
        project: parent.project,
        kind: parent.kind,
        parentTaskId: parent.id,
      }, timestamp));
      parent.status = "superseded";
      parent.updatedAt = timestamp;
      this.repository.save(parent);
      return { parent, children: created };
    });
    for (const child of result.children) this.emit(child);
    this.emit(result.parent);
    return result;
  }

  public async publishIssue(id: string): Promise<Task> {
    const claim = randomUUID();
    const timestamp = this.now().toISOString();
    const claimed = this.repository.transaction(() => {
      const current = this.repository.require(id);
      if (current.status !== "awaiting_approval") {
        throw new AppError("invalid_task_state", `Task is ${current.status} and cannot be published`, 409);
      }
      if (!current.requiresPublish || current.repository === null) {
        throw new AppError("publish_not_supported", "Only repo_change tasks on projects with a repository can publish issues", 400);
      }
      if (!this.repository.claimPublish(id, claim, timestamp, this.#publishClaimCutoff(timestamp))) {
        throw new AppError("publish_in_progress", "Task publication is already in progress", 409);
      }
      return { task: current, repository: current.repository };
    });
    const briefSha256 = createHash("sha256").update(claimed.task.brief).digest("hex");
    let issue;
    try {
      issue = await this.publisher.createIssue({
        repository: claimed.repository,
        title: claimed.task.title,
        body: claimed.task.brief,
      });
    } catch (error) {
      this.repository.transaction(() => this.repository.releasePublishClaim(id, claim));
      throw error;
    }
    const publishedAt = this.now().toISOString();
    const outcome = this.repository.transaction(() => {
      const current = this.repository.require(id);
      if (current.status !== "awaiting_approval") {
        this.repository.releasePublishClaim(id, claim);
        return { task: null, status: current.status };
      }
      current.source = "github";
      current.issueNumber = issue.number;
      current.issueUrl = issue.url;
      current.publishedAt = publishedAt;
      current.briefSha256 = briefSha256;
      current.status = "ready";
      current.updatedAt = publishedAt;
      this.repository.save(current);
      this.repository.releasePublishClaim(id, claim);
      return { task: current, status: current.status };
    });
    if (outcome.task === null) {
      throw new AppError(
        "invalid_task_state",
        `Task is ${outcome.status} and cannot be published; issue ${issue.url} was created but not attached`,
        409,
      );
    }
    this.emit(outcome.task);
    return outcome.task;
  }

  public listTasks(): TaskSummary[] {
    return this.repository.list();
  }

  public getTask(id: string): Task {
    return this.repository.require(id);
  }

  public approve(id: string): Task {
    const timestamp = this.now().toISOString();
    const task = this.repository.transaction(() => {
      const current = this.repository.require(id);
      if (current.status === "awaiting_approval" && current.requiresPublish) {
        throw new AppError("issue_required", "Publish the GitHub issue before approving this task", 409);
      }
      if (current.status !== "ready" && current.status !== "awaiting_approval") {
        throw new AppError("invalid_task_state", `Task is ${current.status} and cannot be approved`, 409);
      }
      if (this.repository.listActiveByCwd(current.cwd).length > 0) {
        throw new AppError("project_busy", "Another task is queued or running for this project", 409);
      }
      current.status = "queued";
      current.updatedAt = timestamp;
      this.repository.save(current);
      return current;
    });
    this.emit(task);
    const run = this.#execute(task.id).finally(() => { this.#runs.delete(task.id); });
    this.#runs.set(task.id, run);
    return task;
  }

  public cancel(id: string): Task {
    const outcome = this.repository.transaction(() => {
      const current = this.repository.require(id);
      const cancellable = ["awaiting_approval", "ready", "queued", "running"];
      if (!cancellable.includes(current.status)) {
        throw new AppError("invalid_task_state", `Task is ${current.status} and cannot be cancelled`, 409);
      }
      const wasRunning = current.status === "running";
      const timestamp = this.now().toISOString();
      current.status = "cancelled";
      current.finishedAt = timestamp;
      current.updatedAt = timestamp;
      this.repository.save(current);
      return { task: current, wasRunning };
    });
    if (outcome.wasRunning) {
      // The cancelled status is committed before these synchronous cancel calls, so the
      // awaiting pipeline cannot overwrite a newer state when it resumes.
      this.runner.cancel(outcome.task.id);
      this.pipeline?.cancel(outcome.task.id);
    }
    this.emit(outcome.task);
    return outcome.task;
  }

  public subscribe(listener: (event: TaskEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  public async waitForIdle(): Promise<void> {
    await Promise.all([...this.#runs.values()]);
  }

  public async dispose(): Promise<void> {
    const activeRuns = [...this.#runs.entries()];
    if (activeRuns.length > 0) {
      this.repository.transaction(() => {
        const timestamp = this.now().toISOString();
        for (const [id] of activeRuns) {
          const current = this.repository.find(id);
          if (current === null || current.status !== "running") continue;
          current.status = "failed";
          current.error = "Interrupted by engine shutdown";
          current.finishedAt = timestamp;
          current.updatedAt = timestamp;
          this.repository.save(current);
        }
      });
    }
    await Promise.allSettled([
      this.runner.dispose(),
      this.pipeline?.dispose?.(),
    ]);
    if (activeRuns.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(activeRuns.map(([, run]) => run)),
        new Promise<void>((resolvePromise) => { timer = setTimeout(resolvePromise, 5_000); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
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

  #assertNoPublishClaim(id: string, timestamp: string): void {
    if (this.repository.hasActivePublishClaim(id, this.#publishClaimCutoff(timestamp))) {
      throw new AppError("publish_in_progress", "Task publication is in progress and the draft cannot change", 409);
    }
  }

  #publishClaimCutoff(timestamp: string): string {
    return new Date(Date.parse(timestamp) - PUBLISH_CLAIM_TTL_MS).toISOString();
  }

  async #execute(id: string): Promise<void> {
    const startedAt = this.now().toISOString();
    const task = this.repository.transaction(() => {
      const current = this.repository.require(id);
      if (current.status !== "queued") return null;
      current.status = "running";
      current.startedAt = startedAt;
      current.updatedAt = startedAt;
      this.repository.save(current);
      return current;
    });
    if (task === null) return;
    this.emit(task);
    try {
      if (task.kind === "repo_change") {
        if (this.pipeline === null) {
          throw new AppError("pipeline_not_configured", "Phase pipeline is not configured", 500);
        }
        const pipelineResult = await this.pipeline.run(
          task,
          (patch) => {
            const updated = this.repository.transaction(() => {
              const current = this.repository.require(id);
              if (current.status !== "running") return null;
              Object.assign(current, patch);
              current.updatedAt = this.now().toISOString();
              this.repository.save(current);
              return current;
            });
            if (updated !== null) this.emit(updated);
          },
          () => this.repository.find(id)?.status === "cancelled",
        );
        const finished = this.repository.transaction(() => {
          const current = this.repository.require(id);
          if (current.status !== "running") return null;
          current.output = truncateOutput(pipelineResult.output);
          current.status = "succeeded";
          current.error = null;
          current.finishedAt = this.now().toISOString();
          current.updatedAt = current.finishedAt;
          this.repository.save(current);
          return current;
        });
        if (finished !== null) this.emit(finished);
        return;
      }
      const result = await this.runner.run(
        task,
        () => this.repository.find(id)?.status === "cancelled",
      );
      const finished = this.repository.transaction(() => {
        const current = this.repository.require(id);
        if (current.status !== "running") return null;
        if (result.cancelled) {
          current.status = "cancelled";
          current.finishedAt = this.now().toISOString();
          current.updatedAt = current.finishedAt;
          this.repository.save(current);
          return current;
        }
        const output = truncateOutput(result.stdout);
        current.output = output;
        current.finishedAt = this.now().toISOString();
        current.updatedAt = current.finishedAt;
        if (result.code === 0) {
          current.status = "succeeded";
          current.error = null;
          this.#saveOutputArtifact(id, output);
        } else {
          current.status = "failed";
          current.error = truncateOutput(result.stderr.trim() || result.stdout.trim() || `Worker exited with code ${result.code}`);
        }
        this.repository.save(current);
        return current;
      });
      if (finished !== null) this.emit(finished);
    } catch (error) {
      const failed = this.repository.transaction(() => {
        const current = this.repository.require(id);
        if (current.status !== "running") return null;
        current.status = "failed";
        current.error = truncateOutput(errorMessage(error));
        current.finishedAt = this.now().toISOString();
        current.updatedAt = current.finishedAt;
        this.repository.save(current);
        return current;
      });
      if (failed !== null) this.emit(failed);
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
