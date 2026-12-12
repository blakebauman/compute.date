/**
 * Optional redundancy for scheduled webhooks, enabled per deployment with
 * `SCHEDULE_REDUNDANCY=on` and a `SCHEDULE_INDEX` D1 binding.
 *
 * - Each Durable Object mirrors its state (id, status, times; never the URL or
 *   payload) into a D1 table.
 * - A cron-driven watchdog finds schedules whose alarm is overdue and asks
 *   their objects to re-arm, so a lost or exhausted alarm cannot strand one.
 *
 * Mirror writes are best-effort: a D1 failure is logged and never fails or
 * delays scheduling, because the Durable Object stays the source of truth.
 */
import type { Job } from './delivery';

/** How late a schedule's alarm must be before the watchdog intervenes. */
export const WATCHDOG_GRACE_SECONDS = 300;
/** Schedules re-armed per watchdog run. */
export const WATCHDOG_BATCH = 100;

export interface RedundancyEnv {
  /** `on` enables the mirror and watchdog. Anything else (the default) leaves them off. */
  readonly SCHEDULE_REDUNDANCY?: string;
  readonly SCHEDULE_INDEX?: D1Database;
}

/** The index database when redundancy is on and configured, else undefined. */
export function scheduleIndex(env: RedundancyEnv): D1Database | undefined {
  if (env.SCHEDULE_REDUNDANCY?.toLowerCase() !== 'on') return undefined;
  if (!env.SCHEDULE_INDEX) {
    console.error('SCHEDULE_REDUNDANCY is on but no SCHEDULE_INDEX D1 binding is configured; redundancy is inactive');
    return undefined;
  }
  return env.SCHEDULE_INDEX;
}

/** Records a job's state. `nextAlarmAt` (epoch seconds) is when its delivery alarm is due, or null once finished. */
export async function mirrorJob(db: D1Database, job: Job, nextAlarmAt: number | null, now: number): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO schedules (id, status, fire_at, next_alarm_at, attempts, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (id) DO UPDATE SET
           status = excluded.status, next_alarm_at = excluded.next_alarm_at,
           attempts = excluded.attempts, updated_at = excluded.updated_at`,
      )
      .bind(job.id, job.status, job.fireAt, nextAlarmAt, job.attempts, now)
      .run();
  } catch (error) {
    console.error(`schedule index: could not record ${job.id}`, error);
  }
}

/** Removes a job's row once its Durable Object has erased itself. */
export async function forgetJob(db: D1Database, id: string): Promise<void> {
  try {
    await db.prepare('DELETE FROM schedules WHERE id = ?1').bind(id).run();
  } catch (error) {
    console.error(`schedule index: could not remove ${id}`, error);
  }
}

/** Ids of pending schedules whose delivery alarm is more than the grace period late. */
export async function overdueScheduleIds(db: D1Database, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT id FROM schedules
       WHERE status = 'scheduled' AND next_alarm_at < ?1
       ORDER BY next_alarm_at LIMIT ?2`,
    )
    .bind(now - WATCHDOG_GRACE_SECONDS, WATCHDOG_BATCH)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}
