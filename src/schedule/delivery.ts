/**
 * Webhook delivery: request construction, signing, and retry policy.
 * Free of Workers APIs so it can be unit tested with a fake `fetch`.
 */
import type { HostCheck } from './resolve';

export interface Job {
  readonly id: string;
  readonly url: string;
  readonly payload: unknown;
  /** When to fire, in seconds since the Unix epoch. */
  readonly fireAt: number;
  readonly createdAt: number;
  readonly status: 'scheduled' | 'delivered' | 'failed' | 'cancelled';
  readonly attempts: number;
  /** HTTP status or error text from the most recent attempt. */
  readonly lastResult: string | null;
  readonly completedAt: number | null;
  /** The tenant that owns the job (absent on jobs created before tenants existed). */
  readonly owner?: string;
}

export type DeliveryOutcome =
  | { readonly type: 'delivered'; readonly detail: string }
  /** `retryAfterSeconds` is the receiver's `Retry-After`, when it sent one. */
  | { readonly type: 'retry'; readonly detail: string; readonly retryAfterSeconds?: number }
  | { readonly type: 'failed'; readonly detail: string };

export const MAX_ATTEMPTS = 5;
export const DELIVERY_TIMEOUT_MS = 10_000;
/** Longest wait between attempts, including one a receiver asks for with `Retry-After`. */
export const MAX_RETRY_DELAY_SECONDS = 3600;
/** Retry delays vary by up to this fraction either way, so failed deliveries do not retry in lockstep. */
export const RETRY_JITTER = 0.2;

/** Seconds to wait before attempt n+1, indexed by completed attempts - 1. */
const RETRY_DELAYS = [30, 120, 600, 3600] as const;

export function retryDelaySeconds(completedAttempts: number): number | undefined {
  return completedAttempts >= MAX_ATTEMPTS ? undefined : RETRY_DELAYS[completedAttempts - 1];
}

/**
 * The actual wait before the next attempt: the base delay with jitter, or the
 * receiver's `Retry-After` if that is longer, capped at an hour.
 * `random` is in [0, 1), as from `Math.random`.
 */
export function nextRetryDelay(baseSeconds: number, retryAfterSeconds: number | undefined, random: number): number {
  const jittered = baseSeconds * (1 + RETRY_JITTER * (2 * random - 1));
  const wanted = Math.max(jittered, retryAfterSeconds ?? 0);
  return Math.max(1, Math.round(Math.min(wanted, MAX_RETRY_DELAY_SECONDS)));
}

/** Parses `Retry-After` (seconds or an HTTP date) into seconds from `now`. */
export function parseRetryAfter(value: string | null, nowSeconds: number): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil(date / 1000 - nowSeconds));
}

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * `v1=<hex>`: HMAC-SHA256 over `<timestamp>.<body>`. Receivers recompute it
 * with the shared secret and reject stale timestamps to prevent replays.
 */
export async function sign(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return `v1=${toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)))}`;
}

/**
 * The signature header value: one `v1=` entry per secret, comma-separated.
 * During a rotation both the current and the previous secret sign, so a
 * receiver that accepts any matching entry keeps working throughout.
 */
export async function signatureHeader(secrets: readonly string[], timestamp: number, body: string): Promise<string> {
  return (await Promise.all(secrets.map((secret) => sign(secret, timestamp, body)))).join(',');
}

export interface DeliveryDependencies {
  readonly fetch: typeof fetch;
  /** Current secret first; a previous secret, while rotating, second. */
  readonly signingSecrets: readonly string[];
  /** Current time in seconds since the Unix epoch. */
  readonly now: number;
  /** Optional pre-flight check of the target host (see `resolve.ts`). */
  readonly checkHost?: (host: string) => Promise<HostCheck>;
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** Makes one delivery attempt. Never throws; network failures become `retry`. */
export async function deliver(job: Job, attempt: number, deps: DeliveryDependencies): Promise<DeliveryOutcome> {
  if (deps.checkHost) {
    const check = await deps.checkHost(new URL(job.url).hostname);
    if (!check.ok) return { type: check.permanent ? 'failed' : 'retry', detail: check.reason };
  }

  const body = JSON.stringify({
    id: job.id,
    scheduledFor: new Date(job.fireAt * 1000).toISOString(),
    attempt,
    payload: job.payload,
  });

  let response: Response;
  try {
    response = await deps.fetch(job.url, {
      method: 'POST',
      body,
      // A redirect could lead somewhere `validateTarget` would have refused.
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'compute.date/1 (+https://compute.date)',
        'x-compute-date-id': job.id,
        'x-compute-date-attempt': String(attempt),
        'x-compute-date-timestamp': String(deps.now),
        'x-compute-date-signature': await signatureHeader(deps.signingSecrets, deps.now, body),
      },
    });
  } catch (error) {
    return { type: 'retry', detail: error instanceof Error ? `${error.name}: ${error.message}` : 'network error' };
  }

  await response.body?.cancel();
  const detail = `HTTP ${response.status}`;
  if (response.ok) return { type: 'delivered', detail };
  if (!isRetryableStatus(response.status)) return { type: 'failed', detail };
  const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'), deps.now);
  return retryAfterSeconds === undefined ? { type: 'retry', detail } : { type: 'retry', detail, retryAfterSeconds };
}
