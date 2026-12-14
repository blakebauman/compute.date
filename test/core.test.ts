import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ComputeError, compute, resolveInstant } from '../src/core';
import { addBusinessDays, countBusinessDays, getCalendar } from '../src/core/calendar';
import { addMonths, calendarDiff, fromEpochDay, isoWeek, isoWeekday, toEpochDay } from '../src/core/civil';
import { fromLocal, offsetSecondsAt } from '../src/core/zone';

/** Friday 2026-12-11 22:44 in Phoenix (already Saturday in UTC). */
const NOW = Date.UTC(2026, 11, 12, 5, 44, 0) / 1000;

const value = (expression: string, options: Parameters<typeof compute>[1] = {}): string =>
  compute(expression, { now: NOW, ...options }).value;

function syntaxError(expression: string): ComputeError {
  try {
    compute(expression, { now: NOW });
  } catch (error) {
    assert.ok(error instanceof ComputeError, `expected ComputeError for ${expression}`);
    return error;
  }
  return assert.fail(`expected ${expression} to be rejected`);
}

describe('civil arithmetic', () => {
  test('epoch days agree with Date.UTC across four centuries', () => {
    for (let day = toEpochDay({ year: 1800, month: 1, day: 1 }); day < toEpochDay({ year: 2200, month: 1, day: 1 }); day += 13) {
      const date = fromEpochDay(day);
      assert.equal(Date.UTC(date.year, date.month - 1, date.day), day * 86_400_000);
      assert.equal(toEpochDay(date), day);
      const jsWeekday = new Date(day * 86_400_000).getUTCDay();
      assert.equal(isoWeekday(date), jsWeekday === 0 ? 7 : jsWeekday);
    }
  });

  test('month arithmetic clamps to the end of the month', () => {
    assert.deepEqual(addMonths({ year: 2026, month: 1, day: 31 }, 1), { year: 2026, month: 2, day: 28 });
    assert.deepEqual(addMonths({ year: 2028, month: 2, day: 29 }, 12), { year: 2029, month: 2, day: 28 });
    assert.deepEqual(addMonths({ year: 2026, month: 3, day: 31 }, -13), { year: 2025, month: 2, day: 28 });
  });

  test('ISO weeks at year boundaries', () => {
    assert.deepEqual(isoWeek({ year: 2027, month: 1, day: 1 }), { year: 2026, week: 53 });
    assert.deepEqual(isoWeek({ year: 2024, month: 12, day: 30 }), { year: 2025, week: 1 });
  });

  test('calendar difference round-trips through addMonths', () => {
    assert.deepEqual(calendarDiff({ year: 2026, month: 12, day: 11 }, { year: 2027, month: 6, day: 30 }), {
      years: 0,
      months: 6,
      days: 19,
    });
    assert.deepEqual(calendarDiff({ year: 2024, month: 2, day: 29 }, { year: 2026, month: 2, day: 28 }), {
      years: 2,
      months: 0,
      days: 0,
    });
  });
});

describe('time zones', () => {
  test('offsets follow daylight saving, and Phoenix has none', () => {
    const january = Date.UTC(2026, 0, 15) / 1000;
    const july = Date.UTC(2026, 6, 15) / 1000;
    assert.equal(offsetSecondsAt('America/New_York', january), -5 * 3600);
    assert.equal(offsetSecondsAt('America/New_York', july), -4 * 3600);
    assert.equal(offsetSecondsAt('America/Phoenix', january), -7 * 3600);
    assert.equal(offsetSecondsAt('America/Phoenix', july), -7 * 3600);
    assert.equal(offsetSecondsAt('Asia/Kolkata', july), 5.5 * 3600);
  });

  test('a skipped wall-clock time moves later by the gap', () => {
    const instant = fromLocal('America/New_York', { year: 2026, month: 3, day: 8 }, { hour: 2, minute: 30, second: 0 });
    assert.equal(instant, Date.UTC(2026, 2, 8, 7, 30) / 1000); // 03:30 EDT
  });

  test('a repeated wall-clock time resolves to its first occurrence', () => {
    const instant = fromLocal('America/New_York', { year: 2026, month: 11, day: 1 }, { hour: 1, minute: 30, second: 0 });
    assert.equal(instant, Date.UTC(2026, 10, 1, 5, 30) / 1000); // 01:30 EDT
  });
});

describe('business calendars', () => {
  const us = getCalendar('us');
  const none = getCalendar('none');
  const holiday = (year: number, month: number, day: number): string | undefined => us.holidayName({ year, month, day });

  test('US federal holidays for 2026', () => {
    assert.equal(holiday(2026, 1, 1), "New Year's Day");
    assert.equal(holiday(2026, 1, 19), 'Martin Luther King Jr. Day');
    assert.equal(holiday(2026, 2, 16), "Washington's Birthday");
    assert.equal(holiday(2026, 5, 25), 'Memorial Day');
    assert.equal(holiday(2026, 6, 19), 'Juneteenth');
    assert.equal(holiday(2026, 9, 7), 'Labor Day');
    assert.equal(holiday(2026, 10, 12), 'Columbus Day');
    assert.equal(holiday(2026, 11, 11), 'Veterans Day');
    assert.equal(holiday(2026, 11, 26), 'Thanksgiving Day');
    assert.equal(holiday(2026, 12, 25), 'Christmas Day');
  });

  test('weekend holidays are observed on the nearest weekday', () => {
    assert.equal(holiday(2026, 7, 3), 'Independence Day'); // July 4 is a Saturday
    assert.equal(holiday(2026, 7, 4), undefined);
    assert.equal(holiday(2027, 12, 31), "New Year's Day"); // Jan 1, 2028 is a Saturday
    assert.equal(holiday(2027, 7, 5), 'Independence Day'); // July 4 is a Sunday
  });

  test('Juneteenth is not applied before 2021', () => {
    assert.equal(holiday(2020, 6, 19), undefined);
  });

  test('stepping skips weekends and holidays, and never counts the start', () => {
    const thursday = { year: 2026, month: 7, day: 2 };
    assert.deepEqual(addBusinessDays(none, thursday, 1), { year: 2026, month: 7, day: 3 });
    assert.deepEqual(addBusinessDays(us, thursday, 1), { year: 2026, month: 7, day: 6 });
    assert.deepEqual(addBusinessDays(us, { year: 2026, month: 7, day: 6 }, -1), thursday);
    assert.deepEqual(addBusinessDays(us, { year: 2026, month: 7, day: 4 }, 0), { year: 2026, month: 7, day: 4 });
  });

  test('counting is half-open and inverse to stepping', () => {
    const start = { year: 2026, month: 12, day: 11 };
    assert.equal(countBusinessDays(none, start, { year: 2026, month: 12, day: 18 }), 5);
    assert.equal(countBusinessDays(us, start, addBusinessDays(us, start, 45)), 45);
  });

  test('holiday rules do not fail at the edges of the supported range', () => {
    assert.doesNotThrow(() => holiday(9999, 12, 31));
    assert.doesNotThrow(() => holiday(1583, 1, 1));
  });
});

describe('expressions', () => {
  test('relative anchors use the zone to decide what "today" is', () => {
    assert.equal(value('today'), '2026-12-12');
    assert.equal(value('today@America/Phoenix'), '2026-12-11');
    assert.equal(value('today', { zone: 'America/Phoenix' }), '2026-12-11');
    assert.equal(value('tomorrow@America/Phoenix'), '2026-12-12');
    assert.equal(value('yesterday@America/Phoenix'), '2026-12-10');
    assert.equal(value('now@America/Phoenix'), '2026-12-11T22:44:00-07:00');
  });

  test('weekday anchors', () => {
    const phoenix = { zone: 'America/Phoenix' }; // today is Friday
    assert.equal(value('next-friday', phoenix), '2026-12-18');
    assert.equal(value('last-friday', phoenix), '2026-12-04');
    assert.equal(value('this-friday', phoenix), '2026-12-11');
    assert.equal(value('next-mon', phoenix), '2026-12-14');
    assert.equal(value('this-monday', phoenix), '2026-12-07');
    assert.equal(value('this-sun', phoenix), '2026-12-13');
  });

  test('offsets apply left to right', () => {
    assert.equal(value('2026-12-11+90d'), '2027-03-11');
    assert.equal(value('2026-01-31+1mo+1d'), '2026-03-01');
    assert.equal(value('2026-01-31+1d+1mo'), '2026-03-01');
    assert.equal(value('2026-01-30+1mo+1mo'), '2026-03-28');
    assert.equal(value('2024-02-29+1y'), '2025-02-28');
    assert.equal(value('2026-12-11-2w'), '2026-11-27');
    assert.equal(value('2027-03-01-45bd', { calendar: 'us' }), '2026-12-22');
    assert.equal(value('2027-03-01-45bd'), '2026-12-28');
  });

  test('time offsets promote a date to midnight in its zone', () => {
    assert.equal(value('2026-12-11+9h@America/Phoenix'), '2026-12-11T09:00:00-07:00');
    assert.equal(value('2026-12-11+90m'), '2026-12-11T01:30:00+00:00');
  });

  test('calendar offsets keep the wall clock across daylight saving', () => {
    assert.equal(value('2026-03-07T12:00@America/New_York+1d'), '2026-03-08T12:00:00-04:00');
    assert.equal(value('2026-03-07T12:00@America/New_York+24h'), '2026-03-08T13:00:00-04:00');
    assert.equal(value('2026-11-01T01:30@America/New_York+1h'), '2026-11-01T01:30:00-05:00');
  });

  test('explicit UTC offsets pin the instant; the zone only affects display', () => {
    assert.equal(value('2026-12-11T09:00-07:00@Europe/Berlin'), '2026-12-11T17:00:00+01:00');
    assert.equal(value('2026-12-11T16:00Z', { outputZone: 'America/Phoenix' }), '2026-12-11T09:00:00-07:00');
    assert.equal(value('2026-12-11T09:00+05:30+3d'), '2026-12-14T03:30:00+00:00');
  });

  test('zone names containing "+" and "-" parse, with or without trailing offsets', () => {
    assert.equal(value('2026-01-01T00:00@Etc/GMT+5'), '2026-01-01T00:00:00-05:00');
    assert.equal(value('2026-01-01T00:00@Etc/GMT+5+2d'), '2026-01-03T00:00:00-05:00');
    assert.equal(value('2026-01-01@America/Port-au-Prince+1d'), '2026-01-02');
    assert.equal(compute('today@america/phoenix', { now: NOW }).kind, 'date');
  });

  test('whitespace and letter case are ignored', () => {
    assert.equal(value(' Today + 90D @ America/Phoenix '), '2027-03-11');
  });

  test('date ranges are calendar durations with business-day counts', () => {
    const result = compute('2026-12-11..2027-06-30', { calendar: 'us' });
    assert.equal(result.kind, 'duration');
    assert.ok(result.kind === 'duration');
    assert.equal(result.value, 'P6M19D');
    assert.equal(result.totalDays, 201);
    assert.equal(result.basis, 'calendar');
    assert.equal(result.businessDays, 137);
    assert.equal(result.relativeToNow, false);
  });

  test('reversed and empty ranges', () => {
    assert.equal(value('2027-06-30..2026-12-11'), '-P6M19D');
    assert.equal(value('2026-12-11..2026-12-11'), 'P0D');
    const reversed = compute('2026-12-18..2026-12-11');
    assert.ok(reversed.kind === 'duration');
    assert.equal(reversed.businessDays, -5);
  });

  test('ranges with a time of day measure exact elapsed time', () => {
    const result = compute('2026-03-07T12:00@America/New_York..2026-03-08T12:00@America/New_York');
    assert.ok(result.kind === 'duration');
    assert.equal(result.value, 'PT23H');
    assert.equal(result.basis, 'exact');
    assert.equal(result.totalSeconds, 23 * 3600);
    assert.equal(value('2026-12-11T00:00Z..2026-12-11T00:00Z'), 'PT0S');
  });

  test('date results describe the day', () => {
    const result = compute('2026-07-03', { calendar: 'us' });
    assert.ok(result.kind === 'date');
    assert.equal(result.weekday, 'Friday');
    assert.equal(result.isoWeek, '2026-W27-5');
    assert.equal(result.dayOfYear, 184);
    assert.equal(result.businessDay, false);
    assert.equal(result.holiday, 'Independence Day');
  });

  test('only expressions that read the clock are relative', () => {
    assert.equal(compute('2026-12-11+90d').relativeToNow, false);
    assert.equal(compute('today+90d').relativeToNow, true);
    assert.equal(compute('2026-12-11..next-friday').relativeToNow, true);
  });

  test('syntax errors point at the problem', () => {
    assert.equal(syntaxError('today+90x').position, 5);
    assert.equal(syntaxError('soon').position, 0);
    assert.equal(syntaxError('2026-02-30').position, 0);
    assert.equal(syntaxError('2026-12-11T25:00').position, 11);
    assert.equal(syntaxError('next-blursday').position, 5);
    assert.equal(syntaxError('today@Mars/Olympus').position, 6);
    assert.equal(syntaxError('today@UTC@UTC').position, 9);
    assert.equal(syntaxError('today..').position, 7);
    assert.equal(syntaxError('today,tomorrow').position, 5);
    assert.equal(syntaxError('').code, 'syntax');
    assert.equal(syntaxError('x'.repeat(201)).code, 'syntax');
  });

  test('out-of-range results and unknown options are rejected', () => {
    assert.equal(syntaxError('9999-12-31+1d').code, 'range');
    assert.equal(syntaxError('1583-01-01-1d').code, 'range');
    assert.equal(syntaxError('2026-01-01+9999999y').code, 'range');
    assert.equal(syntaxError('2026-01-01+100001bd').code, 'range');
    assert.throws(() => compute('today', { calendar: 'narnia' }), { code: 'calendar' });
    assert.throws(() => compute('today', { zone: 'Mars/Olympus' }), { code: 'zone' });
  });

  test('resolveInstant returns one moment and refuses ranges', () => {
    assert.equal(resolveInstant('2026-12-12@America/Phoenix'), Date.UTC(2026, 11, 12, 7) / 1000);
    assert.equal(resolveInstant('now+1h', { now: NOW }), NOW + 3600);
    assert.throws(() => resolveInstant('today..tomorrow'), ComputeError);
  });
});

describe('business-day arithmetic matches day-by-day stepping', () => {
  /** The original O(n) definitions, kept as the oracle. */
  const naiveAdd = (calendar: ReturnType<typeof getCalendar>, start: number, count: number): number => {
    const step = count < 0 ? -1 : 1;
    let day = start;
    for (let remaining = Math.abs(count); remaining > 0; ) {
      day += step;
      const date = fromEpochDay(day);
      if (isoWeekday(date) < 6 && calendar.holidayName(date) === undefined) remaining -= 1;
    }
    return day;
  };
  const naiveCount = (calendar: ReturnType<typeof getCalendar>, start: number, end: number): number => {
    let count = 0;
    for (let day = start; day < end; day += 1) {
      const date = fromEpochDay(day);
      if (isoWeekday(date) < 6 && calendar.holidayName(date) === undefined) count += 1;
    }
    return count;
  };
  // Deterministic pseudo-random sequence (LCG) so failures are reproducible.
  let seed = 42;
  const random = (limit: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % limit;
  };

  for (const id of ['none', 'us']) {
    const calendar = getCalendar(id);
    test(`${id}: 3,000 random starts and counts, both directions`, () => {
      const base = toEpochDay({ year: 2000, month: 1, day: 1 });
      for (let i = 0; i < 3_000; i += 1) {
        const start = base + random(30_000);
        const count = (random(2) ? 1 : -1) * (random(4) === 0 ? random(3_000) : random(40));
        const expected = count === 0 ? start : naiveAdd(calendar, start, count);
        const actual = toEpochDay(addBusinessDays(calendar, fromEpochDay(start), count));
        assert.equal(actual, expected, `${id} ${JSON.stringify(fromEpochDay(start))} ${count}`);
      }
    });

    test(`${id}: 500 random range counts`, () => {
      const base = toEpochDay({ year: 2010, month: 1, day: 1 });
      for (let i = 0; i < 500; i += 1) {
        const start = base + random(10_000);
        const end = start + random(2_000);
        assert.equal(countBusinessDays(calendar, fromEpochDay(start), fromEpochDay(end)), naiveCount(calendar, start, end));
      }
    });
  }

  test('the expression that used to take ~400 ms is now cheap', () => {
    const expression = `2026-01-01${'+99999bd-99999bd'.repeat(11)}`;
    const started = performance.now();
    compute(expression, { now: NOW, calendar: 'us' });
    assert.ok(performance.now() - started < 50, 'took too long');
  });

  test('a business-day offset past the supported years is a range error', () => {
    assert.throws(() => compute('9999-12-01+30bd', { now: NOW }), (error: unknown) => error instanceof ComputeError && error.code === 'range');
    assert.throws(() => compute('1583-01-10-30bd', { now: NOW }), (error: unknown) => error instanceof ComputeError && error.code === 'range');
  });
});

describe('range boundaries and mixed zones', () => {
  test('date-times on the first and last supported days are accepted', () => {
    assert.equal(value('1583-01-01T00:00@Asia/Tokyo'), '1583-01-01T00:00:00+09:18:59');
    assert.equal(value('9999-12-31T23:00@Pacific/Kiritimati'), '9999-12-31T23:00:00+14:00');
  });

  test('a date-time shown outside the supported years is a range error', () => {
    for (const expression of ['1583-01-01T00:00Z-1s', '9999-12-31T23:59:59Z+1s']) {
      assert.throws(() => compute(expression, { now: NOW }), (error: unknown) => error instanceof ComputeError && error.code === 'range');
    }
    assert.throws(
      () => compute('1583-01-01T00:00Z', { now: NOW, outputZone: 'America/New_York' }),
      (error: unknown) => error instanceof ComputeError && error.code === 'range',
    );
  });

  test('a date range whose ends are in different zones is measured exactly', () => {
    const result = compute('2026-12-12..2026-12-13@Pacific/Kiritimati', { now: NOW });
    assert.equal(result.kind, 'duration');
    if (result.kind !== 'duration') return;
    assert.equal(result.basis, 'exact');
    assert.equal(result.value, 'PT10H'); // midnight UTC to midnight UTC+14 the next day
    assert.equal(result.businessDays, null);
  });
});
