/**
 * Structured events: one JSON log line each (Workers Logs indexes the fields),
 * plus a Workers Analytics Engine data point when a `METRICS` binding exists.
 * Fields must never contain secrets; callers pass key ids, not keys.
 */

export interface ObservabilityEnv {
  readonly METRICS?: AnalyticsEngineDataset;
}

export type EventFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

export function logEvent(env: ObservabilityEnv, event: string, fields: EventFields = {}, level: 'log' | 'warn' | 'error' = 'log'): void {
  console[level](JSON.stringify({ event, ...fields }));
  try {
    // Data point layout: index = event; blobs = event, key id, outcome/detail; double = value (default 1).
    env.METRICS?.writeDataPoint({
      indexes: [event],
      blobs: [event, String(fields.keyId ?? ''), String(fields.outcome ?? fields.detail ?? '')],
      doubles: [typeof fields.value === 'number' ? fields.value : 1],
    });
  } catch {
    // Metrics are best-effort and must never fail a request.
  }
}

/** Cloudflare's ray id when present, else a random id, for correlating logs with responses. */
export function requestId(request: Request): string {
  return request.headers.get('cf-ray') ?? crypto.randomUUID();
}
