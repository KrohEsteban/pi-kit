import { AppError } from "./errors.js";
import { MAX_PROMPT_CHARS } from "./prompt.js";
import {
  countMissedCronOccurrences,
  nextCronOccurrence,
  parseCronExpression,
  type MissedOccurrenceCount,
} from "./cron.js";

export const JOB_KINDS = ["cron", "interval", "once"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type JobTrigger = "scheduled" | "catch_up";
export type JobRunStatus = "running" | "succeeded" | "failed" | "skipped";

export const MAX_JOBS = 100;
export const MAX_JOB_RUNS_PER_JOB = 200;
export const MAX_CONCURRENT_JOB_RUNS = 4;
export const JOB_POLL_INTERVAL_MS = 15_000;
export const JOB_LATE_GRACE_MS = 60_000;
export const MAX_JOB_NAME_CHARS = 200;
export const MAX_JOB_MESSAGE_CHARS = MAX_PROMPT_CHARS;
export const MAX_JOB_SUMMARY_CHARS = 4_000;
export const MAX_JOB_ERROR_CHARS = 2_000;
export const MAX_JOB_HISTORY_LIMIT = 100;
export const DEFAULT_JOB_HISTORY_LIMIT = 20;
export const MIN_JOB_INTERVAL_SECONDS = 60;
export const MAX_JOB_INTERVAL_SECONDS = 365 * 24 * 60 * 60;
export const JOB_HANDLED_SUMMARY = "Command handled without an agent turn.";
export const JOB_NO_TEXT_SUMMARY = "Turn completed without assistant text.";

export type JobSchedule =
  | { readonly kind: "cron"; readonly expression: string }
  | { readonly kind: "interval"; readonly intervalSeconds: number }
  | { readonly kind: "once"; readonly runAt: Date };

export interface JobRecord {
  id: string;
  name: string;
  scheduleKind: JobKind;
  scheduleValue: string;
  schedule: JobSchedule;
  message: string;
  chatId: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export interface JobRunRecord {
  id: string;
  jobId: string;
  trigger: JobTrigger;
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: JobRunStatus;
  missedCount: number;
  summary: string;
  error: string | null;
}

const INTERVAL_PATTERN = /^([0-9]+)([smhd])$/;
const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
};

function invalidSchedule(detail: string): AppError {
  return new AppError("invalid_job_schedule", detail, 400);
}

function isJobKind(value: unknown): value is JobKind {
  return typeof value === "string" && (JOB_KINDS as readonly string[]).includes(value);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function parseOnceTimestamp(value: string): Date {
  const match = ISO_INSTANT_PATTERN.exec(value);
  if (match === null) {
    throw invalidSchedule("one-shot schedule must be an ISO-8601 timestamp with Z or an explicit offset");
  }
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw, , zone] = match;
  if (
    yearRaw === undefined
    || monthRaw === undefined
    || dayRaw === undefined
    || hourRaw === undefined
    || minuteRaw === undefined
    || zone === undefined
  ) {
    throw invalidSchedule("one-shot schedule must be an ISO-8601 timestamp with Z or an explicit offset");
  }
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = secondRaw === undefined ? 0 : Number(secondRaw);
  if (month < 1 || month > 12) throw invalidSchedule("one-shot schedule month is out of range");
  if (day < 1 || day > daysInMonth(year, month)) throw invalidSchedule("one-shot schedule day is out of range");
  if (hour > 23 || minute > 59 || second > 59) throw invalidSchedule("one-shot schedule time is out of range");
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) throw invalidSchedule("one-shot schedule offset is out of range");
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw invalidSchedule("one-shot schedule is not a valid timestamp");
  return parsed;
}

function parseIntervalSeconds(seconds: number): JobSchedule {
  if (!Number.isSafeInteger(seconds)) throw invalidSchedule("interval schedule is out of range");
  if (seconds < MIN_JOB_INTERVAL_SECONDS) {
    throw invalidSchedule(`interval schedule must be at least ${MIN_JOB_INTERVAL_SECONDS} seconds`);
  }
  if (seconds > MAX_JOB_INTERVAL_SECONDS) {
    throw invalidSchedule(`interval schedule must be at most ${MAX_JOB_INTERVAL_SECONDS} seconds (365d)`);
  }
  return { kind: "interval", intervalSeconds: seconds };
}

export function parseJobSchedule(kind: string, value: string): JobSchedule {
  if (!isJobKind(kind)) {
    throw new AppError("invalid_job_kind", `kind must be one of ${JOB_KINDS.join(", ")}`, 400);
  }
  if (typeof value !== "string") throw invalidSchedule("schedule must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidSchedule("schedule must not be empty");
  if (kind === "cron") {
    const cron = parseCronExpression(trimmed);
    return { kind: "cron", expression: cron.expression };
  }
  if (kind === "interval") {
    const match = INTERVAL_PATTERN.exec(trimmed);
    if (match?.[1] === undefined || match[2] === undefined) {
      throw invalidSchedule("interval schedule must look like 60s, 15m, 2h, or 365d");
    }
    const multiplier = UNIT_SECONDS[match[2]];
    if (multiplier === undefined) throw invalidSchedule("interval schedule unit must be s, m, h, or d");
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount)) throw invalidSchedule("interval schedule is out of range");
    const seconds = amount * multiplier;
    if (!Number.isSafeInteger(seconds)) throw invalidSchedule("interval schedule is out of range");
    return parseIntervalSeconds(seconds);
  }
  return { kind: "once", runAt: parseOnceTimestamp(trimmed) };
}

/**
 * Parses a persisted `schedule_value`, where interval schedules are canonical integer seconds.
 */
export function parseStoredJobSchedule(kind: string, value: string): JobSchedule {
  if (!isJobKind(kind)) {
    throw new AppError("invalid_job_kind", `kind must be one of ${JOB_KINDS.join(", ")}`, 400);
  }
  if (kind !== "interval") return parseJobSchedule(kind, value);
  if (typeof value !== "string") throw invalidSchedule("schedule must be a string");
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw invalidSchedule("stored interval schedule must be integer seconds");
  }
  return parseIntervalSeconds(Number(trimmed));
}

export function serializeJobSchedule(schedule: JobSchedule): string {
  if (schedule.kind === "cron") return schedule.expression;
  if (schedule.kind === "interval") return String(schedule.intervalSeconds);
  return schedule.runAt.toISOString();
}

/**
 * Returns the first instant strictly greater than `after` that matches the schedule,
 * or null when a one-shot has already elapsed.
 */
export function nextOccurrence(schedule: JobSchedule, after: Date): Date | null {
  if (schedule.kind === "interval") {
    return new Date(after.getTime() + schedule.intervalSeconds * 1000);
  }
  if (schedule.kind === "once") {
    return schedule.runAt.getTime() > after.getTime() ? new Date(schedule.runAt.getTime()) : null;
  }
  return nextCronOccurrence(parseCronExpression(schedule.expression), after);
}

export function countMissedOccurrences(
  schedule: JobSchedule,
  due: Date,
  now: Date,
  cap = 1000,
): MissedOccurrenceCount {
  if (schedule.kind === "once") return { count: 0, capped: false };
  if (schedule.kind === "interval") {
    if (now.getTime() <= due.getTime()) return { count: 0, capped: false };
    const missed = Math.floor((now.getTime() - due.getTime()) / (schedule.intervalSeconds * 1000));
    const limit = Math.max(1, cap);
    if (missed > limit) return { count: limit, capped: true };
    return { count: missed, capped: false };
  }
  return countMissedCronOccurrences(parseCronExpression(schedule.expression), due, now, cap);
}

export function catchUpPolicyLine(missedCount: number, capped = false): string {
  if (missedCount > 0) {
    return `Catch-up policy: run_once; skipped ${missedCount}${capped ? "+" : ""} missed occurrence(s)`;
  }
  return "Catch-up policy: run_once; ran late";
}

export function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1)}…`;
}

export function validateJobName(raw: unknown): string {
  if (typeof raw !== "string") throw new AppError("invalid_job_name", "name must be a string", 400);
  const name = raw.trim();
  if (name.length === 0) throw new AppError("invalid_job_name", "name must not be empty", 400);
  if (name.length > MAX_JOB_NAME_CHARS) {
    throw new AppError("invalid_job_name", `name must be at most ${MAX_JOB_NAME_CHARS} characters`, 400);
  }
  return name;
}

export function validateJobMessage(raw: unknown): string {
  if (typeof raw !== "string") throw new AppError("invalid_job_message", "message must be a string", 400);
  const message = raw.trim();
  if (message.length === 0) throw new AppError("invalid_job_message", "message must not be empty", 400);
  if (message.length > MAX_JOB_MESSAGE_CHARS) {
    throw new AppError("invalid_job_message", `message must be at most ${MAX_JOB_MESSAGE_CHARS} characters`, 400);
  }
  return message;
}
