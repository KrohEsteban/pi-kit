export type TaskStatus =
  | "awaiting_approval"
  | "ready"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "superseded";

export type TaskKind = "repo_change" | "personal" | "prototype" | "research";
export type TaskSource = "local" | "github";
export type TaskPhase = "plan" | "plan-review" | "build" | "code-review";

export interface Task {
  id: string;
  title: string;
  brief: string;
  project: string;
  cwd: string;
  repository: string | null;
  kind: TaskKind;
  source: TaskSource;
  requiresPublish: boolean;
  issueNumber: number | null;
  issueUrl: string | null;
  publishedAt: string | null;
  briefSha256: string | null;
  parentTaskId: string | null;
  phase: TaskPhase | null;
  branch: string | null;
  baseBranch: string | null;
  baseSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  status: TaskStatus;
  createdByChatId: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  output: string;
  error: string | null;
}

export interface TaskSummary {
  id: string;
  title: string;
  project: string;
  kind: TaskKind;
  source: TaskSource;
  requiresPublish: boolean;
  issueNumber: number | null;
  issueUrl: string | null;
  parentTaskId: string | null;
  phase: TaskPhase | null;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface TaskEvent {
  type: "task";
  task: TaskSummary;
}

export interface NewTaskInput {
  title: string;
  brief: string;
  project: string;
  kind?: TaskKind;
  createdByChatId?: string;
  parentTaskId?: string;
}

export interface UpdateTaskInput {
  title?: string;
  brief?: string;
  project?: string;
}

export interface TaskProgressPatch {
  phase?: TaskPhase;
  branch?: string;
  baseBranch?: string;
  baseSha?: string;
  prNumber?: number;
  prUrl?: string;
}

export const TASK_KINDS: readonly TaskKind[] = ["repo_change", "personal", "prototype", "research"];

export function toTaskSummary(task: Task): TaskSummary {
  return {
    id: task.id,
    title: task.title,
    project: task.project,
    kind: task.kind,
    source: task.source,
    requiresPublish: task.requiresPublish,
    issueNumber: task.issueNumber,
    issueUrl: task.issueUrl,
    parentTaskId: task.parentTaskId,
    phase: task.phase,
    branch: task.branch,
    prNumber: task.prNumber,
    prUrl: task.prUrl,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    error: task.error,
  };
}
