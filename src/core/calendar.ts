/**
 * Business-day calendars. A calendar only answers "is this date a holiday?";
 * weekends (Saturday/Sunday) are always non-business days.
 */
import { type PlainDate, addDays, fromEpochDay, isoWeekday, toEpochDay } from './civil';
import { ComputeError } from './errors';

export interface BusinessCalendar {
  readonly id: string;
  readonly name: string;
  /** Name of the holiday observed on `date`, if any. */
  holidayName(date: PlainDate): string | undefined;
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
  const byYear = new Map<number, Map<number, string>>();
  return {
    id,
    name,
    holidayName(date) {
      let holidays = byYear.get(date.year);
      if (!holidays) {
        holidays = rules(date.year);
        byYear.set(date.year, holidays);
      }
      return holidays.get(toEpochDay(date));
    },
  };
}

const CALENDARS: ReadonlyMap<string, BusinessCalendar> = new Map(
  [
    { id: 'none', name: 'Weekends only', holidayName: () => undefined } satisfies BusinessCalendar,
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

/**
 * Steps `count` business days from `date` (negative steps backwards).
 * The start date itself is never counted, and a count of 0 returns it
 * unchanged even when it is not a business day.
 */
export function addBusinessDays(calendar: BusinessCalendar, date: PlainDate, count: number): PlainDate {
  const step = count < 0 ? -1 : 1;
  let current = date;
  for (let remaining = Math.abs(count); remaining > 0; ) {
    current = addDays(current, step);
    if (isBusinessDay(calendar, current)) remaining -= 1;
  }
  return current;
}

/** Business days in the half-open interval [start, end). Requires start <= end. */
export function countBusinessDays(calendar: BusinessCalendar, start: PlainDate, end: PlainDate): number {
  let count = 0;
  for (let day = toEpochDay(start), last = toEpochDay(end); day < last; day += 1) {
    if (isBusinessDay(calendar, fromEpochDay(day))) count += 1;
  }
  return count;
}
