/**
 * Parser for the compute.date expression grammar (see GRAMMAR.md).
 *
 *   expression := point | point ".." point
 *   point      := anchor (offset | zone)*        -- at most one zone
 *   anchor     := "now" | "today" | "tomorrow" | "yesterday"
 *               | ("next" | "last" | "this") "-" weekday
 *               | YYYY-MM-DD
 *               | YYYY-MM-DD "T" HH:MM[:SS] [ "Z" | ±HH:MM ]
 *   offset     := ("+" | "-") integer unit
 *   unit       := "y" | "mo" | "w" | "d" | "bd" | "h" | "m" | "s"
 *   zone       := "@" IANA-name
 */
import { type PlainDate, type PlainTime, MAX_YEAR, MIN_YEAR, isValidDate } from './civil';
import { ComputeError } from './errors';
import { canonicalZone } from './zone';

export type Unit = 'y' | 'mo' | 'w' | 'd' | 'bd' | 'h' | 'm' | 's';
export type WeekdayRelation = 'next' | 'last' | 'this';

export type Anchor =
  | { readonly type: 'now' }
  | { readonly type: 'relativeDay'; readonly days: -1 | 0 | 1 }
  | { readonly type: 'weekday'; readonly relation: WeekdayRelation; readonly weekday: number }
  | { readonly type: 'date'; readonly date: PlainDate }
  | {
      readonly type: 'dateTime';
      readonly date: PlainDate;
      readonly time: PlainTime;
      /** Explicit UTC offset in seconds, when the literal carried one. */
      readonly offsetSeconds: number | undefined;
    };

export interface Offset {
  readonly amount: number; // signed
  readonly unit: Unit;
}

export interface Point {
  readonly anchor: Anchor;
  readonly offsets: readonly Offset[];
  /** Canonical IANA zone name, when the point carried an `@zone`. */
  readonly zone: string | undefined;
}

export type Expression =
  | { readonly type: 'point'; readonly point: Point }
  | { readonly type: 'range'; readonly start: Point; readonly end: Point };

export const MAX_EXPRESSION_LENGTH = 200;

/** Removes whitespace, so `today + 90d` and `today+90d` are the same expression. */
export const normalize = (input: string): string => input.replace(/\s+/g, '');

const RELATIVE_DAYS: Readonly<Record<string, -1 | 0 | 1>> = { yesterday: -1, today: 0, tomorrow: 1 };

const WEEKDAYS: Readonly<Record<string, number>> = {
  mon: 1, monday: 1,
  tue: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
  sun: 7, sunday: 7,
};

// Sticky patterns: each is anchored at the scanner position via `lastIndex`.
const KEYWORD = /(now|today|tomorrow|yesterday)(?![a-z])/iy;
const WEEKDAY = /(next|last|this)-([a-z]+)/iy;
const DATE_TIME = /(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?)?/iy;
const OFFSET = /([+-])(\d{1,7})(mo|bd|y|w|d|h|m|s)(?![a-z])/iy;
const OFFSET_AHEAD = String.raw`[+-]\d+(?:mo|bd|y|w|d|h|m|s)(?![a-z])`;
// A "+" or "-" continues the zone name (Etc/GMT+5, America/Port-au-Prince)
// unless it starts an offset term, so `@America/New_York+1h` reads as expected.
const ZONE = new RegExp(String.raw`@([A-Za-z][A-Za-z0-9_/]*(?:(?!${OFFSET_AHEAD})[+-][A-Za-z0-9_/]+)*)`, 'iy');
const RANGE = /\.\./y;

class Scanner {
  readonly input: string;
  position = 0;

  constructor(input: string) {
    this.input = input;
  }

  match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.position;
    const result = pattern.exec(this.input);
    if (result) this.position = pattern.lastIndex;
    return result;
  }

  get done(): boolean {
    return this.position >= this.input.length;
  }

  fail(message: string, position = this.position): never {
    throw new ComputeError('syntax', message, position);
  }
}

function parseAnchor(scanner: Scanner): Anchor {
  const start = scanner.position;

  const keyword = scanner.match(KEYWORD);
  if (keyword) {
    const word = (keyword[1] ?? '').toLowerCase();
    return word === 'now' ? { type: 'now' } : { type: 'relativeDay', days: RELATIVE_DAYS[word] ?? 0 };
  }

  const weekday = scanner.match(WEEKDAY);
  if (weekday) {
    const day = WEEKDAYS[(weekday[2] ?? '').toLowerCase()];
    if (day === undefined) scanner.fail(`"${weekday[2]}" is not a weekday`, start + (weekday[1]?.length ?? 0) + 1);
    return { type: 'weekday', relation: (weekday[1] ?? '').toLowerCase() as WeekdayRelation, weekday: day };
  }

  const literal = scanner.match(DATE_TIME);
  if (literal) {
    const [, year, month, day, hour, minute, second, offset] = literal;
    const date: PlainDate = { year: Number(year), month: Number(month), day: Number(day) };
    if (!isValidDate(date)) scanner.fail(`${literal[0].slice(0, 10)} is not a real calendar date`, start);
    if (date.year < MIN_YEAR || date.year > MAX_YEAR) {
      scanner.fail(`year must be between ${MIN_YEAR} and ${MAX_YEAR}`, start);
    }
    if (hour === undefined) return { type: 'date', date };

    const time: PlainTime = { hour: Number(hour), minute: Number(minute), second: Number(second ?? 0) };
    if (time.hour > 23 || time.minute > 59 || time.second > 59) {
      scanner.fail(`${literal[0].slice(11)} is not a valid time of day`, start + 11);
    }
    return { type: 'dateTime', date, time, offsetSeconds: parseUtcOffset(scanner, offset) };
  }

  return scanner.fail(
    'expected a date: now, today, tomorrow, yesterday, next-<weekday>, YYYY-MM-DD, or YYYY-MM-DDTHH:MM',
  );
}

function parseUtcOffset(scanner: Scanner, text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (text.toUpperCase() === 'Z') return 0;
  const hours = Number(text.slice(1, 3));
  const minutes = Number(text.slice(4, 6));
  if (hours > 23 || minutes > 59) scanner.fail(`${text} is not a valid UTC offset`, scanner.position - text.length);
  return (text.startsWith('-') ? -1 : 1) * (hours * 3600 + minutes * 60);
}

function parseZone(scanner: Scanner): string {
  const start = scanner.position;
  const match = scanner.match(ZONE);
  if (!match?.[1]) return scanner.fail('expected a time zone name after "@", such as @America/Phoenix');
  try {
    return canonicalZone(match[1]);
  } catch (error) {
    return scanner.fail(error instanceof Error ? error.message : 'unknown time zone', start + 1);
  }
}

function parsePoint(scanner: Scanner): Point {
  const anchor = parseAnchor(scanner);
  const offsets: Offset[] = [];
  let zone: string | undefined;

  for (;;) {
    const next = scanner.input[scanner.position];
    if (next === '@') {
      if (zone !== undefined) scanner.fail('a date can name only one time zone');
      zone = parseZone(scanner);
    } else if (next === '+' || next === '-') {
      const offset = scanner.match(OFFSET);
      if (!offset) {
        return scanner.fail('expected an offset such as +90d or -2w (units: y, mo, w, d, bd, h, m, s)');
      }
      const amount = Number(offset[2]);
      offsets.push({ amount: offset[1] === '-' ? -amount : amount, unit: (offset[3] ?? '').toLowerCase() as Unit });
    } else {
      return { anchor, offsets, zone };
    }
  }
}

/** Parses an expression. Whitespace is not part of the grammar; see `normalize`. */
export function parse(input: string): Expression {
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new ComputeError('syntax', `expression is longer than ${MAX_EXPRESSION_LENGTH} characters`);
  }
  const scanner = new Scanner(input);
  if (scanner.done) scanner.fail('expression is empty');

  const start = parsePoint(scanner);
  let expression: Expression = { type: 'point', point: start };
  if (scanner.match(RANGE)) {
    expression = { type: 'range', start, end: parsePoint(scanner) };
  }
  if (!scanner.done) scanner.fail('unexpected input');
  return expression;
}

const isRelativeAnchor = (anchor: Anchor): boolean => anchor.type !== 'date' && anchor.type !== 'dateTime';

/** True when the result depends on the current time, so it must not be cached. */
export function isRelative(expression: Expression): boolean {
  return expression.type === 'point'
    ? isRelativeAnchor(expression.point.anchor)
    : isRelativeAnchor(expression.start.anchor) || isRelativeAnchor(expression.end.anchor);
}
