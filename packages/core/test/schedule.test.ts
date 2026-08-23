import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { computeNextRun, describeSchedule, type Schedule } from '../dist/index.js';

/**
 * `computeNextRun` (spec §56, §57) — Phase 12.
 *
 * Pure recurrence math, tested against fixed "now" instants rather than the
 * real clock — every case here must be exact and reproducible.
 */

describe('computeNextRun — daily', () => {
  test('returns later today when the time has not passed yet', () => {
    const schedule: Schedule = { kind: 'daily', time: '08:00' };
    const after = new Date(2026, 7, 20, 7, 0, 0); // Aug 20 2026, 07:00 local
    const next = computeNextRun(schedule, after);
    assert.deepEqual(
      [next?.getFullYear(), next?.getMonth(), next?.getDate(), next?.getHours(), next?.getMinutes()],
      [2026, 7, 20, 8, 0],
    );
  });

  test('rolls over to tomorrow once the time has passed', () => {
    const schedule: Schedule = { kind: 'daily', time: '08:00' };
    const after = new Date(2026, 7, 20, 8, 0, 0); // exactly 08:00 — already due, not upcoming
    const next = computeNextRun(schedule, after);
    assert.deepEqual([next?.getMonth(), next?.getDate(), next?.getHours()], [7, 21, 8]);
  });
});

describe('computeNextRun — weekly', () => {
  test('finds the next matching weekday later in the same week', () => {
    // Aug 20 2026 is a Thursday (4). Ask for Mon/Wed/Fri at 09:00.
    const schedule: Schedule = { kind: 'weekly', time: '09:00', daysOfWeek: [1, 3, 5] };
    const after = new Date(2026, 7, 20, 6, 0, 0);
    const next = computeNextRun(schedule, after);
    assert.equal(next?.getDay(), 5); // Friday
    assert.equal(next?.getDate(), 21);
  });

  test('wraps to next week when this week has no more matches', () => {
    // Friday afternoon, only Mon/Wed/Fri scheduled — next is Monday.
    const schedule: Schedule = { kind: 'weekly', time: '09:00', daysOfWeek: [1, 3, 5] };
    const after = new Date(2026, 7, 21, 15, 0, 0); // Friday Aug 21, 15:00
    const next = computeNextRun(schedule, after);
    assert.equal(next?.getDay(), 1); // Monday
    assert.equal(next?.getDate(), 24);
  });

  test('a single weekday whose time already passed today lands on the same day next week', () => {
    const schedule: Schedule = { kind: 'weekly', time: '08:00', daysOfWeek: [4] }; // Thursday only
    const after = new Date(2026, 7, 20, 9, 0, 0); // Thursday, after 08:00
    const next = computeNextRun(schedule, after);
    assert.equal(next?.getDay(), 4);
    assert.equal(next?.getDate(), 27); // next Thursday
  });

  test('"every weekday" (spec example) finds Monday from a Saturday', () => {
    const schedule: Schedule = { kind: 'weekly', time: '08:00', daysOfWeek: [1, 2, 3, 4, 5] };
    const after = new Date(2026, 7, 22, 10, 0, 0); // Saturday Aug 22
    const next = computeNextRun(schedule, after);
    assert.equal(next?.getDay(), 1);
    assert.equal(next?.getDate(), 24);
  });
});

describe('computeNextRun — once', () => {
  test('returns the exact instant when it is in the future', () => {
    const schedule: Schedule = { kind: 'once', date: '2026-09-01', time: '15:30' };
    const next = computeNextRun(schedule, new Date(2026, 7, 20));
    assert.deepEqual(
      [next?.getFullYear(), next?.getMonth(), next?.getDate(), next?.getHours(), next?.getMinutes()],
      [2026, 8, 1, 15, 30],
    );
  });

  test('returns null once the moment has passed — nothing left to schedule', () => {
    const schedule: Schedule = { kind: 'once', date: '2026-01-01', time: '00:00' };
    const next = computeNextRun(schedule, new Date(2026, 7, 20));
    assert.equal(next, null);
  });
});

describe('describeSchedule', () => {
  test('describes each kind in plain language', () => {
    assert.equal(describeSchedule({ kind: 'daily', time: '08:00' }), 'every day at 08:00');
    assert.equal(
      describeSchedule({ kind: 'weekly', time: '08:00', daysOfWeek: [1, 3] }),
      'every Monday, Wednesday at 08:00',
    );
    assert.equal(
      describeSchedule({ kind: 'once', date: '2026-09-01', time: '15:30' }),
      'once on 2026-09-01 at 15:30',
    );
  });
});
