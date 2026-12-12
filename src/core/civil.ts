/**
 * Proleptic-Gregorian calendar arithmetic on plain integers.
 *
 * Nothing here touches `Date`: epoch days come from Howard Hinnant's
 * `days_from_civil` / `civil_from_days` algorithms, so results are exact and
 * independent of the host time zone.
 */
import { ComputeError } from './errors';

export interface PlainDate {
  readonly year: number;
  readonly month: number; // 1-12
  readonly day: number; // 1-31
}

export interface PlainTime {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** First full year of the Gregorian calendar; earlier dates are ambiguous. */
export const MIN_YEAR = 1583;
export const MAX_YEAR = 9999;

export const SECONDS_PER_DAY = 86_400;
export const MIDNIGHT: PlainTime = { hour: 0, minute: 0, second: 0 };

const DAYS_BEFORE_MONTH = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334] as const;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

export function isValidDate({ year, month, day }: PlainDate): boolean {
  return (
    Number.isInteger(year) &&
    Number.isInteger(month) &&
    Number.isInteger(day) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

/** Throws when a computed date leaves the supported range. */
export function assertInRange(date: PlainDate): PlainDate {
  if (date.year < MIN_YEAR || date.year > MAX_YEAR) {
    throw new ComputeError('range', `result is outside the supported years ${MIN_YEAR}-${MAX_YEAR}`);
  }
  return date;
}

/** Days since 1970-01-01. */
export function toEpochDay({ year, month, day }: PlainDate): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

export function fromEpochDay(epochDay: number): PlainDate {
  const z = epochDay + 719_468;
  const era = Math.floor(z / 146_097);
  const dayOfEra = z - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const mp = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

export function addDays(date: PlainDate, days: number): PlainDate {
  return assertInRange(fromEpochDay(toEpochDay(date) + days));
}

/**
 * Adds calendar months. A day that does not exist in the target month is
 * clamped to that month's last day (Jan 31 + 1mo = Feb 28/29).
 */
export function addMonths(date: PlainDate, months: number): PlainDate {
  const total = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return assertInRange({ year, month, day: Math.min(date.day, daysInMonth(year, month)) });
}

export function compareDates(a: PlainDate, b: PlainDate): number {
  return toEpochDay(a) - toEpochDay(b);
}

/** ISO weekday: Monday = 1 ... Sunday = 7. */
export function isoWeekday(date: PlainDate): number {
  // 1970-01-01 was a Thursday (4).
  return ((((toEpochDay(date) + 3) % 7) + 7) % 7) + 1;
}

export function dayOfYear({ year, month, day }: PlainDate): number {
  const before = DAYS_BEFORE_MONTH[month - 1] ?? 0;
  return before + day + (month > 2 && isLeapYear(year) ? 1 : 0);
}

/** ISO 8601 week-numbering year and week. */
export function isoWeek(date: PlainDate): { year: number; week: number } {
  // The week belongs to the year that contains its Thursday.
  const thursday = fromEpochDay(toEpochDay(date) + (4 - isoWeekday(date)));
  return { year: thursday.year, week: Math.floor((dayOfYear(thursday) - 1) / 7) + 1 };
}

export interface CalendarDiff {
  readonly years: number;
  readonly months: number;
  readonly days: number;
}

/**
 * Calendar difference from `start` to `end`, largest units first.
 * Requires `start <= end`. Satisfies: start + years + months + days = end,
 * with months added before days and month-end clamping as in `addMonths`.
 */
export function calendarDiff(start: PlainDate, end: PlainDate): CalendarDiff {
  let months = (end.year - start.year) * 12 + (end.month - start.month);
  if (compareDates(addMonths(start, months), end) > 0) months -= 1;
  const days = toEpochDay(end) - toEpochDay(addMonths(start, months));
  return { years: Math.trunc(months / 12), months: months % 12, days };
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

export function formatDate({ year, month, day }: PlainDate): string {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

export function formatTime({ hour, minute, second }: PlainTime): string {
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

export function secondsOfDay({ hour, minute, second }: PlainTime): number {
  return hour * 3600 + minute * 60 + second;
}

/** Splits seconds-since-epoch of a wall clock into its date and time. */
export function splitLocalSeconds(localSeconds: number): { date: PlainDate; time: PlainTime } {
  const epochDay = Math.floor(localSeconds / SECONDS_PER_DAY);
  const rest = localSeconds - epochDay * SECONDS_PER_DAY;
  return {
    date: fromEpochDay(epochDay),
    time: { hour: Math.floor(rest / 3600), minute: Math.floor((rest % 3600) / 60), second: rest % 60 },
  };
}

export function joinLocalSeconds(date: PlainDate, time: PlainTime): number {
  return toEpochDay(date) * SECONDS_PER_DAY + secondsOfDay(time);
}
