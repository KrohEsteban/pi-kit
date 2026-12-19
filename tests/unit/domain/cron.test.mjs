import assert from "node:assert/strict";
import test from "node:test";
import {
  countMissedCronOccurrences,
  nextCronOccurrence,
  parseCronExpression,
} from "../../../dist/domain/cron.js";

function local(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0);
}

test("parses 5-field cron expressions and evaluates local occurrences", () => {
  const cron = parseCronExpression("*/15 9-17 * * 1-5");
  assert.equal(cron.expression, "*/15 9-17 * * 1-5");
  const next = nextCronOccurrence(cron, local(2026, 1, 5, 8, 50));
  assert.equal(next?.getTime(), local(2026, 1, 5, 9, 0).getTime());
  const afterClose = nextCronOccurrence(cron, local(2026, 1, 5, 17, 45));
  assert.equal(afterClose?.getTime(), local(2026, 1, 6, 9, 0).getTime());
});

test("evaluates lists, ranges, steps, and normalized day-of-week 7", () => {
  const cron = parseCronExpression("5,10-12/2,*/20 * * * *");
  const after = nextCronOccurrence(cron, local(2026, 1, 5, 12, 5));
  assert.equal(after?.getTime(), local(2026, 1, 5, 12, 10).getTime());
  const afterStep = nextCronOccurrence(cron, local(2026, 1, 5, 12, 12));
  assert.equal(afterStep?.getTime(), local(2026, 1, 5, 12, 20).getTime());

  const sunday = parseCronExpression("0 8 * * 7");
  const monday = local(2026, 1, 5, 9);
  assert.equal(monday.getDay(), 1);
  const nextSunday = nextCronOccurrence(sunday, monday);
  assert.equal(nextSunday?.getTime(), local(2026, 1, 11, 8).getTime());
  assert.equal(nextSunday?.getDay(), 0);
  const sundayZero = parseCronExpression("0 8 * * 0");
  assert.equal(nextCronOccurrence(sundayZero, monday)?.getTime(), nextSunday?.getTime());
});

test("uses Vixie OR semantics when day-of-month and day-of-week are both restricted", () => {
  const cron = parseCronExpression("0 0 13 * 5");
  const start = local(2026, 1, 1, 0);
  const next = nextCronOccurrence(cron, start);
  assert.equal(next?.getTime(), local(2026, 1, 2, 0).getTime(), "Friday Jan 2 matches day-of-week");
  assert.equal(next?.getDay(), 5);

  const domOnly = parseCronExpression("0 0 13 * *");
  assert.equal(nextCronOccurrence(domOnly, start)?.getTime(), local(2026, 1, 13, 0).getTime());
  const dowOnly = parseCronExpression("0 0 * * 5");
  assert.equal(nextCronOccurrence(dowOnly, start)?.getTime(), local(2026, 1, 2, 0).getTime());
});

test("returns strictly greater occurrences across minutes, hours, days, and years", () => {
  const noon = parseCronExpression("0 12 * * *");
  assert.equal(
    nextCronOccurrence(noon, local(2026, 1, 5, 11, 59))?.getTime(),
    local(2026, 1, 5, 12, 0).getTime(),
  );
  assert.equal(
    nextCronOccurrence(noon, local(2026, 1, 5, 12, 0))?.getTime(),
    local(2026, 1, 6, 12, 0).getTime(),
  );
  const yearly = parseCronExpression("0 0 1 1 *");
  assert.equal(
    nextCronOccurrence(yearly, local(2026, 6, 1, 0, 0))?.getTime(),
    local(2027, 1, 1, 0, 0).getTime(),
  );
  const leapDay = parseCronExpression("0 0 29 2 *");
  assert.equal(
    nextCronOccurrence(leapDay, local(2025, 1, 1, 0, 0))?.getTime(),
    local(2028, 2, 29, 0, 0).getTime(),
  );
});

test("rejects malformed, out-of-range, named, and impossible cron expressions", () => {
  const invalid = [
    "0 12 * *",
    "0 12 * * * *",
    "@daily",
    "0 0 * JAN *",
    "0 0 * * MON",
    "0 0 ? * *",
    "0 0 L * *",
    "0 0 1W * *",
    "0 0 * * 5#2",
    "60 0 * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "*/0 * * * *",
    "5-1 * * * *",
    "5/2 * * * *",
    "0 0 30 2 *",
    "0 0 31 2 *",
  ];
  for (const expression of invalid) {
    assert.throws(
      () => parseCronExpression(expression),
      (error) => error.code === "invalid_job_schedule",
      expression,
    );
  }
  assert.equal(parseCronExpression(" 0   7 * * 1 ").expression, "0 7 * * 1");
});

test("advances through a DST fall-back repeated hour without moving backwards", () => {
  const previousTz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const first = new Date("2026-11-01T05:30:00.000Z");
    const second = new Date("2026-11-01T06:30:00.000Z");
    assert.equal(first.getHours(), 1);
    assert.equal(first.getMinutes(), 30);
    assert.equal(second.getHours(), 1);
    assert.equal(second.getMinutes(), 30);
    assert.ok(second.getTime() > first.getTime(), "fall-back repeats 01:30 with a new offset");

    const daily = parseCronExpression("30 1 * * *");
    assert.equal(
      nextCronOccurrence(daily, first)?.getTime(),
      second.getTime(),
      "the later repeated wall time is the next strict occurrence",
    );
    const nextDay = nextCronOccurrence(daily, second);
    assert.equal(nextDay?.getTime(), new Date("2026-11-02T06:30:00.000Z").getTime());
    assert.ok(nextDay.getTime() > second.getTime());

    const quarterHourly = parseCronExpression("*/15 * * * *");
    const afterSecondHourStart = new Date("2026-11-01T06:31:00.000Z");
    assert.equal(afterSecondHourStart.getHours(), 1);
    assert.equal(
      nextCronOccurrence(quarterHourly, afterSecondHourStart)?.getTime(),
      new Date("2026-11-01T06:45:00.000Z").getTime(),
    );
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
});

test("counts missed cron occurrences with a bounded cap", () => {
  const cron = parseCronExpression("* * * * *");
  const due = local(2026, 1, 5, 12, 0);
  assert.deepEqual(
    countMissedCronOccurrences(cron, due, local(2026, 1, 5, 12, 0, 30)),
    { count: 0, capped: false },
  );
  assert.deepEqual(
    countMissedCronOccurrences(cron, due, local(2026, 1, 5, 12, 5)),
    { count: 5, capped: false },
  );
  assert.deepEqual(
    countMissedCronOccurrences(cron, due, local(2026, 1, 5, 12, 5), 2),
    { count: 2, capped: true },
  );
  assert.deepEqual(
    countMissedCronOccurrences(cron, due, local(2026, 1, 5, 12, 2), 2),
    { count: 2, capped: false },
  );
});
