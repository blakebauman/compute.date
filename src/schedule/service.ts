/** Scheduling operations shared by the REST API and the MCP tools. */
import { currentEpochSeconds, resolveInstant } from '../core';
import type { AppEnv } from '../env';
import { logEvent } from '../observability';
import type { Principal } from './auth';
import type { Job } from './delivery';
import type { CreateOutcome, ScheduledWebhook } from './object';
import { overdueScheduleIds, scheduleIndex } from './redundancy';
import { ScheduleError, validateTarget } from './target';

export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_HORIZON_SECONDS = 366 * 24 * 3600;
export const DEFAULT_MAX_PENDING_SCHEDULES = 1000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
/**
 * How long past its fire time a quota reservation outlives a schedule: longer
 * than any retry sequence (five attempts, each wait capped at an hour).
 */
const RESERVATION_SLACK_SECONDS = 6 * 3600;

export interface ScheduleRequest {
  /** A compute.date expression naming one moment, e.g. `tomorrow+9h@America/Phoenix`. */
  readonly at: string;
  readonly url: string;
  /** Any JSON value; delivered back verbatim. */
  readonly payload?: unknown;
  /** Default zone for `at` when it has no `@zone`. */
  readonly zone?: string | undefined;
  /** Client-chosen key that makes retried creates return the original schedule. */
  readonly idempotencyKey?: string | undefined;
}

/** The public view of a job, with times as ISO 8601 UTC strings. */
export interface Schedule {
  readonly id: string;
  readonly url: string;
  readonly status: Job['status'];
  readonly fireAt: string;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly attempts: number;
  readonly lastResult: string | null;
}

export interface CreateResult {
  readonly schedule: Schedule;
  /** False when an idempotency key matched an existing schedule. */
  readonly created: boolean;
}

const iso = (epochSeconds: number): string => new Date(epochSeconds * 1000).toISOString();

function present(job: Job): Schedule {
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    fireAt: iso(job.fireAt),
    createdAt: iso(job.createdAt),
    completedAt: job.completedAt === null ? null : iso(job.completedAt),
    attempts: job.attempts,
    lastResult: job.lastResult,
  };
}

function stubFor(env: AppEnv, id: string): DurableObjectStub<ScheduledWebhook> {
  try {
    // `idFromString` rejects anything that is not an id this namespace issued.
    return env.SCHEDULES.get(env.SCHEDULES.idFromString(id));
  } catch {
    throw new ScheduleError(404, 'schedule not found');
  }
}

/** Schedules belong to a tenant; keys of other tenants cannot see them. */
function owned(job: Job | undefined, principal: Principal): Job {
  if (!job || (job.owner !== undefined && job.owner !== principal.tenant)) {
    throw new ScheduleError(404, 'schedule not found');
  }
  return job;
}

export function maxPendingSchedules(env: AppEnv): number {
  const configured = Number(env.MAX_PENDING_SCHEDULES);
  return Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_MAX_PENDING_SCHEDULES;
}

async function fingerprint(url: string, payload: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([url, payload])));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function validateIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
    throw new ScheduleError(400, `idempotency key must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters`);
  }
  return key;
}

export async function createSchedule(env: AppEnv, principal: Principal, request: ScheduleRequest): Promise<CreateResult> {
  if (!env.SIGNING_SECRET) throw new ScheduleError(503, 'scheduling is not configured on this deployment');

  const url = validateTarget(request.url);
  const payload = request.payload ?? null;
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_PAYLOAD_BYTES) {
    throw new ScheduleError(413, `payload must be at most ${MAX_PAYLOAD_BYTES} bytes of JSON`);
  }
  const idempotencyKey = validateIdempotencyKey(request.idempotencyKey);

  const now = currentEpochSeconds();
  const fireAt = resolveInstant(request.at, { now, zone: request.zone });
  if (fireAt <= now) throw new ScheduleError(400, `"at" must be in the future (it resolved to ${iso(fireAt)})`);
  if (fireAt - now > MAX_HORIZON_SECONDS) throw new ScheduleError(400, '"at" must be within 366 days');

  // An idempotency key maps to a fixed object id, so a retry reaches the same object.
  const objectId = idempotencyKey
    ? env.SCHEDULES.idFromName(`${principal.tenant}\u0000${idempotencyKey}`)
    : env.SCHEDULES.newUniqueId();
  const id = objectId.toString();

  const limit = maxPendingSchedules(env);
  const quota = env.QUOTAS.getByName(principal.tenant);
  if (limit > 0 && !(await quota.reserve(id, fireAt + RESERVATION_SLACK_SECONDS, limit, now))) {
    logEvent(env, 'quota_exceeded', { keyId: principal.keyId, tenant: principal.tenant, limit });
    throw new ScheduleError(429, `already ${limit} pending schedules for this tenant; wait for some to fire or cancel them`);
  }

  let result: CreateOutcome;
  try {
    // The RPC stub's return type is a serialized view of CreateOutcome; this cast restores the union.
    result = (await env.SCHEDULES.get(objectId).create({
      id,
      url,
      payload,
      fireAt,
      owner: principal.tenant,
      fingerprint: await fingerprint(url, payload),
    })) as CreateOutcome;
  } catch (error) {
    if (limit > 0) await quota.release(id).catch(() => {});
    throw error;
  }

  if (!result.created) {
    // An existing schedule answered; keep the quota consistent with its state.
    if (result.job.status !== 'scheduled' && limit > 0) await quota.release(id).catch(() => {});
    if (!result.sameRequest) {
      throw new ScheduleError(409, 'this idempotency key was already used for a different url or payload');
    }
    return { schedule: present(owned(result.job, principal)), created: false };
  }
  logEvent(env, 'schedule_created', { keyId: principal.keyId, id });
  return { schedule: present(result.job), created: true };
}

export async function getSchedule(env: AppEnv, principal: Principal, id: string): Promise<Schedule> {
  return present(owned(await stubFor(env, id).read(), principal));
}

export async function cancelSchedule(env: AppEnv, principal: Principal, id: string): Promise<Schedule> {
  const stub = stubFor(env, id);
  owned(await stub.read(), principal);
  const job = await stub.cancel();
  if (!job) throw new ScheduleError(404, 'schedule not found');
  logEvent(env, 'schedule_cancelled', { keyId: principal.keyId, id });
  return present(job);
}

/**
 * Re-arms pending schedules whose alarm is overdue, using the D1 index.
 * Does nothing unless redundancy is on. Returns how many were re-armed.
 */
export async function runWatchdog(env: AppEnv, now: number = currentEpochSeconds()): Promise<number> {
  const index = scheduleIndex(env);
  if (!index) return 0;
  let rearmed = 0;
  for (const id of await overdueScheduleIds(index, now)) {
    try {
      if (await env.SCHEDULES.get(env.SCHEDULES.idFromString(id)).ensureArmed()) rearmed += 1;
    } catch (error) {
      console.error(`watchdog: could not check schedule ${id}`, error);
    }
  }
  if (rearmed > 0) logEvent(env, 'watchdog_rearmed', { count: rearmed });
  return rearmed;
}
