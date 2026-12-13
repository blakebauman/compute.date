import type { ObservabilityEnv } from './observability';
import type { KeyEnv } from './schedule/auth';
import type { ScheduledWebhook } from './schedule/object';
import type { ScheduleQuota } from './schedule/quota';
import type { RedundancyEnv } from './schedule/redundancy';

/** Bindings, variables, and secrets; see wrangler.jsonc and the README. */
export interface AppEnv extends KeyEnv, RedundancyEnv, ObservabilityEnv {
  readonly SCHEDULES: DurableObjectNamespace<ScheduledWebhook>;
  readonly QUOTAS: DurableObjectNamespace<ScheduleQuota>;
  /** HMAC key used to sign webhook deliveries. Required for scheduling. */
  readonly SIGNING_SECRET?: string;
  /** The previous signing key while rotating; deliveries carry a signature from each. */
  readonly SIGNING_SECRET_PREVIOUS?: string;
  /** Pending schedules allowed per API key; "0" turns the cap off. Defaults to 1000. */
  readonly MAX_PENDING_SCHEDULES?: string;
  /** Per-client-IP limiter for the public URL API and unauthenticated MCP. Skipped when unbound. */
  readonly RATE_LIMIT_PUBLIC?: RateLimit;
  /** Per-API-key limiter for scheduling. Skipped when unbound. */
  readonly RATE_LIMIT_SCHEDULER?: RateLimit;
  /** Comma-separated origins allowed to call /mcp from a browser. Unset allows any origin. */
  readonly MCP_ALLOWED_ORIGINS?: string;
  /** "off" skips the delivery-time DNS check of webhook hosts. On by default. */
  readonly WEBHOOK_DNS_CHECK?: string;
}
