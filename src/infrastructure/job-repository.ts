import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../domain/errors.js";
import {
  parseStoredJobSchedule,
  type JobKind,
  type JobRecord,
  type JobRunRecord,
  type JobRunStatus,
  type JobTrigger,
} from "../domain/job.js";
import { openSqliteDatabase } from "./sqlite-database.js";

interface JobRow {
  id: string;
  name: string;
  schedule_kind: JobKind;
  schedule_value: string;
  message: string;
  chat_id: string;
  enabled: number | bigint;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  next_run_at: string | null;
}

interface JobRunRow {
  id: string;
  job_id: string;
  trigger: JobTrigger;
  scheduled_for: string | null;
  started_at: string;
  finished_at: string | null;
  status: JobRunStatus;
  missed_count: number | bigint;
  summary: string;
  error: string | null;
}

interface InterruptedRow extends JobRunRow {
  job_name: string | null;
  chat_id: string | null;
}

const JOB_COLUMNS =
  "id, name, schedule_kind, schedule_value, message, chat_id, enabled, created_at, updated_at, last_run_at, next_run_at";
const RUN_COLUMNS =
  "id, job_id, trigger, scheduled_for, started_at, finished_at, status, missed_count, summary, error";

function mapJobRow(row: JobRow): JobRecord {
  return {
    id: row.id,
    name: row.name,
    scheduleKind: row.schedule_kind,
    scheduleValue: row.schedule_value,
    schedule: parseStoredJobSchedule(row.schedule_kind, row.schedule_value),
    message: row.message,
    chatId: row.chat_id,
    enabled: Number(row.enabled) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
  };
}

function mapRunRow(row: JobRunRow): JobRunRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger,
    scheduledFor: row.scheduled_for,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    missedCount: Number(row.missed_count),
    summary: row.summary,
    error: row.error,
  };
}

export interface ClaimDueJobInput {
  jobId: string;
  runId: string;
  nowIso: string;
  trigger: JobTrigger;
  scheduledFor: string;
  missedCount: number;
  nextRunAt: string | null;
  disable: boolean;
  summary: string;
  pruneLimit: number;
}

export interface ClaimedJob {
  job: JobRecord;
  runId: string;
  trigger: JobTrigger;
  scheduledFor: string;
  startedAt: string;
  missedCount: number;
}

export interface FinishRunInput {
  status: "succeeded" | "failed";
  finishedAt: string;
  summary: string;
  error: string | null;
}

export interface RecordOverlapSkipInput {
  jobId: string;
  expectedNextRunAt: string;
  runId: string;
  nowIso: string;
  nextRunAt: string;
  missedCount: number;
  summary: string;
  pruneLimit: number;
}

export interface InterruptedJobRun {
  run: JobRunRecord;
  jobName: string;
  chatId: string;
}

export interface JobStateUpdate {
  enabled: boolean;
  nextRunAt: string | null;
  updatedAt: string;
}

export class JobRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    this.#database = openSqliteDatabase(path);
  }

  public listJobs(): JobRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${JOB_COLUMNS} FROM jobs ORDER BY created_at ASC, id ASC`,
    ).all() as unknown as JobRow[];
    return rows.map(mapJobRow);
  }

  public findJob(id: string): JobRecord | null {
    const row = this.#database.prepare(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`,
    ).get(id) as unknown as JobRow | undefined;
    return row === undefined ? null : mapJobRow(row);
  }

  public countJobs(): number {
    const row = this.#database.prepare("SELECT COUNT(*) AS count FROM jobs").get() as
      | { count?: number | bigint }
      | undefined;
    return Number(row?.count ?? 0);
  }

  public insertJob(record: JobRecord): void {
    this.#database.prepare(
      `INSERT INTO jobs (${JOB_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.name,
      record.scheduleKind,
      record.scheduleValue,
      record.message,
      record.chatId,
      record.enabled ? 1 : 0,
      record.createdAt,
      record.updatedAt,
      record.lastRunAt,
      record.nextRunAt,
    );
  }

  public updateJobState(id: string, update: JobStateUpdate): JobRecord | null {
    const result = this.#database.prepare(
      "UPDATE jobs SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
    ).run(update.enabled ? 1 : 0, update.nextRunAt, update.updatedAt, id);
    if (Number(result.changes) === 0) return null;
    return this.findJob(id);
  }

  public hasRunningRun(jobId: string): boolean {
    const row = this.#database.prepare(
      "SELECT 1 AS present FROM job_runs WHERE job_id = ? AND status = 'running' LIMIT 1",
    ).get(jobId) as { present?: number | bigint } | undefined;
    return row !== undefined;
  }

  public removeJob(id: string): boolean {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.#database.prepare("SELECT id FROM jobs WHERE id = ?").get(id) as
        | { id: string }
        | undefined;
      if (existing === undefined) {
        this.#database.exec("COMMIT");
        return false;
      }
      if (this.hasRunningRun(id)) {
        throw new AppError("job_running", "Job has an active run and cannot be removed", 409);
      }
      this.#database.prepare("DELETE FROM job_runs WHERE job_id = ?").run(id);
      this.#database.prepare("DELETE FROM jobs WHERE id = ?").run(id);
      this.#database.exec("COMMIT");
      return true;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public listRuns(jobId: string, limit: number): JobRunRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${RUN_COLUMNS} FROM job_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(jobId, limit) as unknown as JobRunRow[];
    return rows.map(mapRunRow);
  }

  public listDueJobs(nowIso: string): JobRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${JOB_COLUMNS} FROM jobs
       WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC, id ASC`,
    ).all(nowIso) as unknown as JobRow[];
    return rows.map(mapJobRow);
  }

  public claimDueJob(input: ClaimDueJobInput): ClaimedJob | null {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(
        `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`,
      ).get(input.jobId) as unknown as JobRow | undefined;
      if (
        row === undefined
        || Number(row.enabled) !== 1
        || row.next_run_at === null
        || row.next_run_at !== input.scheduledFor
        || row.next_run_at > input.nowIso
      ) {
        this.#database.exec("COMMIT");
        return null;
      }
      if (this.hasRunningRun(input.jobId)) {
        this.#database.exec("COMMIT");
        return null;
      }
      const nextRunAt = input.disable ? null : input.nextRunAt;
      this.#database.prepare(
        "UPDATE jobs SET enabled = ?, next_run_at = ?, last_run_at = ? WHERE id = ?",
      ).run(input.disable ? 0 : 1, nextRunAt, input.nowIso, input.jobId);
      this.#database.prepare(
        `INSERT INTO job_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, NULL, 'running', ?, ?, NULL)`,
      ).run(
        input.runId,
        input.jobId,
        input.trigger,
        input.scheduledFor,
        input.nowIso,
        input.missedCount,
        input.summary,
      );
      this.#pruneRuns(input.jobId, input.pruneLimit);
      const updatedRow = this.#database.prepare(
        `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`,
      ).get(input.jobId) as unknown as JobRow;
      this.#database.exec("COMMIT");
      return {
        job: mapJobRow(updatedRow),
        runId: input.runId,
        trigger: input.trigger,
        scheduledFor: input.scheduledFor,
        startedAt: input.nowIso,
        missedCount: input.missedCount,
      };
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public finishRun(runId: string, input: FinishRunInput): boolean {
    const result = this.#database.prepare(
      `UPDATE job_runs
       SET status = ?, finished_at = ?, summary = ?, error = ?
       WHERE id = ? AND status = 'running'`,
    ).run(input.status, input.finishedAt, input.summary, input.error, runId);
    return Number(result.changes) > 0;
  }

  public recordOverlapSkip(input: RecordOverlapSkipInput): boolean {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(
        "SELECT enabled, next_run_at FROM jobs WHERE id = ?",
      ).get(input.jobId) as { enabled?: number | bigint; next_run_at?: string | null } | undefined;
      if (
        row === undefined
        || Number(row.enabled) !== 1
        || row.next_run_at === null
        || row.next_run_at === undefined
        || row.next_run_at !== input.expectedNextRunAt
        || this.hasRunningRun(input.jobId)
      ) {
        this.#database.exec("COMMIT");
        return false;
      }
      this.#database.prepare(
        "UPDATE jobs SET next_run_at = ? WHERE id = ?",
      ).run(input.nextRunAt, input.jobId);
      this.#database.prepare(
        `INSERT INTO job_runs (${RUN_COLUMNS})
         VALUES (?, ?, 'scheduled', ?, ?, ?, 'skipped', ?, ?, NULL)`,
      ).run(
        input.runId,
        input.jobId,
        input.expectedNextRunAt,
        input.nowIso,
        input.nowIso,
        input.missedCount,
        input.summary,
      );
      this.#pruneRuns(input.jobId, input.pruneLimit);
      this.#database.exec("COMMIT");
      return true;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public recoverInterrupted(nowIso: string, error: string): InterruptedJobRun[] {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.#database.prepare(
        `SELECT r.id, r.job_id, r.trigger, r.scheduled_for, r.started_at, r.finished_at, r.status,
                r.missed_count, r.summary, r.error, j.name AS job_name, j.chat_id AS chat_id
         FROM job_runs r LEFT JOIN jobs j ON j.id = r.job_id
         WHERE r.status = 'running'
         ORDER BY r.started_at ASC, r.rowid ASC`,
      ).all() as unknown as InterruptedRow[];
      if (rows.length === 0) {
        this.#database.exec("COMMIT");
        return [];
      }
      const update = this.#database.prepare(
        "UPDATE job_runs SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status = 'running'",
      );
      const recovered: InterruptedJobRun[] = [];
      for (const row of rows) {
        update.run(nowIso, error, row.id);
        recovered.push({
          run: mapRunRow({
            ...row,
            status: "failed",
            finished_at: nowIso,
            error,
          }),
          jobName: row.job_name ?? "Unknown job",
          chatId: row.chat_id ?? "",
        });
      }
      this.#database.exec("COMMIT");
      return recovered;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public close(): void {
    this.#database.close();
  }

  #pruneRuns(jobId: string, limit: number): void {
    this.#database.prepare(
      `DELETE FROM job_runs
       WHERE job_id = ?
         AND id NOT IN (
           SELECT id FROM job_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?
         )`,
    ).run(jobId, jobId, limit);
  }
}
