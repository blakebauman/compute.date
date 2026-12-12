/**
 * Webhook delivery: request construction, signing, and retry policy.
 * Free of Workers APIs so it can be unit tested with a fake `fetch`.
 */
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
}

export type DeliveryOutcome =
  | { readonly type: 'delivered'; readonly detail: string }
  | { readonly type: 'retry'; readonly detail: string }
  | { readonly type: 'failed'; readonly detail: string };

export const MAX_ATTEMPTS = 5;
export const DELIVERY_TIMEOUT_MS = 10_000;

/** Seconds to wait before attempt n+1, indexed by completed attempts - 1. */
const RETRY_DELAYS = [30, 120, 600, 3600] as const;

export function retryDelaySeconds(completedAttempts: number): number | undefined {
  return completedAttempts >= MAX_ATTEMPTS ? undefined : RETRY_DELAYS[completedAttempts - 1];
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

export interface DeliveryDependencies {
  readonly fetch: typeof fetch;
  readonly signingSecret: string;
  /** Current time in seconds since the Unix epoch. */
  readonly now: number;
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** Makes one delivery attempt. Never throws; network failures become `retry`. */
export async function deliver(job: Job, attempt: number, deps: DeliveryDependencies): Promise<DeliveryOutcome> {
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
        'x-compute-date-signature': await sign(deps.signingSecret, deps.now, body),
      },
    });
  } catch (error) {
    return { type: 'retry', detail: error instanceof Error ? `${error.name}: ${error.message}` : 'network error' };
  }

  await response.body?.cancel();
  const detail = `HTTP ${response.status}`;
  if (response.ok) return { type: 'delivered', detail };
  return { type: isRetryableStatus(response.status) ? 'retry' : 'failed', detail };
}
