import { randomUUID } from "node:crypto";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_JOB_HISTORY_LIMIT,
  MAX_JOBS,
  MAX_JOB_HISTORY_LIMIT,
  JOB_KINDS,
  nextOccurrence,
  parseJobSchedule,
  serializeJobSchedule,
  validateJobMessage,
  validateJobName,
  type JobRecord,
  type JobRunRecord,
} from "../domain/job.js";
import type { ChatRepository } from "../infrastructure/chat-repository.js";
import type { JobRepository } from "../infrastructure/job-repository.js";

export interface AddJobInput {
  name: unknown;
  kind: unknown;
  schedule: unknown;
  message: unknown;
  chatId: unknown;
  enabled?: unknown;
}

export interface JobServiceOptions {
  now?: () => Date;
}

function invalidEnabled(value: unknown): AppError {
  return new AppError("invalid_job_request", "enabled must be a boolean", 400);
}

function validateLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_JOB_HISTORY_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_JOB_HISTORY_LIMIT) {
    throw new AppError(
      "invalid_job_history_limit",
      `limit must be an integer between 1 and ${MAX_JOB_HISTORY_LIMIT}`,
      400,
    );
  }
  return limit;
}

export class JobService {
  readonly #now: () => Date;

  public constructor(
    private readonly jobs: JobRepository,
    private readonly chats: ChatRepository,
    options: JobServiceOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
  }

  public add(input: AddJobInput): JobRecord {
    const name = validateJobName(input.name);
    const message = validateJobMessage(input.message);
    if (typeof input.kind !== "string" || !(JOB_KINDS as readonly string[]).includes(input.kind)) {
      throw new AppError("invalid_job_kind", `kind must be one of ${JOB_KINDS.join(", ")}`, 400);
    }
    if (typeof input.schedule !== "string") {
      throw new AppError("invalid_job_schedule", "schedule must be a string", 400);
    }
    let enabled = true;
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") throw invalidEnabled(input.enabled);
      enabled = input.enabled;
    }
    if (typeof input.chatId !== "string" || input.chatId.trim().length === 0) {
      throw new AppError("chat_not_found", "Chat not found", 404);
    }
    const chatId = input.chatId.trim();
    if (this.chats.find(chatId) === null) {
      throw new AppError("chat_not_found", "Chat not found", 404);
    }
    if (this.jobs.countJobs() >= MAX_JOBS) {
      throw new AppError("too_many_jobs", `At most ${MAX_JOBS} jobs are allowed`, 409);
    }
    const now = this.#now();
    const schedule = parseJobSchedule(input.kind, input.schedule);
    if (schedule.kind === "once" && schedule.runAt.getTime() <= now.getTime()) {
      throw new AppError("invalid_job_schedule", "one-shot schedule must be in the future", 400);
    }
    const timestamp = now.toISOString();
    let nextRunAt: string | null = null;
    if (enabled) {
      if (schedule.kind === "once") {
        nextRunAt = schedule.runAt.toISOString();
      } else {
        const next = nextOccurrence(schedule, now);
        if (next === null) throw new AppError("invalid_job_schedule", "schedule has no future occurrence", 400);
        nextRunAt = next.toISOString();
      }
    }
    const record: JobRecord = {
      id: randomUUID(),
      name,
      scheduleKind: schedule.kind,
      scheduleValue: serializeJobSchedule(schedule),
      schedule,
      message,
      chatId,
      enabled,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRunAt: null,
      nextRunAt,
    };
    this.jobs.insertJob(record);
    return record;
  }

  public list(): JobRecord[] {
    return this.jobs.listJobs();
  }

  public enable(id: string): JobRecord {
    const record = this.requireJob(id);
    const now = this.#now();
    const schedule = record.schedule;
    let nextRunAt: string;
    if (schedule.kind === "once") {
      if (schedule.runAt.getTime() <= now.getTime()) {
        throw new AppError("invalid_job_schedule", "one-shot schedule must be in the future to enable", 400);
      }
      nextRunAt = schedule.runAt.toISOString();
    } else {
      const next = nextOccurrence(schedule, now);
      if (next === null) throw new AppError("invalid_job_schedule", "schedule has no future occurrence", 400);
      nextRunAt = next.toISOString();
    }
    const updated = this.jobs.updateJobState(record.id, {
      enabled: true,
      nextRunAt,
      updatedAt: now.toISOString(),
    });
    if (updated === null) throw new AppError("job_not_found", "Job not found", 404);
    return updated;
  }

  public disable(id: string): JobRecord {
    const record = this.requireJob(id);
    const updated = this.jobs.updateJobState(record.id, {
      enabled: false,
      nextRunAt: null,
      updatedAt: this.#now().toISOString(),
    });
    if (updated === null) throw new AppError("job_not_found", "Job not found", 404);
    return updated;
  }

  public remove(id: string): { removed: true; id: string } {
    const record = this.requireJob(id);
    const removed = this.jobs.removeJob(record.id);
    if (!removed) throw new AppError("job_not_found", "Job not found", 404);
    return { removed: true, id: record.id };
  }

  public history(jobId: string, limit?: number): JobRunRecord[] {
    const record = this.requireJob(jobId);
    return this.jobs.listRuns(record.id, validateLimit(limit));
  }

  public close(): void {
    this.jobs.close();
    this.chats.close();
  }

  private requireJob(id: string): JobRecord {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new AppError("job_not_found", "Job not found", 404);
    }
    const record = this.jobs.findJob(id);
    if (record === null) throw new AppError("job_not_found", "Job not found", 404);
    return record;
  }
}
