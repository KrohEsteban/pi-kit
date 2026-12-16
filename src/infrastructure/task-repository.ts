import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "../domain/errors.js";
import type { Task, TaskKind, TaskPhase, TaskSource, TaskStatus, TaskSummary } from "../domain/task.js";

interface TaskRow {
  id: string;
  title: string;
  brief: string;
  project: string;
  cwd: string;
  repository: string | null;
  kind: TaskKind;
  source: TaskSource;
  requires_publish: number;
  issue_number: number | null;
  issue_url: string | null;
  published_at: string | null;
  brief_sha256: string | null;
  parent_task_id: string | null;
  phase: TaskPhase | null;
  branch: string | null;
  base_branch: string | null;
  base_sha: string | null;
  pr_number: number | null;
  pr_url: string | null;
  status: TaskStatus;
  created_by_chat_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  output: string;
  error: string | null;
}

const SELECT_COLUMNS = `
  id, title, brief, project, cwd, repository, kind, source, requires_publish,
  issue_number, issue_url, published_at, brief_sha256, parent_task_id, phase, branch,
  base_branch, base_sha, pr_number, pr_url, status, created_by_chat_id, created_at,
  updated_at, started_at, finished_at, output, error
`;

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    brief: row.brief,
    project: row.project,
    cwd: row.cwd,
    repository: row.repository,
    kind: row.kind,
    source: row.source,
    requiresPublish: row.requires_publish === 1,
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    publishedAt: row.published_at,
    briefSha256: row.brief_sha256,
    parentTaskId: row.parent_task_id,
    phase: row.phase,
    branch: row.branch,
    baseBranch: row.base_branch,
    baseSha: row.base_sha,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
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
    kind: row.kind,
    source: row.source,
    requiresPublish: row.requires_publish === 1,
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    parentTaskId: row.parent_task_id,
    phase: row.phase,
    branch: row.branch,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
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
  #inTransaction = false;

  public constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(path);
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        project TEXT NOT NULL,
        cwd TEXT NOT NULL,
        repository TEXT,
        kind TEXT NOT NULL DEFAULT 'local',
        source TEXT NOT NULL DEFAULT 'local',
        requires_publish INTEGER NOT NULL DEFAULT 0,
        issue_number INTEGER,
        issue_url TEXT,
        published_at TEXT,
        brief_sha256 TEXT,
        parent_task_id TEXT,
        phase TEXT,
        branch TEXT,
        base_branch TEXT,
        base_sha TEXT,
        pr_number INTEGER,
        pr_url TEXT,
        status TEXT NOT NULL,
        created_by_chat_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        output TEXT NOT NULL DEFAULT '',
        error TEXT,
        publish_claimed_at TEXT,
        publish_claim_token TEXT
      )
    `);
    this.#migrate();
  }

  #migrate(): void {
    const existing = new Set(
      (this.#database.prepare("PRAGMA table_info(tasks)").all() as unknown as { name: string }[]).map((column) => column.name),
    );
    const columns: [string, string][] = [
      ["repository", "TEXT"],
      ["kind", "TEXT NOT NULL DEFAULT 'local'"],
      ["source", "TEXT NOT NULL DEFAULT 'local'"],
      ["requires_publish", "INTEGER NOT NULL DEFAULT 0"],
      ["issue_number", "INTEGER"],
      ["issue_url", "TEXT"],
      ["published_at", "TEXT"],
      ["brief_sha256", "TEXT"],
      ["parent_task_id", "TEXT"],
      ["phase", "TEXT"],
      ["branch", "TEXT"],
      ["base_branch", "TEXT"],
      ["base_sha", "TEXT"],
      ["pr_number", "INTEGER"],
      ["pr_url", "TEXT"],
      ["publish_claimed_at", "TEXT"],
      ["publish_claim_token", "TEXT"],
    ];
    for (const [name, definition] of columns) {
      if (!existing.has(name)) this.#database.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
    }
    this.#database.exec(
      "UPDATE tasks SET kind = 'local', requires_publish = 0 WHERE kind IN ('personal', 'prototype', 'research')",
    );
  }

  public transaction<T>(callback: () => T): T {
    if (this.#inTransaction) throw new Error("Nested task transactions are not supported");
    this.#database.exec("BEGIN IMMEDIATE");
    this.#inTransaction = true;
    try {
      const result = callback();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    } finally {
      this.#inTransaction = false;
    }
  }

  public create(task: Task): void {
    this.#database.prepare(`
      INSERT INTO tasks (
        id, title, brief, project, cwd, repository, kind, source, requires_publish,
        issue_number, issue_url, published_at, brief_sha256, parent_task_id, phase, branch,
        base_branch, base_sha, pr_number, pr_url, status, created_by_chat_id, created_at,
        updated_at, started_at, finished_at, output, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.title,
      task.brief,
      task.project,
      task.cwd,
      task.repository,
      task.kind,
      task.source,
      task.requiresPublish ? 1 : 0,
      task.issueNumber,
      task.issueUrl,
      task.publishedAt,
      task.briefSha256,
      task.parentTaskId,
      task.phase,
      task.branch,
      task.baseBranch,
      task.baseSha,
      task.prNumber,
      task.prUrl,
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
        title = ?, brief = ?, project = ?, cwd = ?, repository = ?, kind = ?, source = ?,
        requires_publish = ?, issue_number = ?, issue_url = ?, published_at = ?, brief_sha256 = ?,
        parent_task_id = ?, phase = ?, branch = ?, base_branch = ?, base_sha = ?, pr_number = ?,
        pr_url = ?, status = ?, created_by_chat_id = ?, created_at = ?, updated_at = ?,
        started_at = ?, finished_at = ?, output = ?, error = ?
      WHERE id = ?
    `).run(
      task.title,
      task.brief,
      task.project,
      task.cwd,
      task.repository,
      task.kind,
      task.source,
      task.requiresPublish ? 1 : 0,
      task.issueNumber,
      task.issueUrl,
      task.publishedAt,
      task.briefSha256,
      task.parentTaskId,
      task.phase,
      task.branch,
      task.baseBranch,
      task.baseSha,
      task.prNumber,
      task.prUrl,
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
    const row = this.#database.prepare(`SELECT ${SELECT_COLUMNS} FROM tasks WHERE id = ?`).get(id) as unknown as TaskRow | undefined;
    return row === undefined ? null : mapTask(row);
  }

  public require(id: string): Task {
    const task = this.find(id);
    if (task === null) throw new AppError("task_not_found", "Task not found", 404);
    return task;
  }

  public list(): TaskSummary[] {
    const rows = this.#database.prepare(`
      SELECT ${SELECT_COLUMNS} FROM tasks ORDER BY updated_at DESC LIMIT 200
    `).all() as unknown as TaskRow[];
    return rows.map(mapSummary);
  }

  public listActiveByCwd(cwd: string): Task[] {
    const rows = this.#database.prepare(`
      SELECT ${SELECT_COLUMNS} FROM tasks WHERE cwd = ? AND status IN ('queued', 'running')
    `).all(cwd) as unknown as TaskRow[];
    return rows.map(mapTask);
  }

  public listRunning(): Task[] {
    const rows = this.#database.prepare(`
      SELECT ${SELECT_COLUMNS} FROM tasks WHERE status = 'running' ORDER BY created_at ASC, id ASC
    `).all() as unknown as TaskRow[];
    return rows.map(mapTask);
  }

  public failQueued(timestamp: string, message: string): number {
    const result = this.#database.prepare(`
      UPDATE tasks
      SET status = 'failed', error = ?,
          finished_at = ?, updated_at = ?
      WHERE status = 'queued'
    `).run(message, timestamp, timestamp);
    return Number(result.changes);
  }

  public claimPublish(id: string, token: string, timestamp: string, staleBefore: string): boolean {
    const result = this.#database.prepare(`
      UPDATE tasks
      SET publish_claimed_at = ?, publish_claim_token = ?
      WHERE id = ? AND status = 'awaiting_approval'
        AND (publish_claimed_at IS NULL OR publish_claimed_at <= ?)
    `).run(timestamp, token, id, staleBefore);
    return Number(result.changes) > 0;
  }

  public releasePublishClaim(id: string, token: string): void {
    this.#database.prepare(`
      UPDATE tasks
      SET publish_claimed_at = NULL, publish_claim_token = NULL
      WHERE id = ? AND publish_claim_token = ?
    `).run(id, token);
  }

  public hasActivePublishClaim(id: string, staleBefore: string): boolean {
    const row = this.#database.prepare(`
      SELECT COUNT(*) AS count FROM tasks
      WHERE id = ? AND publish_claimed_at IS NOT NULL AND publish_claimed_at > ?
    `).get(id, staleBefore) as unknown as { count: number };
    return row.count > 0;
  }

  public close(): void {
    this.#database.close();
  }
}
