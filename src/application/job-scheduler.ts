import { randomUUID } from "node:crypto";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
import { defaultLogger, logError } from "./logger.js";
import { reportBackgroundFailure } from "./background-failure.js";
import {
  JOB_LATE_GRACE_MS,
  JOB_NO_TEXT_SUMMARY,
  MAX_CONCURRENT_JOB_RUNS,
  MAX_JOB_ERROR_CHARS,
  MAX_JOB_RUNS_PER_JOB,
  MAX_JOB_SUMMARY_CHARS,
  catchUpPolicyLine,
  countMissedOccurrences,
  nextOccurrence,
  type JobTrigger,
} from "../domain/job.js";
import { truncateText } from "../domain/text.js";
import { DEFAULT_JOB_RUN_TIMEOUT_SECONDS } from "../domain/config.js";
import type { NotificationPublisher } from "../domain/notification.js";
import type { ClaimedJob, JobRepository } from "../infrastructure/job-repository.js";
import { JobRunNotificationProducer, type JobRunEvent } from "./job-run-notification-producer.js";
import { publishOrLog } from "./notification-publish.js";

const MISSED_OCCURRENCE_CAP = 1000;
const INTERRUPTED_ERROR = "Interrupted: engine stopped before run completed";

export interface JobActionRunner {
  run(input: { chatId: string; message: string; signal: AbortSignal }): Promise<{ summary: string }>;
}

export interface JobSchedulerOptions {
  now?: () => Date;
  runTimeoutMs?: number;
  maxConcurrentRuns?: number;
  logger?: (entry: Record<string, unknown>) => void;
}

interface InFlightRun {
  controller: AbortController;
  promise: Promise<void>;
}

export class JobScheduler {
  readonly #now: () => Date;
  readonly #runTimeoutMs: number;
  readonly #maxConcurrentRuns: number;
  readonly #logger: (entry: Record<string, unknown>) => void;
  readonly #producer = new JobRunNotificationProducer();
  readonly #inFlight = new Map<string, InFlightRun>();
  #tickChain: Promise<void> = Promise.resolve();
  #stopping = false;

  public constructor(
    private readonly repository: JobRepository,
    private readonly actionRunner: JobActionRunner,
    private readonly notifications: NotificationPublisher,
    options: JobSchedulerOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
    this.#runTimeoutMs = options.runTimeoutMs ?? DEFAULT_JOB_RUN_TIMEOUT_SECONDS * 1000;
    this.#maxConcurrentRuns = options.maxConcurrentRuns ?? MAX_CONCURRENT_JOB_RUNS;
    this.#logger = options.logger ?? defaultLogger;
  }

  public async recoverInterrupted(): Promise<number> {
    const nowIso = this.#now().toISOString();
    const recovered = this.repository.recoverInterrupted(nowIso, INTERRUPTED_ERROR);
    for (const item of recovered) {
      this.#log({
        level: "error",
        event: "job_run_failed",
        job_id: item.run.jobId,
        run_id: item.run.id,
        interrupted: true,
      });
      this.#publish({
        runId: item.run.id,
        jobId: item.run.jobId,
        jobName: item.jobName,
        chatId: item.chatId,
        status: "failed",
        summary: item.run.summary,
        error: item.run.error ?? INTERRUPTED_ERROR,
        missedCount: item.run.missedCount,
        missedCapped: /(?:^|\n)Catch-up policy: run_once; skipped \d+\+ missed occurrence\(s\)/.test(item.run.summary),
        trigger: item.run.trigger,
        startedAt: item.run.startedAt,
        finishedAt: nowIso,
      });
    }
    return recovered.length;
  }

  public tick(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    const next = this.#tickChain.then(() => this.#runTick(), () => this.#runTick());
    this.#tickChain = next.then(() => undefined, () => undefined);
    return next;
  }

  public async settle(): Promise<void> {
    while (this.#inFlight.size > 0) {
      const pending = [...this.#inFlight.values()].map((entry) => entry.promise);
      await Promise.allSettled(pending);
    }
  }

  public async stop(): Promise<void> {
    this.#stopping = true;
    for (const entry of this.#inFlight.values()) entry.controller.abort();
    await this.settle();
  }

  #log(entry: Record<string, unknown>): void {
    this.#logger(entry);
  }

  #publish(event: JobRunEvent): void {
    publishOrLog(
      () => this.#producer.publish(event, this.notifications),
      {
        logger: this.#logger,
        failureField: "event",
        context: {
          job_id: event.jobId,
          run_id: event.runId,
        },
      },
    );
  }

  async #runTick(): Promise<void> {
    if (this.#stopping) return;
    const now = this.#now();
    const nowIso = now.toISOString();
    const dueJobs = this.repository.listDueJobs(nowIso);
    for (const candidate of dueJobs) {
      if (this.#stopping) break;
      if (this.#inFlight.has(candidate.id)) continue;
      if (this.#inFlight.size >= this.#maxConcurrentRuns) break;
      if (candidate.nextRunAt === null) continue;
      try {
        const due = new Date(candidate.nextRunAt);
        if (Number.isNaN(due.getTime())) {
          reportBackgroundFailure({
            source: "job",
            failureClass: "job_claim_failed",
            error: new Error("invalid next_run_at"),
            logger: this.#logger,
            notifications: this.notifications,
            now: this.#now,
            context: { job_id: candidate.id },
          });
          continue;
        }
        const missed = countMissedOccurrences(candidate.schedule, due, now, MISSED_OCCURRENCE_CAP);
        const late = now.getTime() - due.getTime() > JOB_LATE_GRACE_MS;
        const trigger: JobTrigger = missed.count > 0 || late ? "catch_up" : "scheduled";
        const policyLine = trigger === "catch_up" ? catchUpPolicyLine(missed.count, missed.capped) : "";
        let nextRunAt: string | null = null;
        if (candidate.schedule.kind !== "once") {
          const next = nextOccurrence(candidate.schedule, now);
          if (next === null) {
            reportBackgroundFailure({
              source: "job",
              failureClass: "job_claim_failed",
              error: new Error("schedule has no next occurrence"),
              logger: this.#logger,
              notifications: this.notifications,
              now: this.#now,
              context: { job_id: candidate.id },
            });
            continue;
          }
          nextRunAt = next.toISOString();
        }
        const claimed = this.repository.claimDueJob({
          jobId: candidate.id,
          runId: randomUUID(),
          nowIso,
          trigger,
          scheduledFor: candidate.nextRunAt,
          missedCount: missed.count,
          nextRunAt,
          disable: candidate.schedule.kind === "once",
          summary: policyLine,
          pruneLimit: MAX_JOB_RUNS_PER_JOB,
        });
        if (claimed === null) continue;
        if (trigger === "catch_up") {
          this.#log({
            level: "info",
            event: "job_missed_catch_up",
            job_id: claimed.job.id,
            run_id: claimed.runId,
            missed_count: missed.count,
            capped: missed.capped,
          });
        }
        this.#launch(claimed, policyLine, missed.capped);
      } catch (error) {
        reportBackgroundFailure({
          source: "job",
          failureClass: "job_claim_failed",
          error,
          logger: this.#logger,
          notifications: this.notifications,
          now: this.#now,
          context: { job_id: candidate.id },
        });
      }
    }
  }

  #launch(claimed: ClaimedJob, policyLine: string, missedCapped: boolean): void {
    const controller = new AbortController();
    const entry: InFlightRun = { controller, promise: Promise.resolve() };
    entry.promise = this.#execute(claimed, policyLine, missedCapped, controller)
      .catch((error: unknown) => {
        logError(this.#logger, error, {
          event: "job_run_failed",
          job_id: claimed.job.id,
          run_id: claimed.runId,
        });
      })
      .finally(() => {
        this.#inFlight.delete(claimed.job.id);
      });
    this.#inFlight.set(claimed.job.id, entry);
  }

  async #execute(claimed: ClaimedJob, policyLine: string, missedCapped: boolean, controller: AbortController): Promise<void> {
    const timeoutMs = this.#runTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    this.#log({
      level: "info",
      event: "job_run_start",
      job_id: claimed.job.id,
      run_id: claimed.runId,
      trigger: claimed.trigger,
      missed_count: claimed.missedCount,
    });
    let failed = false;
    let resultSummary = "";
    let errorText: string | null = null;
    let failureStack: string | undefined;
    try {
      const actionPromise = this.actionRunner.run({
        chatId: claimed.job.chatId,
        message: claimed.job.message,
        signal: controller.signal,
      });
      resultSummary = await this.#raceAbort(actionPromise, controller.signal);
    } catch (error) {
      failed = true;
      failureStack = errorStack(error);
      errorText = truncateText(this.#formatError(error, timedOut, timeoutMs), MAX_JOB_ERROR_CHARS);
    } finally {
      clearTimeout(timer);
    }
    const finishedAt = this.#now().toISOString();
    const summaryText = resultSummary.trim().length > 0 ? resultSummary.trim() : JOB_NO_TEXT_SUMMARY;
    const savedSummary = failed
      ? policyLine
      : truncateText(
        policyLine.length > 0 ? `${policyLine}\n${summaryText}` : summaryText,
        MAX_JOB_SUMMARY_CHARS,
      );
    this.repository.finishRun(claimed.runId, {
      status: failed ? "failed" : "succeeded",
      finishedAt,
      summary: savedSummary,
      error: failed ? errorText : null,
    });
    if (failed) {
      this.#log({
        level: "error",
        event: "job_run_failed",
        job_id: claimed.job.id,
        run_id: claimed.runId,
        error: errorText,
        stack: failureStack,
      });
    } else {
      this.#log({
        level: "info",
        event: "job_run_finish",
        job_id: claimed.job.id,
        run_id: claimed.runId,
        status: "succeeded",
      });
    }
    this.#publish({
      runId: claimed.runId,
      jobId: claimed.job.id,
      jobName: claimed.job.name,
      chatId: claimed.job.chatId,
      status: failed ? "failed" : "succeeded",
      summary: summaryText,
      error: errorText,
      missedCount: claimed.missedCount,
      missedCapped,
      trigger: claimed.trigger,
      startedAt: claimed.startedAt,
      finishedAt,
    });
    try {
      this.#advanceAfterCompletion(claimed.job.id);
    } catch (error) {
      logError(this.#logger, error, { event: "job_run_skipped", job_id: claimed.job.id });
    }
  }

  #raceAbort(promise: Promise<{ summary: string }>, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AppError("job_run_aborted", "Job run aborted", 500));
        return;
      }
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(new AppError("job_run_aborted", "Job run aborted", 500));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(result.summary);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  #formatError(error: unknown, timedOut: boolean, timeoutMs: number): string {
    if (timedOut) return `Job run timed out after ${timeoutMs / 1000}s`;
    if (this.#stopping) return "Job run cancelled: engine stopping";
    if (error instanceof AppError) {
      if (error.code === "job_run_aborted") return "Job run aborted";
      if (error.code === "job_run_timeout") return error.message;
      return `${error.code}: ${error.message}`;
    }
    return errorMessage(error);
  }

  #advanceAfterCompletion(jobId: string): void {
    const job = this.repository.findJob(jobId);
    if (job === null || !job.enabled || job.nextRunAt === null) return;
    const now = this.#now();
    const nowIso = now.toISOString();
    if (job.nextRunAt > nowIso) return;
    if (job.schedule.kind === "once") return;
    const due = new Date(job.nextRunAt);
    if (Number.isNaN(due.getTime())) return;
    const extra = countMissedOccurrences(job.schedule, due, now, MISSED_OCCURRENCE_CAP);
    const skippedCount = 1 + extra.count;
    const next = nextOccurrence(job.schedule, now);
    if (next === null) return;
    const summary = truncateText(
      `Skipped ${skippedCount}${extra.capped ? "+" : ""} occurrence(s) while previous run was active`,
      MAX_JOB_SUMMARY_CHARS,
    );
    const recorded = this.repository.recordOverlapSkip({
      jobId: job.id,
      expectedNextRunAt: job.nextRunAt,
      runId: randomUUID(),
      nowIso,
      nextRunAt: next.toISOString(),
      missedCount: skippedCount,
      summary,
      pruneLimit: MAX_JOB_RUNS_PER_JOB,
    });
    if (recorded) {
      this.#log({
        level: "info",
        event: "job_run_skipped",
        job_id: job.id,
        missed_count: skippedCount,
      });
    }
  }
}
