/**
 * IANA time zone math built on `Intl.DateTimeFormat`, which every target
 * runtime (Workers, Node, browsers) ships with a full tz database.
 *
 * Intl is used for exactly one thing: the UTC offset of a zone at an instant.
 * All field arithmetic stays in `civil.ts`.
 */
import { type PlainDate, type PlainTime, joinLocalSeconds, splitLocalSeconds, SECONDS_PER_DAY } from './civil';
import { ComputeError } from './errors';

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Validates a zone name and returns its canonical spelling. */
export function canonicalZone(zone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    throw new ComputeError('zone', `unknown time zone "${zone}" (use an IANA name such as America/Phoenix)`);
  }
}

function formatterFor(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/** Seconds east of UTC for `zone` at the given instant. */
export function offsetSecondsAt(zone: string, epochSeconds: number): number {
  const fields: Record<string, number> = {};
  for (const part of formatterFor(zone).formatToParts(epochSeconds * 1000)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  const local = joinLocalSeconds(
    { year: fields.year ?? 0, month: fields.month ?? 0, day: fields.day ?? 0 },
    { hour: fields.hour ?? 0, minute: fields.minute ?? 0, second: fields.second ?? 0 },
  );
  return local - epochSeconds;
}

export interface LocalDateTime {
  readonly date: PlainDate;
  readonly time: PlainTime;
  readonly offsetSeconds: number;
}

export function toLocal(zone: string, epochSeconds: number): LocalDateTime {
  const offsetSeconds = offsetSecondsAt(zone, epochSeconds);
  return { ...splitLocalSeconds(epochSeconds + offsetSeconds), offsetSeconds };
}

/**
 * Resolves a wall-clock time in `zone` to an instant.
 *
 * Ambiguous and non-existent times follow Temporal's "compatible" rule:
 * a time repeated by a fall-back transition resolves to its first occurrence;
 * a time skipped by a spring-forward transition moves later by the gap.
 */
export function fromLocal(zone: string, date: PlainDate, time: PlainTime): number {
  const local = joinLocalSeconds(date, time);
  const before = offsetSecondsAt(zone, local - SECONDS_PER_DAY);
  const after = offsetSecondsAt(zone, local + SECONDS_PER_DAY);

  const candidates = [...new Set([before, after])]
    .map((offset) => local - offset)
    .filter((instant) => offsetSecondsAt(zone, instant) === local - instant);

  return candidates.length > 0 ? Math.min(...candidates) : local - before;
}

/** `+05:30`, `-07:00`, or `+00:00`; sub-minute historical offsets keep seconds. */
export function formatOffset(offsetSeconds: number): string {
  const sign = offsetSeconds < 0 ? '-' : '+';
  const abs = Math.abs(offsetSeconds);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const base = `${sign}${pad(Math.floor(abs / 3600))}:${pad(Math.floor((abs % 3600) / 60))}`;
  return abs % 60 === 0 ? base : `${base}:${pad(abs % 60)}`;
}
