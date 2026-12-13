/**
 * Evaluates a parsed expression against a clock, a default zone, and a
 * business calendar. Pure: the same inputs always give the same result.
 */
import { type BusinessCalendar, addBusinessDays, countBusinessDays, isBusinessDay } from './calendar';
import {
  type PlainDate,
  MAX_YEAR,
  MIDNIGHT,
  MIN_YEAR,
  SECONDS_PER_DAY,
  addDays,
  addMonths,
  assertInRange,
  calendarDiff,
  compareDates,
  dayOfYear,
  formatDate,
  formatTime,
  isoWeek,
  isoWeekday,
  splitLocalSeconds,
  toEpochDay,
} from './civil';
import { ComputeError } from './errors';
import type { Anchor, Expression, Offset, Point } from './parser';
import { formatOffset, fromLocal, toLocal } from './zone';

export interface EvaluationContext {
  /** Current time, in whole seconds since the Unix epoch. */
  readonly now: number;
  /** Canonical IANA zone used when a point has no `@zone`. */
  readonly zone: string;
  readonly calendar: BusinessCalendar;
  /** Canonical zone that date-time results are displayed in, if overridden. */
  readonly outputZone: string | undefined;
}

/** A calendar date, or an instant; both remember the zone they were read in. */
export type Value =
  | { readonly kind: 'date'; readonly date: PlainDate; readonly zone: string }
  | { readonly kind: 'dateTime'; readonly epochSeconds: number; readonly zone: string };

export interface DateResult {
  readonly kind: 'date';
  /** Canonical plain-text answer: the ISO 8601 date. */
  readonly value: string;
  readonly weekday: string;
  readonly isoWeek: string;
  readonly dayOfYear: number;
  readonly businessDay: boolean;
  readonly holiday: string | null;
  readonly calendar: string;
  readonly zone: string;
}

export interface DateTimeResult {
  readonly kind: 'dateTime';
  /** Canonical plain-text answer: local ISO 8601 date-time with UTC offset. */
  readonly value: string;
  readonly utc: string;
  readonly epochSeconds: number;
  readonly weekday: string;
  readonly offset: string;
  readonly zone: string;
}

export interface DurationResult {
  readonly kind: 'duration';
  /** Canonical plain-text answer: an ISO 8601 duration, negative if end < start. */
  readonly value: string;
  readonly start: string;
  readonly end: string;
  /**
   * `calendar`: both ends are dates; the value is years/months/days.
   * `exact`: an end has a time of day; the value is elapsed time (1D = 24h).
   */
  readonly basis: 'calendar' | 'exact';
  readonly totalDays: number;
  readonly totalSeconds: number;
  /** Business days in [start, end); null when the range is exact (has a time of day). */
  readonly businessDays: number | null;
  readonly calendar: string;
  readonly humanized: string;
}

export type Result = DateResult | DateTimeResult | DurationResult;

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const MAX_BUSINESS_DAY_STEPS = 100_000;

const MIN_EPOCH_SECONDS = toEpochDay({ year: MIN_YEAR, month: 1, day: 1 }) * SECONDS_PER_DAY;
const MAX_EPOCH_SECONDS = (toEpochDay({ year: MAX_YEAR, month: 12, day: 31 }) + 1) * SECONDS_PER_DAY - 1;
// Zone offsets never exceed a day, so instants within a day of the supported
// years can still be shown inside them in some zone. Whether the shown date is
// in range is checked when it is displayed (see `describeValue`).
const EPOCH_SLACK = SECONDS_PER_DAY;

function instant(epochSeconds: number, zone: string): Value {
  if (epochSeconds < MIN_EPOCH_SECONDS - EPOCH_SLACK || epochSeconds > MAX_EPOCH_SECONDS + EPOCH_SLACK) {
    throw new ComputeError('range', `result is outside the supported years ${MIN_YEAR}-${MAX_YEAR}`);
  }
  return { kind: 'dateTime', epochSeconds, zone };
}

/** The instant a value denotes; a date means midnight at the start of that day. */
export function toEpochSeconds(value: Value): number {
  return value.kind === 'dateTime' ? value.epochSeconds : fromLocal(value.zone, value.date, MIDNIGHT);
}

function weekdayOffset(relation: 'next' | 'last' | 'this', today: number, target: number): number {
  switch (relation) {
    case 'next':
      return (target - today + 7) % 7 || 7;
    case 'last':
      return -((today - target + 7) % 7 || 7);
    case 'this':
      return target - today;
  }
}

function evaluateAnchor(anchor: Anchor, zone: string, now: number): Value {
  switch (anchor.type) {
    case 'now':
      return instant(now, zone);
    case 'relativeDay':
      return { kind: 'date', date: addDays(toLocal(zone, now).date, anchor.days), zone };
    case 'weekday': {
      const today = toLocal(zone, now).date;
      return { kind: 'date', date: addDays(today, weekdayOffset(anchor.relation, isoWeekday(today), anchor.weekday)), zone };
    }
    case 'date':
      return { kind: 'date', date: anchor.date, zone };
    case 'dateTime': {
      if (anchor.offsetSeconds === undefined) return instant(fromLocal(zone, anchor.date, anchor.time), zone);
      const local = toEpochDay(anchor.date) * SECONDS_PER_DAY;
      const seconds = anchor.time.hour * 3600 + anchor.time.minute * 60 + anchor.time.second;
      return instant(local + seconds - anchor.offsetSeconds, zone);
    }
  }
}

/** Applies a calendar-field change, keeping the wall-clock time of an instant. */
function shiftDate(value: Value, change: (date: PlainDate) => PlainDate): Value {
  if (value.kind === 'date') return { ...value, date: change(value.date) };
  const local = toLocal(value.zone, value.epochSeconds);
  return instant(fromLocal(value.zone, change(local.date), local.time), value.zone);
}

function applyOffset(value: Value, { amount, unit }: Offset, calendar: BusinessCalendar): Value {
  switch (unit) {
    case 'y':
      return shiftDate(value, (date) => addMonths(date, amount * 12));
    case 'mo':
      return shiftDate(value, (date) => addMonths(date, amount));
    case 'w':
      return shiftDate(value, (date) => addDays(date, amount * 7));
    case 'd':
      return shiftDate(value, (date) => addDays(date, amount));
    case 'bd':
      if (Math.abs(amount) > MAX_BUSINESS_DAY_STEPS) {
        throw new ComputeError('range', `business-day offsets are limited to ${MAX_BUSINESS_DAY_STEPS}`);
      }
      return shiftDate(value, (date) => addBusinessDays(calendar, date, amount));
    case 'h':
      return instant(toEpochSeconds(value) + amount * 3600, value.zone);
    case 'm':
      return instant(toEpochSeconds(value) + amount * 60, value.zone);
    case 's':
      return instant(toEpochSeconds(value) + amount, value.zone);
  }
}

export function evaluatePoint(point: Point, context: EvaluationContext): Value {
  const zone = point.zone ?? context.zone;
  return point.offsets.reduce<Value>(
    (value, offset) => applyOffset(value, offset, context.calendar),
    evaluateAnchor(point.anchor, zone, context.now),
  );
}

function formatLocal(epochSeconds: number, zone: string): { text: string; date: PlainDate; offset: string } {
  const local = toLocal(zone, epochSeconds);
  const offset = formatOffset(local.offsetSeconds);
  return { text: `${formatDate(local.date)}T${formatTime(local.time)}${offset}`, date: local.date, offset };
}

function formatUtc(epochSeconds: number): string {
  const { date, time } = splitLocalSeconds(epochSeconds);
  return `${formatDate(date)}T${formatTime(time)}Z`;
}

const weekdayName = (date: PlainDate): string => WEEKDAY_NAMES[isoWeekday(date) - 1] ?? '';

function describeValue(value: Value, context: EvaluationContext): DateResult | DateTimeResult {
  if (value.kind === 'date') {
    const week = isoWeek(value.date);
    return {
      kind: 'date',
      value: formatDate(value.date),
      weekday: weekdayName(value.date),
      isoWeek: `${String(week.year).padStart(4, '0')}-W${String(week.week).padStart(2, '0')}-${isoWeekday(value.date)}`,
      dayOfYear: dayOfYear(value.date),
      businessDay: isBusinessDay(context.calendar, value.date),
      holiday: context.calendar.holidayName(value.date) ?? null,
      calendar: context.calendar.id,
      zone: value.zone,
    };
  }
  const zone = context.outputZone ?? value.zone;
  const local = formatLocal(value.epochSeconds, zone);
  assertInRange(local.date);
  return {
    kind: 'dateTime',
    value: local.text,
    utc: formatUtc(value.epochSeconds),
    epochSeconds: value.epochSeconds,
    weekday: weekdayName(local.date),
    offset: local.offset,
    zone,
  };
}

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`;

function isoDuration(parts: ReadonlyArray<readonly [number, string]>, timeFrom: number, negative: boolean): string {
  let text = '';
  parts.forEach(([amount, designator], index) => {
    if (amount === 0) return;
    if (index >= timeFrom && !text.includes('T')) text += 'T';
    text += `${amount}${designator}`;
  });
  if (text === '') text = timeFrom === parts.length ? '0D' : 'T0S';
  return `${negative ? '-' : ''}P${text}`;
}

function humanize(parts: ReadonlyArray<readonly [number, string]>, negative: boolean): string {
  const text = parts
    .filter(([amount]) => amount !== 0)
    .map(([amount, unit]) => plural(amount, unit))
    .join(', ');
  if (text === '') return 'no time at all';
  return negative ? `${text} earlier` : text;
}

function describeRange(start: Value, end: Value, context: EvaluationContext): DurationResult {
  const describe = (value: Value): string => describeValue(value, context).value;
  const shared = { kind: 'duration', start: describe(start), end: describe(end), calendar: context.calendar.id } as const;

  // Calendar arithmetic only makes sense when both dates are read in one zone;
  // otherwise they are different instants and the exact elapsed time is used.
  if (start.kind === 'date' && end.kind === 'date' && start.zone === end.zone) {
    const negative = compareDates(start.date, end.date) > 0;
    const [from, to] = negative ? [end.date, start.date] : [start.date, end.date];
    const diff = calendarDiff(from, to);
    const span = toEpochDay(to) - toEpochDay(from);
    const sign = negative ? -1 : 1;
    const business = countBusinessDays(context.calendar, from, to);
    return {
      ...shared,
      value: isoDuration([[diff.years, 'Y'], [diff.months, 'M'], [diff.days, 'D']], 3, negative),
      basis: 'calendar',
      totalDays: sign * span,
      totalSeconds: sign * span * SECONDS_PER_DAY,
      businessDays: sign * business,
      humanized: humanize([[diff.years, 'year'], [diff.months, 'month'], [diff.days, 'day']], negative),
    };
  }

  const seconds = toEpochSeconds(end) - toEpochSeconds(start);
  const negative = seconds < 0;
  const abs = Math.abs(seconds);
  const days = Math.floor(abs / SECONDS_PER_DAY);
  const hours = Math.floor((abs % SECONDS_PER_DAY) / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const rest = abs % 60;
  return {
    ...shared,
    value: isoDuration([[days, 'D'], [hours, 'H'], [minutes, 'M'], [rest, 'S']], 1, negative),
    basis: 'exact',
    totalDays: seconds / SECONDS_PER_DAY,
    totalSeconds: seconds,
    businessDays: null,
    humanized: humanize([[days, 'day'], [hours, 'hour'], [minutes, 'minute'], [rest, 'second']], negative),
  };
}

export function evaluate(expression: Expression, context: EvaluationContext): Result {
  if (expression.type === 'point') return describeValue(evaluatePoint(expression.point, context), context);
  return describeRange(evaluatePoint(expression.start, context), evaluatePoint(expression.end, context), context);
}
