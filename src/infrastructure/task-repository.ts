import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "../domain/errors.js";
import type { Task, TaskStatus, TaskSummary } from "../domain/task.js";

interface TaskRow {
  id: string;
  title: string;
  brief: string;
  project: string;
  cwd: string;
  status: TaskStatus;
  created_by_chat_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  output: string;
  error: string | null;
}

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    brief: row.brief,
    project: row.project,
    cwd: row.cwd,
    status: row.status,
    createdByChatId: row.created_by_chat_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    output: row.output,
    error: row.error,
  };
}

function mapSummary(row: TaskRow): TaskSummary {
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
  };
}

export class TaskRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(path);
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        project TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        created_by_chat_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        output TEXT NOT NULL DEFAULT '',
        error TEXT
      )
    `);
  }

  public create(task: Task): void {
    this.#database.prepare(`
      INSERT INTO tasks (
        id, title, brief, project, cwd, status, created_by_chat_id,
        created_at, updated_at, started_at, finished_at, output, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.title,
      task.brief,
      task.project,
      task.cwd,
      task.status,
      task.createdByChatId,
      task.createdAt,
      task.updatedAt,
      task.startedAt,
      task.finishedAt,
      task.output,
      task.error,
    );
  }

  public save(task: Task): void {
    this.#database.prepare(`
      UPDATE tasks SET
        title = ?, brief = ?, project = ?, cwd = ?, status = ?,
        created_by_chat_id = ?, created_at = ?, updated_at = ?,
        started_at = ?, finished_at = ?, output = ?, error = ?
      WHERE id = ?
    `).run(
      task.title,
      task.brief,
      task.project,
      task.cwd,
      task.status,
      task.createdByChatId,
      task.createdAt,
      task.updatedAt,
      task.startedAt,
      task.finishedAt,
      task.output,
      task.error,
      task.id,
    );
  }

  public find(id: string): Task | null {
    const row = this.#database.prepare(`
      SELECT id, title, brief, project, cwd, status, created_by_chat_id,
             created_at, updated_at, started_at, finished_at, output, error
      FROM tasks WHERE id = ?
    `).get(id) as unknown as TaskRow | undefined;
    return row === undefined ? null : mapTask(row);
  }

  public require(id: string): Task {
    const task = this.find(id);
    if (task === null) throw new AppError("task_not_found", "Task not found", 404);
    return task;
  }

  public list(): TaskSummary[] {
    const rows = this.#database.prepare(`
      SELECT id, title, brief, project, cwd, status, created_by_chat_id,
             created_at, updated_at, started_at, finished_at, output, error
      FROM tasks ORDER BY updated_at DESC LIMIT 200
    `).all() as unknown as TaskRow[];
    return rows.map(mapSummary);
  }

  public listActiveByCwd(cwd: string): Task[] {
    const rows = this.#database.prepare(`
      SELECT id, title, brief, project, cwd, status, created_by_chat_id,
             created_at, updated_at, started_at, finished_at, output, error
      FROM tasks WHERE cwd = ? AND status IN ('queued', 'running')
    `).all(cwd) as unknown as TaskRow[];
    return rows.map(mapTask);
  }

  public recoverInterrupted(timestamp: string): number {
    const result = this.#database.prepare(`
      UPDATE tasks
      SET status = 'failed', error = 'Interrupted by engine restart',
          finished_at = ?, updated_at = ?
      WHERE status = 'running'
    `).run(timestamp, timestamp);
    return Number(result.changes);
  }

  public close(): void {
    this.#database.close();
  }
}
