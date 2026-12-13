/**
 * Business-day calendars. A calendar only answers "is this date a holiday?";
 * weekends (Saturday/Sunday) are always non-business days.
 */
import { type PlainDate, assertInRange, fromEpochDay, isoWeekday, toEpochDay } from './civil';
import { ComputeError } from './errors';

export interface BusinessCalendar {
  readonly id: string;
  readonly name: string;
  /** Name of the holiday observed on `date`, if any. */
  holidayName(date: PlainDate): string | undefined;
  /** Epoch days of the holidays observed in `year` that fall on a weekday. */
  weekdayHolidays(year: number): readonly number[];
}

const MONDAY = 1;
const THURSDAY = 4;
const SATURDAY = 6;
const SUNDAY = 7;

/** Unchecked day shift: holiday rules may briefly step outside the supported range. */
const shift = (date: PlainDate, days: number): PlainDate => fromEpochDay(toEpochDay(date) + days);

function nthWeekday(year: number, month: number, weekday: number, n: number): PlainDate {
  const first: PlainDate = { year, month, day: 1 };
  const shift = (weekday - isoWeekday(first) + 7) % 7;
  return { year, month, day: 1 + shift + (n - 1) * 7 };
}

function lastWeekday(year: number, month: number, weekday: number): PlainDate {
  const firstOfNext: PlainDate = month === 12 ? { year: year + 1, month: 1, day: 1 } : { year, month: month + 1, day: 1 };
  const last = shift(firstOfNext, -1);
  return shift(last, -((isoWeekday(last) - weekday + 7) % 7));
}

/** Fixed-date US federal holidays move to Friday/Monday when on a weekend. */
function observed(date: PlainDate): PlainDate {
  const weekday = isoWeekday(date);
  if (weekday === SATURDAY) return shift(date, -1);
  if (weekday === SUNDAY) return shift(date, 1);
  return date;
}

/**
 * US federal holidays per 5 U.S.C. 6103, by current rules.
 * Rules are applied to every year; only Juneteenth (2021) is date-gated,
 * so results before the 1971 Uniform Monday Holiday Act are not historical.
 */
function usFederalHolidays(year: number): Map<number, string> {
  const holidays = new Map<number, string>();
  const add = (date: PlainDate, name: string): void => {
    if (date.year === year) holidays.set(toEpochDay(date), name);
  };

  add(observed({ year, month: 1, day: 1 }), "New Year's Day");
  // Jan 1 on a Saturday is observed on Dec 31 of the previous year.
  add(observed({ year: year + 1, month: 1, day: 1 }), "New Year's Day");
  add(nthWeekday(year, 1, MONDAY, 3), 'Martin Luther King Jr. Day');
  add(nthWeekday(year, 2, MONDAY, 3), "Washington's Birthday");
  add(lastWeekday(year, 5, MONDAY), 'Memorial Day');
  if (year >= 2021) add(observed({ year, month: 6, day: 19 }), 'Juneteenth');
  add(observed({ year, month: 7, day: 4 }), 'Independence Day');
  add(nthWeekday(year, 9, MONDAY, 1), 'Labor Day');
  add(nthWeekday(year, 10, MONDAY, 2), 'Columbus Day');
  add(observed({ year, month: 11, day: 11 }), 'Veterans Day');
  add(nthWeekday(year, 11, THURSDAY, 4), 'Thanksgiving Day');
  add(observed({ year, month: 12, day: 25 }), 'Christmas Day');
  return holidays;
}

function ruleCalendar(id: string, name: string, rules: (year: number) => Map<number, string>): BusinessCalendar {
  const byYear = new Map<number, { names: Map<number, string>; weekdays: readonly number[] }>();
  const forYear = (year: number) => {
    let entry = byYear.get(year);
    if (!entry) {
      const names = rules(year);
      const weekdays = [...names.keys()].filter((day) => weekdayOfEpochDay(day) < SATURDAY);
      entry = { names, weekdays };
      byYear.set(year, entry);
    }
    return entry;
  };
  return {
    id,
    name,
    holidayName: (date) => forYear(date.year).names.get(toEpochDay(date)),
    weekdayHolidays: (year) => forYear(year).weekdays,
  };
}

const CALENDARS: ReadonlyMap<string, BusinessCalendar> = new Map(
  [
    { id: 'none', name: 'Weekends only', holidayName: () => undefined, weekdayHolidays: () => [] } satisfies BusinessCalendar,
    ruleCalendar('us', 'US federal holidays', usFederalHolidays),
  ].map((calendar) => [calendar.id, calendar]),
);

export const DEFAULT_CALENDAR = 'none';
export const CALENDAR_IDS: readonly string[] = [...CALENDARS.keys()];

export function getCalendar(id: string): BusinessCalendar {
  const calendar = CALENDARS.get(id.toLowerCase());
  if (!calendar) {
    throw new ComputeError('calendar', `unknown calendar "${id}" (available: ${CALENDAR_IDS.join(', ')})`);
  }
  return calendar;
}

export function isBusinessDay(calendar: BusinessCalendar, date: PlainDate): boolean {
  return isoWeekday(date) < SATURDAY && calendar.holidayName(date) === undefined;
}

/** ISO weekday (Monday = 1 ... Sunday = 7) of an epoch day. */
function weekdayOfEpochDay(day: number): number {
  return ((((day + 3) % 7) + 7) % 7) + 1;
}

/**
 * Moves `count` Monday-Friday days from `day` (negative moves backwards),
 * never counting the start. O(1): whole weeks are skipped arithmetically.
 */
function addWeekdays(day: number, count: number): number {
  let weekday = weekdayOfEpochDay(day);
  if (count > 0) {
    // From a weekend, the next weekday is the same as from that Friday.
    if (weekday > 5) {
      day -= weekday - 5;
      weekday = 5;
    }
    const position = weekday - 1 + count; // counted from that week's Monday
    return day - (weekday - 1) + Math.floor(position / 5) * 7 + (position % 5);
  }
  // From a weekend, the previous weekday is the same as from that Monday.
  if (weekday > 5) {
    day += 8 - weekday;
    weekday = 1;
  }
  const position = 5 - weekday - count; // counted back from that week's Friday
  return day + (5 - weekday) - Math.floor(position / 5) * 7 - (position % 5);
}

/** Weekday holidays in the epoch-day interval (after, upTo]. */
function weekdayHolidaysIn(calendar: BusinessCalendar, after: number, upTo: number): number {
  if (upTo <= after) return 0;
  let count = 0;
  for (let year = fromEpochDay(after + 1).year, last = fromEpochDay(upTo).year; year <= last; year += 1) {
    for (const day of calendar.weekdayHolidays(year)) if (day > after && day <= upTo) count += 1;
  }
  return count;
}

/**
 * Steps `count` business days from `date` (negative steps backwards).
 * The start date itself is never counted, and a count of 0 returns it
 * unchanged even when it is not a business day.
 *
 * Each pass jumps the remaining distance in weekdays, then counts the
 * holidays it jumped over; those become the next pass's distance. Cost
 * grows with the holidays crossed, not with `count`.
 */
export function addBusinessDays(calendar: BusinessCalendar, date: PlainDate, count: number): PlainDate {
  const forward = count > 0;
  let day = toEpochDay(date);
  for (let remaining = Math.abs(count); remaining > 0; ) {
    const target = addWeekdays(day, forward ? remaining : -remaining);
    // Holidays only push further out, so a target past the range is final.
    assertInRange(fromEpochDay(target));
    remaining = forward ? weekdayHolidaysIn(calendar, day, target) : weekdayHolidaysIn(calendar, target - 1, day - 1);
    day = target;
  }
  return count === 0 ? date : fromEpochDay(day);
}

/** Business days in the half-open interval [start, end). Requires start <= end. */
export function countBusinessDays(calendar: BusinessCalendar, start: PlainDate, end: PlainDate): number {
  const first = toEpochDay(start);
  const last = toEpochDay(end);
  const span = last - first;
  let weekdays = Math.floor(span / 7) * 5;
  for (let day = first + span - (span % 7); day < last; day += 1) {
    if (weekdayOfEpochDay(day) < SATURDAY) weekdays += 1;
  }
  return weekdays - weekdayHolidaysIn(calendar, first - 1, last - 1);
}
