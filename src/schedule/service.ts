/** Scheduling operations shared by the REST API and the MCP tools. */
import { currentEpochSeconds, resolveInstant } from '../core';
import type { AppEnv } from '../env';
import type { Job } from './delivery';
import type { ScheduledWebhook } from './object';
import { overdueScheduleIds, scheduleIndex } from './redundancy';
import { ScheduleError, validateTarget } from './target';

export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_HORIZON_SECONDS = 366 * 24 * 3600;

export interface ScheduleRequest {
  /** A compute.date expression naming one moment, e.g. `tomorrow+9h@America/Phoenix`. */
  readonly at: string;
  readonly url: string;
  /** Any JSON value; delivered back verbatim. */
  readonly payload?: unknown;
  /** Default zone for `at` when it has no `@zone`. */
  readonly zone?: string | undefined;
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

export async function createSchedule(env: AppEnv, request: ScheduleRequest): Promise<Schedule> {
  if (!env.SIGNING_SECRET) throw new ScheduleError(503, 'scheduling is not configured on this deployment');

  const url = validateTarget(request.url);
  const payload = request.payload ?? null;
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_PAYLOAD_BYTES) {
    throw new ScheduleError(413, `payload must be at most ${MAX_PAYLOAD_BYTES} bytes of JSON`);
  }

  const now = currentEpochSeconds();
  const fireAt = resolveInstant(request.at, { now, zone: request.zone });
  if (fireAt <= now) throw new ScheduleError(400, `"at" must be in the future (it resolved to ${iso(fireAt)})`);
  if (fireAt - now > MAX_HORIZON_SECONDS) throw new ScheduleError(400, '"at" must be within 366 days');

  const id = env.SCHEDULES.newUniqueId();
  return present(await env.SCHEDULES.get(id).create({ id: id.toString(), url, payload, fireAt }));
}

export async function getSchedule(env: AppEnv, id: string): Promise<Schedule> {
  const job = await stubFor(env, id).read();
  if (!job) throw new ScheduleError(404, 'schedule not found');
  return present(job);
}

export async function cancelSchedule(env: AppEnv, id: string): Promise<Schedule> {
  const job = await stubFor(env, id).cancel();
  if (!job) throw new ScheduleError(404, 'schedule not found');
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
  if (rearmed > 0) console.warn(`watchdog: re-armed ${rearmed} overdue schedule(s)`);
  return rearmed;
}
