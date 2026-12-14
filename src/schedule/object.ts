/**
 * One Durable Object per scheduled webhook. The object's alarm is the timer;
 * its storage is the record. Delivery is at-least-once: a receiver that must
 * not act twice should deduplicate on the `x-compute-date-id` header.
 */
import { DurableObject } from 'cloudflare:workers';
import type { AppEnv } from '../env';
import { logEvent } from '../observability';
import { type Job, deliver, nextRetryDelay, retryDelaySeconds } from './delivery';
import { forgetJob, mirrorJob, scheduleIndex } from './redundancy';
import { checkPublicHost } from './resolve';

const JOB_KEY = 'job';
/** Finished records stay readable this long, then the object erases itself. */
const RETENTION_SECONDS = 7 * 24 * 3600;
/** Delay before re-running an alarm whose handler threw unexpectedly. */
const ALARM_ERROR_RETRY_SECONDS = 60;

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export interface NewJob extends Pick<Job, 'id' | 'url' | 'payload' | 'fireAt'> {
  readonly owner: string;
  /** Hash of url and payload, to tell an idempotent retry from a conflicting reuse of its key. */
  readonly fingerprint: string;
}

/** Stored form: the public job plus the request fingerprint. */
type StoredJob = Job & { readonly fingerprint?: string };

export type CreateOutcome =
  | { readonly created: true; readonly job: Job }
  /** The object already held a job (an idempotency key was reused). */
  | { readonly created: false; readonly job: Job; readonly sameRequest: boolean };

const publicView = ({ fingerprint: _fingerprint, ...job }: StoredJob): Job => job;

export class ScheduledWebhook extends DurableObject<AppEnv> {
  async create(input: NewJob): Promise<CreateOutcome> {
    const existing = await this.ctx.storage.get<StoredJob>(JOB_KEY);
    if (existing) {
      const sameRequest = existing.fingerprint === input.fingerprint && existing.owner === input.owner;
      return { created: false, job: publicView(existing), sameRequest };
    }
    const job: StoredJob = {
      ...input,
      createdAt: nowSeconds(),
      status: 'scheduled',
      attempts: 0,
      lastResult: null,
      completedAt: null,
    };
    await this.ctx.storage.put(JOB_KEY, job);
    await this.ctx.storage.setAlarm(job.fireAt * 1000);
    await this.mirror(job, job.fireAt);
    return { created: true, job: publicView(job) };
  }

  async read(): Promise<Job | undefined> {
    const job = await this.ctx.storage.get<StoredJob>(JOB_KEY);
    return job && publicView(job);
  }

  private stored(): Promise<StoredJob | undefined> {
    return this.ctx.storage.get<StoredJob>(JOB_KEY);
  }

  /** Cancels a pending job. Finished jobs are returned unchanged. */
  async cancel(): Promise<Job | undefined> {
    const job = await this.stored();
    if (!job || job.status !== 'scheduled') return job && publicView(job);
    return publicView(await this.finish(job, 'cancelled', job.lastResult));
  }

  /**
   * Watchdog hook: re-arms a pending job that has no alarm set, and repairs
   * its index row when a best-effort mirror write was missed. Returns true
   * when it re-armed. (`getAlarm` reads null while the alarm handler runs,
   * but that handler always sets the next alarm itself before it returns.)
   */
  async ensureArmed(): Promise<boolean> {
    const job = await this.read();
    if (!job) {
      const index = scheduleIndex(this.env);
      if (index) await forgetJob(index, this.ctx.id.toString());
      return false;
    }
    if (job.status !== 'scheduled') {
      await this.mirror(job, null);
      return false;
    }
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm !== null) {
      await this.mirror(job, Math.floor(alarm / 1000));
      return false;
    }
    await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  override async alarm(): Promise<void> {
    try {
      await this.runAlarm();
    } catch (error) {
      // The platform retries a throwing alarm only a few times, then never
      // again. Re-arm so a transient failure cannot strand the job; if this
      // write fails too, rethrowing hands the problem to the platform retry.
      logEvent(this.env, 'alarm_error', { id: this.ctx.id.toString(), detail: String(error) }, 'error');
      await this.ctx.storage.setAlarm((nowSeconds() + ALARM_ERROR_RETRY_SECONDS) * 1000);
    }
  }

  private async runAlarm(): Promise<void> {
    const job = await this.stored();
    if (!job) return;
    if (job.status !== 'scheduled') {
      // The retention alarm: the record has been readable long enough.
      await this.ctx.storage.deleteAll();
      const index = scheduleIndex(this.env);
      if (index) await forgetJob(index, job.id);
      return;
    }

    const signingSecret = this.env.SIGNING_SECRET;
    if (!signingSecret) {
      await this.finish(job, 'failed', 'SIGNING_SECRET is not configured');
      return;
    }

    const signingSecrets = [signingSecret, this.env.SIGNING_SECRET_PREVIOUS].filter((secret): secret is string => !!secret);
    const dnsCheck = this.env.WEBHOOK_DNS_CHECK?.toLowerCase() !== 'off';
    const attempts = job.attempts + 1;
    const outcome = await deliver(job, attempts, {
      fetch,
      signingSecrets,
      now: nowSeconds(),
      ...(dnsCheck ? { checkHost: (host: string) => checkPublicHost(host, fetch) } : {}),
    });
    logEvent(this.env, 'delivery_attempt', {
      id: job.id,
      tenant: job.owner,
      attempt: attempts,
      outcome: outcome.type,
      detail: outcome.detail,
    });

    // `fetch` opens the input gate, so `cancel()` may have run while the
    // delivery was in flight. Re-read so a cancellation is never overwritten
    // (and the job never re-armed); just record the attempt that was made.
    const current = await this.stored();
    if (!current || current.status !== 'scheduled') {
      if (current) await this.ctx.storage.put(JOB_KEY, { ...current, attempts, lastResult: outcome.detail });
      return;
    }

    const attempted: StoredJob = { ...job, attempts, lastResult: outcome.detail };

    if (outcome.type === 'delivered') {
      await this.finish(attempted, 'delivered', outcome.detail);
      return;
    }
    const base = outcome.type === 'retry' ? retryDelaySeconds(attempts) : undefined;
    if (base === undefined) {
      await this.finish(attempted, 'failed', outcome.detail);
      return;
    }
    const retryAfter = outcome.type === 'retry' ? outcome.retryAfterSeconds : undefined;
    const retryAt = nowSeconds() + nextRetryDelay(base, retryAfter, Math.random());
    await this.ctx.storage.put(JOB_KEY, attempted);
    await this.ctx.storage.setAlarm(retryAt * 1000);
    await this.mirror(attempted, retryAt);
  }

  private async finish(
    job: StoredJob,
    status: 'delivered' | 'failed' | 'cancelled',
    lastResult: string | null,
  ): Promise<StoredJob> {
    const completedAt = nowSeconds();
    const finished: StoredJob = { ...job, status, lastResult, completedAt };
    await this.ctx.storage.put(JOB_KEY, finished);
    await this.ctx.storage.setAlarm((completedAt + RETENTION_SECONDS) * 1000);
    await this.mirror(finished, null);
    await this.releaseQuota(finished);
    if (status !== 'cancelled') logEvent(this.env, `schedule_${status}`, { id: job.id, tenant: job.owner, detail: lastResult });
    return finished;
  }

  /** Frees the owner's pending-schedule slot. Best effort: reservations also expire on their own. */
  private async releaseQuota(job: Job): Promise<void> {
    if (!job.owner) return;
    try {
      await this.env.QUOTAS.getByName(job.owner).release(job.id);
    } catch (error) {
      logEvent(this.env, 'quota_release_failed', { id: job.id, tenant: job.owner, detail: String(error) }, 'warn');
    }
  }

  /** Best-effort copy to the schedule index; a no-op unless redundancy is on. */
  private async mirror(job: Job, nextAlarmAt: number | null): Promise<void> {
    const index = scheduleIndex(this.env);
    if (index) await mirrorJob(index, job, nextAlarmAt, nowSeconds());
  }
}
