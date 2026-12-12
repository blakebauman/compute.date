import type { ScheduledWebhook } from './schedule/object';
import type { RedundancyEnv } from './schedule/redundancy';

/** Bindings and secrets; see wrangler.jsonc and the README. */
export interface AppEnv extends RedundancyEnv {
  readonly SCHEDULES: DurableObjectNamespace<ScheduledWebhook>;
  /** Bearer token that authorizes scheduling. Scheduling is disabled when unset. */
  readonly SCHEDULER_TOKEN?: string;
  /** HMAC key used to sign webhook deliveries. Required for scheduling. */
  readonly SIGNING_SECRET?: string;
}
