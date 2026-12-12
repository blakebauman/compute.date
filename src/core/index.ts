/**
 * Public entry point of the date engine. No runtime dependencies; runs
 * anywhere `Intl.DateTimeFormat` has a tz database.
 */
import { CALENDAR_IDS, DEFAULT_CALENDAR, getCalendar } from './calendar';
import { ComputeError } from './errors';
import { type EvaluationContext, type Result, evaluate, evaluatePoint, toEpochSeconds } from './evaluate';
import { isRelative, normalize, parse } from './parser';
import { canonicalZone } from './zone';

export { CALENDAR_IDS, ComputeError, DEFAULT_CALENDAR, normalize };
export type { DateResult, DateTimeResult, DurationResult, Result } from './evaluate';

export const DEFAULT_ZONE = 'UTC';

export interface ComputeOptions {
  /** Clock override in whole seconds since the Unix epoch. Defaults to the system clock. */
  readonly now?: number | undefined;
  /** Zone for points without an `@zone` suffix. Defaults to UTC. */
  readonly zone?: string | undefined;
  /** Business-day calendar id. Defaults to `none` (weekends only). */
  readonly calendar?: string | undefined;
  /** Display zone for date-time results. */
  readonly outputZone?: string | undefined;
}

export type Computation = Result & {
  /** The expression with whitespace removed; error positions index into this. */
  readonly expression: string;
  /** True when the answer depends on the current time. */
  readonly relativeToNow: boolean;
};

export const currentEpochSeconds = (): number => Math.floor(Date.now() / 1000);

function contextFrom(options: ComputeOptions): EvaluationContext {
  return {
    now: options.now ?? currentEpochSeconds(),
    zone: canonicalZone(options.zone ?? DEFAULT_ZONE),
    calendar: getCalendar(options.calendar ?? DEFAULT_CALENDAR),
    outputZone: options.outputZone === undefined ? undefined : canonicalZone(options.outputZone),
  };
}

/** Parses and evaluates an expression. Throws `ComputeError` on bad input. */
export function compute(expression: string, options: ComputeOptions = {}): Computation {
  const normalized = normalize(expression);
  const parsed = parse(normalized);
  const result = evaluate(parsed, contextFrom(options));
  return { expression: normalized, relativeToNow: isRelative(parsed), ...result };
}

/**
 * Evaluates an expression that must name a single moment and returns it in
 * seconds since the Unix epoch. A bare date means midnight in its zone.
 */
export function resolveInstant(expression: string, options: ComputeOptions = {}): number {
  const parsed = parse(normalize(expression));
  if (parsed.type === 'range') {
    throw new ComputeError('syntax', 'expected a single date or time, not a range');
  }
  return toEpochSeconds(evaluatePoint(parsed.point, contextFrom(options)));
}
