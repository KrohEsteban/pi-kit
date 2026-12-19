import { AppError } from "./errors.js";

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
] as const;

const CRON_FIELD_COUNT = 5;
const SEARCH_YEARS = 5;
const MAX_MISSED_OCCURRENCES_CAP = 1000;
const PARSED_CRON_CACHE = new Map<string, CronExpression>();

export interface CronExpression {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

export interface MissedOccurrenceCount {
  readonly count: number;
  readonly capped: boolean;
}

function invalid(detail: string): AppError {
  return new AppError("invalid_job_schedule", `Invalid cron expression: ${detail}`, 400);
}

function normalizeDow(value: number): number {
  return value === 7 ? 0 : value;
}

function parseNumber(raw: string, field: string): number {
  if (!/^[0-9]+$/.test(raw)) throw invalid(`${field} value "${raw}" must be a number`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw invalid(`${field} value "${raw}" is out of range`);
  return value;
}

function parseStep(raw: string, field: string): number {
  const step = parseNumber(raw, field);
  if (step < 1) throw invalid(`${field} step must be at least 1`);
  return step;
}

function addRange(
  target: Set<number>,
  start: number,
  end: number,
  step: number,
  field: string,
  min: number,
  max: number,
  normalize: (value: number) => number,
): void {
  if (start < min || start > max || end < min || end > max) {
    throw invalid(`${field} must be between ${min} and ${max}`);
  }
  if (start > end) throw invalid(`${field} range start must not be greater than end`);
  for (let value = start; value <= end; value += step) target.add(normalize(value));
}

function parseField(raw: string, index: number): Set<number> {
  const field = FIELDS[index];
  if (field === undefined) throw invalid("missing field");
  if (raw.length === 0) throw invalid(`${field.name} must not be empty`);
  const values = new Set<number>();
  const normalize = field.name === "day-of-week" ? normalizeDow : (value: number) => value;
  for (const part of raw.split(",")) {
    if (part.length === 0) throw invalid(`${field.name} has an empty list item`);
    if (part === "*") {
      for (let value = field.min; value <= field.max; value += 1) values.add(normalize(value));
      continue;
    }
    const wildcardStep = /^\*\/([0-9]+)$/.exec(part);
    if (wildcardStep?.[1] !== undefined) {
      addRange(values, field.min, field.max, parseStep(wildcardStep[1], field.name), field.name, field.min, field.max, normalize);
      continue;
    }
    const rangeStep = /^([0-9]+)-([0-9]+)\/([0-9]+)$/.exec(part);
    if (rangeStep?.[1] !== undefined && rangeStep[2] !== undefined && rangeStep[3] !== undefined) {
      addRange(
        values,
        parseNumber(rangeStep[1], field.name),
        parseNumber(rangeStep[2], field.name),
        parseStep(rangeStep[3], field.name),
        field.name,
        field.min,
        field.max,
        normalize,
      );
      continue;
    }
    const range = /^([0-9]+)-([0-9]+)$/.exec(part);
    if (range?.[1] !== undefined && range[2] !== undefined) {
      addRange(
        values,
        parseNumber(range[1], field.name),
        parseNumber(range[2], field.name),
        1,
        field.name,
        field.min,
        field.max,
        normalize,
      );
      continue;
    }
    const single = /^([0-9]+)$/.exec(part);
    if (single?.[1] !== undefined) {
      const value = parseNumber(single[1], field.name);
      if (value < field.min || value > field.max) {
        throw invalid(`${field.name} must be between ${field.min} and ${field.max}`);
      }
      values.add(normalize(value));
      continue;
    }
    throw invalid(`${field.name} token "${part}" is not supported`);
  }
  return values;
}

function dayMatches(cron: CronExpression, dayOfMonth: number, dayOfWeek: number): boolean {
  const domMatch = cron.daysOfMonth.has(dayOfMonth);
  const dowMatch = cron.daysOfWeek.has(dayOfWeek);
  if (cron.domRestricted && cron.dowRestricted) return domMatch || dowMatch;
  if (cron.domRestricted) return domMatch;
  if (cron.dowRestricted) return dowMatch;
  return true;
}

function searchLimit(after: Date): Date {
  return new Date(
    after.getFullYear() + SEARCH_YEARS,
    after.getMonth(),
    after.getDate(),
    after.getHours(),
    after.getMinutes(),
    after.getSeconds(),
    after.getMilliseconds(),
  );
}

/**
 * Advances the absolute cursor to a calendar boundary, never moving backwards when
 * the target local time is ambiguous (for example during a DST fall-back hour).
 */
function advanceToBoundary(cursor: number, boundary: Date): number {
  const boundaryMs = boundary.getTime();
  return boundaryMs > cursor ? boundaryMs : cursor + 60_000;
}

/**
 * Returns the first local-time instant strictly greater than `after` that matches the
 * parsed cron expression, or null when no occurrence exists within five years.
 */
export function nextCronOccurrence(cron: CronExpression, after: Date): Date | null {
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) return null;
  const limit = searchLimit(after).getTime();
  let cursor = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  while (cursor <= limit) {
    const candidate = new Date(cursor);
    const month = candidate.getMonth() + 1;
    if (!cron.months.has(month)) {
      cursor = advanceToBoundary(
        cursor,
        new Date(candidate.getFullYear(), candidate.getMonth() + 1, 1, 0, 0, 0, 0),
      );
      continue;
    }
    const dayOfMonth = candidate.getDate();
    if (!dayMatches(cron, dayOfMonth, candidate.getDay())) {
      cursor = advanceToBoundary(
        cursor,
        new Date(candidate.getFullYear(), candidate.getMonth(), dayOfMonth + 1, 0, 0, 0, 0),
      );
      continue;
    }
    const hour = candidate.getHours();
    if (!cron.hours.has(hour)) {
      cursor = advanceToBoundary(
        cursor,
        new Date(candidate.getFullYear(), candidate.getMonth(), candidate.getDate(), hour + 1, 0, 0, 0),
      );
      continue;
    }
    const minute = candidate.getMinutes();
    if (!cron.minutes.has(minute)) {
      // Step in absolute time so a repeated local hour cannot rewind the search.
      cursor += 60_000;
      continue;
    }
    return candidate;
  }
  return null;
}

export function countMissedCronOccurrences(
  cron: CronExpression,
  due: Date,
  now: Date,
  cap = MAX_MISSED_OCCURRENCES_CAP,
): MissedOccurrenceCount {
  if (Number.isNaN(due.getTime()) || Number.isNaN(now.getTime()) || now.getTime() < due.getTime()) {
    return { count: 0, capped: false };
  }
  const limit = Math.max(1, cap);
  let count = 0;
  let cursor = due;
  while (count < limit) {
    const next = nextCronOccurrence(cron, cursor);
    if (next === null || next.getTime() > now.getTime()) return { count, capped: false };
    count += 1;
    cursor = next;
  }
  const next = nextCronOccurrence(cron, cursor);
  return { count, capped: next !== null && next.getTime() <= now.getTime() };
}

export function parseCronExpression(expression: string): CronExpression {
  if (typeof expression !== "string") throw invalid("expression must be a string");
  const tokens = expression.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length !== CRON_FIELD_COUNT) {
    throw invalid(`expected exactly ${CRON_FIELD_COUNT} fields (minute hour day-of-month month day-of-week)`);
  }
  const [minuteToken, hourToken, domToken, monthToken, dowToken] = tokens;
  if (
    minuteToken === undefined
    || hourToken === undefined
    || domToken === undefined
    || monthToken === undefined
    || dowToken === undefined
  ) {
    throw invalid("missing field");
  }
  const canonical = tokens.join(" ");
  const cached = PARSED_CRON_CACHE.get(canonical);
  if (cached !== undefined) return cached;
  const minutes = parseField(minuteToken, 0);
  const hours = parseField(hourToken, 1);
  const daysOfMonth = parseField(domToken, 2);
  const months = parseField(monthToken, 3);
  const daysOfWeek = parseField(dowToken, 4);
  const cron: CronExpression = {
    expression: canonical,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: domToken !== "*",
    dowRestricted: dowToken !== "*",
  };
  const anchor = new Date(2024, 0, 1, 0, 0, 0, 0);
  if (nextCronOccurrence(cron, anchor) === null) {
    throw invalid("expression does not match any valid date");
  }
  PARSED_CRON_CACHE.set(canonical, cron);
  return cron;
}
