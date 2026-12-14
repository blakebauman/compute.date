/**
 * Per-key cap on pending schedules. One Durable Object per API key holds the
 * ids of that key's pending schedules in SQLite.
 *
 * Each reservation carries an expiry a little past its schedule's last
 * possible delivery attempt, so a release that is never received (a crash at
 * the wrong moment) frees its slot by itself instead of leaking it.
 */
import { DurableObject } from 'cloudflare:workers';

export class ScheduleQuota extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
  }

  /**
   * Reserves a slot for schedule `id`. Re-reserving an id already held is a
   * no-op success, so retried creates are not counted twice. SQLite calls are
   * synchronous, so the check and the insert cannot interleave.
   */
  reserve(id: string, expiresAt: number, limit: number, now: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM pending WHERE expires_at <= ?', now);
    if (sql.exec('SELECT 1 FROM pending WHERE id = ?', id).toArray().length > 0) return true;
    const count = Number(sql.exec('SELECT COUNT(*) AS n FROM pending').one().n);
    if (count >= limit) return false;
    sql.exec('INSERT INTO pending (id, expires_at) VALUES (?, ?)', id, expiresAt);
    return true;
  }

  release(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM pending WHERE id = ?', id);
  }

  pendingCount(now: number): number {
    this.ctx.storage.sql.exec('DELETE FROM pending WHERE expires_at <= ?', now);
    return Number(this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM pending').one().n);
  }
}
