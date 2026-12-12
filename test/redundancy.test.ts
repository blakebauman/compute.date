import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import type { Job } from '../src/schedule/delivery';
import { WATCHDOG_GRACE_SECONDS, forgetJob, mirrorJob, overdueScheduleIds, scheduleIndex } from '../src/schedule/redundancy';

/** The slice of D1 the index uses, over an in-memory SQLite with the real migration applied. */
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_schedule_index.sql', import.meta.url).pathname, 'utf8'));
  const prepare = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => prepare(sql, values),
    run: async () => (sqlite.prepare(sql).run(...(params as never[])), { success: true }),
    all: async () => ({ results: sqlite.prepare(sql).all(...(params as never[])) }),
  });
  return { prepare } as unknown as D1Database;
}

const failingD1 = { prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error('D1 down')) }) }) } as unknown as D1Database;

const NOW = 2_000_000_000;
const job = (id: string, overrides: Partial<Job> = {}): Job => ({
  id,
  url: 'https://hooks.example.com/in',
  payload: null,
  fireAt: NOW - 3600,
  createdAt: NOW - 7200,
  status: 'scheduled',
  attempts: 0,
  lastResult: null,
  completedAt: null,
  ...overrides,
});

describe('redundancy flag', () => {
  const db = fakeD1();

  test('is off unless SCHEDULE_REDUNDANCY is "on"', () => {
    assert.equal(scheduleIndex({ SCHEDULE_INDEX: db }), undefined);
    assert.equal(scheduleIndex({ SCHEDULE_REDUNDANCY: 'off', SCHEDULE_INDEX: db }), undefined);
    assert.equal(scheduleIndex({ SCHEDULE_REDUNDANCY: 'on', SCHEDULE_INDEX: db }), db);
    assert.equal(scheduleIndex({ SCHEDULE_REDUNDANCY: 'ON', SCHEDULE_INDEX: db }), db);
  });

  test('stays inactive, without throwing, when on but the binding is missing', () => {
    const original = console.error;
    console.error = () => {};
    try {
      assert.equal(scheduleIndex({ SCHEDULE_REDUNDANCY: 'on' }), undefined);
    } finally {
      console.error = original;
    }
  });
});

describe('schedule index', () => {
  test('the watchdog finds only pending schedules overdue past the grace period', async () => {
    const db = fakeD1();
    await mirrorJob(db, job('late'), NOW - WATCHDOG_GRACE_SECONDS - 1, NOW);
    await mirrorJob(db, job('within-grace'), NOW - WATCHDOG_GRACE_SECONDS + 1, NOW);
    await mirrorJob(db, job('future'), NOW + 60, NOW);
    await mirrorJob(db, job('done', { status: 'delivered' }), null, NOW);
    assert.deepEqual(await overdueScheduleIds(db, NOW), ['late']);
  });

  test('mirroring again updates the row, and forgetting removes it', async () => {
    const db = fakeD1();
    await mirrorJob(db, job('a'), NOW - 3600, NOW);
    assert.deepEqual(await overdueScheduleIds(db, NOW), ['a']);
    await mirrorJob(db, job('a', { status: 'delivered', attempts: 1 }), null, NOW);
    assert.deepEqual(await overdueScheduleIds(db, NOW), []);
    await mirrorJob(db, job('b'), NOW - 3600, NOW);
    await forgetJob(db, 'b');
    assert.deepEqual(await overdueScheduleIds(db, NOW), []);
  });

  test('a failing index never fails the schedule operation', async () => {
    const original = console.error;
    console.error = () => {};
    try {
      await mirrorJob(failingD1, job('x'), NOW, NOW);
      await forgetJob(failingD1, 'x');
    } finally {
      console.error = original;
    }
  });
});
