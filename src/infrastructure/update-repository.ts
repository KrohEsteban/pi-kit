import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../domain/errors.js";
import {
  UPDATE_ACTIVE_KEY,
  stepsForKind,
  type UpdateNoticeDelivery,
  type UpdateOperationKind,
  type UpdateOperationRecord,
  type UpdateOperationSnapshot,
  type UpdateOperationStatus,
  type UpdateRunnerIdentity,
  type UpdateStepName,
  type UpdateStepRecord,
  type UpdateStepStatus,
} from "../domain/update.js";
import { openSqliteDatabase } from "./sqlite-database.js";

interface OperationRow {
  id: string;
  kind: UpdateOperationKind | string | null;
  status: UpdateOperationStatus;
  tunnel: number | bigint;
  previous_revision: string | null;
  current_revision: string | null;
  package_root: string;
  chat_id: string | null;
  session_id: string | null;
  current_step: string | null;
  runner_pid: number | bigint | null;
  runner_starttime: string | null;
  runner_boot_id: string | null;
  error_code: string | null;
  error_message: string | null;
  notice_delivery: UpdateNoticeDelivery | null;
  active_key: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface StepRow {
  operation_id: string;
  name: string;
  position: number | bigint;
  status: UpdateStepStatus;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | bigint | null;
  summary: string;
}

const OPERATION_COLUMNS =
  "id, kind, status, tunnel, package_root, chat_id, session_id, current_step, runner_pid, runner_starttime, runner_boot_id, error_code, error_message, notice_delivery, active_key, created_at, started_at, finished_at, previous_revision, current_revision";
const STEP_COLUMNS =
  "operation_id, name, position, status, started_at, finished_at, exit_code, summary";

function mapOperationRow(row: OperationRow): UpdateOperationRecord {
  return {
    id: row.id,
    kind: row.kind === "update" ? "update" : "restart",
    status: row.status,
    tunnel: Number(row.tunnel) === 1,
    previousRevision: row.previous_revision,
    currentRevision: row.current_revision,
    packageRoot: row.package_root,
    chatId: row.chat_id,
    sessionId: row.session_id,
    currentStep: row.current_step,
    runnerPid: row.runner_pid === null ? null : Number(row.runner_pid),
    runnerStarttime: row.runner_starttime,
    runnerBootId: row.runner_boot_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    noticeDelivery: row.notice_delivery,
    activeKey: row.active_key,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapStepRow(row: StepRow): UpdateStepRecord {
  return {
    operationId: row.operation_id,
    name: row.name,
    position: Number(row.position),
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    summary: row.summary,
  };
}

export interface InsertScheduledUpdateInput {
  operationId: string;
  kind?: UpdateOperationKind;
  tunnel: boolean;
  packageRoot: string;
  chatId: string | null;
  sessionId: string | null;
  createdAt: string;
}

export interface FinishStepInput {
  status: UpdateStepStatus;
  finishedAt: string;
  exitCode: number | null;
  summary: string;
}

export interface FinishOperationInput {
  status: UpdateOperationStatus;
  errorCode: string | null;
  errorMessage: string | null;
  finishedAt: string;
}

export interface UpdateRepositoryOptions {
  maxSchemaVersion?: number;
}

export class UpdateRepository {
  readonly #database: DatabaseSync;

  public constructor(path: string, options: UpdateRepositoryOptions = {}) {
    this.#database = openSqliteDatabase(path,
      options.maxSchemaVersion === undefined
        ? {}
        : { maxSchemaVersion: options.maxSchemaVersion });
  }

  public findById(operationId: string): UpdateOperationRecord | null {
    const row = this.#database.prepare(
      `SELECT ${OPERATION_COLUMNS} FROM update_operations WHERE id = ?`,
    ).get(operationId) as unknown as OperationRow | undefined;
    return row === undefined ? null : mapOperationRow(row);
  }

  public latestOperation(): UpdateOperationSnapshot | null {
    const row = this.#database.prepare(
      `SELECT ${OPERATION_COLUMNS} FROM update_operations ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get() as unknown as OperationRow | undefined;
    if (row === undefined) return null;
    const operation = mapOperationRow(row);
    return { operation, steps: this.listSteps(operation.id) };
  }

  public listSteps(operationId: string): UpdateStepRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${STEP_COLUMNS} FROM update_steps WHERE operation_id = ? ORDER BY position ASC`,
    ).all(operationId) as unknown as StepRow[];
    return rows.map(mapStepRow);
  }

  public insertScheduled(input: InsertScheduledUpdateInput): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const active = this.#database.prepare(
        `SELECT ${OPERATION_COLUMNS} FROM update_operations WHERE active_key IS NOT NULL LIMIT 1`,
      ).get() as unknown as OperationRow | undefined;
      if (active !== undefined) {
        throw new AppError(
          "update_in_progress",
          `A host update is already running (operation ${active.id}, status ${active.status})`,
          409,
        );
      }
      const kind = input.kind ?? "restart";
      this.#database.prepare(
        "INSERT INTO update_operations (id, kind, status, tunnel, package_root, chat_id, session_id, current_step, runner_pid, runner_starttime, runner_boot_id, error_code, error_message, notice_delivery, active_key, created_at, started_at, finished_at, previous_revision, current_revision) VALUES (?, ?, 'scheduled', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL)",
      ).run(
        input.operationId,
        kind,
        input.tunnel ? 1 : 0,
        input.packageRoot,
        input.chatId,
        input.sessionId,
        UPDATE_ACTIVE_KEY,
        input.createdAt,
      );
      const insertStep = this.#database.prepare(
        "INSERT INTO update_steps (operation_id, name, position, status, started_at, finished_at, exit_code, summary) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, '')",
      );
      for (const [position, name] of stepsForKind(kind).entries()) {
        insertStep.run(input.operationId, name, position);
      }
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public markRunning(
    operationId: string,
    runner: UpdateRunnerIdentity,
    startedAt: string,
  ): boolean {
    const result = this.#database.prepare(
      "UPDATE update_operations SET status = 'running', started_at = ?, runner_pid = ?, runner_starttime = ?, runner_boot_id = ? WHERE id = ? AND status = 'scheduled'",
    ).run(startedAt, runner.pid, runner.starttime, runner.bootId, operationId);
    return Number(result.changes) > 0;
  }

  public setCurrentStep(operationId: string, step: UpdateStepName | null): void {
    this.#database.prepare(
      "UPDATE update_operations SET current_step = ? WHERE id = ?",
    ).run(step, operationId);
  }

  public setRevisions(
    operationId: string,
    input: { previousRevision: string | null; currentRevision: string | null },
  ): void {
    const result = this.#database.prepare(
      "UPDATE update_operations SET previous_revision = ?, current_revision = ? WHERE id = ?",
    ).run(input.previousRevision, input.currentRevision, operationId);
    if (Number(result.changes) === 0) {
      throw new AppError("update_operation_not_found", "Update operation not found", 404);
    }
  }

  public startStep(operationId: string, name: UpdateStepName, startedAt: string): void {
    const result = this.#database.prepare(
      "UPDATE update_steps SET status = 'running', started_at = ?, finished_at = NULL, exit_code = NULL, summary = '' WHERE operation_id = ? AND name = ?",
    ).run(startedAt, operationId, name);
    if (Number(result.changes) === 0) {
      throw new AppError("update_step_missing", `Missing update step ${name}`, 500);
    }
  }

  public finishStep(operationId: string, name: UpdateStepName, input: FinishStepInput): void {
    const result = this.#database.prepare(
      "UPDATE update_steps SET status = ?, finished_at = ?, exit_code = ?, summary = ? WHERE operation_id = ? AND name = ?",
    ).run(input.status, input.finishedAt, input.exitCode, input.summary, operationId, name);
    if (Number(result.changes) === 0) {
      throw new AppError("update_step_missing", `Missing update step ${name}`, 500);
    }
  }

  public skipPendingSteps(operationId: string, finishedAt: string, summary: string): void {
    this.#database.prepare(
      "UPDATE update_steps SET status = 'skipped', finished_at = ?, summary = ? WHERE operation_id = ? AND status = 'pending'",
    ).run(finishedAt, summary, operationId);
  }

  public skipRunningAndPendingSteps(operationId: string, finishedAt: string, summary: string): void {
    this.#database.prepare(
      "UPDATE update_steps SET status = 'skipped', finished_at = ?, summary = ? WHERE operation_id = ? AND status IN ('running', 'pending')",
    ).run(finishedAt, summary, operationId);
  }

  public finishOperation(operationId: string, input: FinishOperationInput): void {
    const result = this.#database.prepare(
      "UPDATE update_operations SET status = ?, error_code = ?, error_message = ?, finished_at = ?, current_step = NULL, active_key = NULL WHERE id = ?",
    ).run(input.status, input.errorCode, input.errorMessage, input.finishedAt, operationId);
    if (Number(result.changes) === 0) {
      throw new AppError("update_operation_not_found", "Update operation not found", 404);
    }
  }

  public listInFlight(): UpdateOperationRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${OPERATION_COLUMNS} FROM update_operations WHERE status IN ('scheduled', 'running') ORDER BY created_at ASC, rowid ASC`,
    ).all() as unknown as OperationRow[];
    return rows.map(mapOperationRow);
  }

  public listPendingDelivery(limit: number): UpdateOperationRecord[] {
    const rows = this.#database.prepare(
      `SELECT ${OPERATION_COLUMNS} FROM update_operations WHERE status IN ('succeeded', 'failed', 'interrupted', 'cancelled') AND notice_delivery IS NULL ORDER BY COALESCE(finished_at, created_at) ASC, created_at ASC, id ASC LIMIT ?`,
    ).all(limit) as unknown as OperationRow[];
    return rows.map(mapOperationRow);
  }

  public markNoticeDelivery(operationId: string, delivery: UpdateNoticeDelivery): void {
    this.#database.prepare(
      "UPDATE update_operations SET notice_delivery = ? WHERE id = ? AND notice_delivery IS NULL",
    ).run(delivery, operationId);
  }

  public close(): void {
    this.#database.close();
  }
}
