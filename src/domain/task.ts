export type TaskStatus =
  | "awaiting_approval"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface Task {
  id: string;
  title: string;
  brief: string;
  project: string;
  cwd: string;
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
  createdByChatId?: string;
}

export function toTaskSummary(task: Task): TaskSummary {
  return {
    id: task.id,
    title: task.title,
    project: task.project,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    error: task.error,
  };
}
