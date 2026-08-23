import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, after } from 'node:test';
import { SchedulerStore, type Schedule } from '../dist/index.js';
import { tempDir } from './helpers.ts';

/**
 * `SchedulerStore` (spec §57) — Phase 12.
 *
 * Same resilience posture as `ConfigStore`, so the interesting cases are the
 * same shape: survives a missing file, quarantines a corrupt one, drops
 * individually invalid entries rather than discarding the whole list.
 */

const workspace = tempDir('samix-scheduler-store-');
const root = fs.realpathSync(workspace.dir);
after(() => workspace.cleanup());

const nullLogger = { debug() {}, info() {}, warn() {}, error() {}, child: () => nullLogger };

function store(file: string, now?: () => Date): SchedulerStore {
  return new SchedulerStore(file, nullLogger as never, now);
}

const daily: Schedule = { kind: 'daily', time: '08:00' };

describe('creating and listing', () => {
  test('starts empty against a file that does not exist yet', () => {
    const s = store(path.join(root, 'a.json'));
    assert.deepEqual(s.list(), []);
  });

  test('create assigns an id and computes nextRunAt', () => {
    const now = () => new Date(2026, 7, 20, 7, 0, 0);
    const s = store(path.join(root, 'b.json'), now);
    const job = s.create({ name: 'Morning setup', instruction: 'open VS Code', schedule: daily });

    assert.match(job.id, /^job_/);
    assert.equal(job.enabled, true);
    assert.equal(job.name, 'Morning setup');
    assert.ok(job.nextRunAt !== null);
    assert.equal(new Date(job.nextRunAt!).getHours(), 8);
  });

  test('a disabled job has no nextRunAt', () => {
    const s = store(path.join(root, 'c.json'));
    const job = s.create({ name: 'x', instruction: 'y', schedule: daily, enabled: false });
    assert.equal(job.nextRunAt, null);
  });
});

describe('persistence', () => {
  test('round-trips through disk', () => {
    const file = path.join(root, 'roundtrip.json');
    const first = store(file);
    const created = first.create({ name: 'Persisted', instruction: 'do it', schedule: daily });

    const second = store(file);
    assert.deepEqual(second.list(), [created]);
  });

  test('a corrupt file is quarantined and the store starts empty rather than refusing to run', () => {
    const file = path.join(root, 'corrupt.json');
    fs.writeFileSync(file, '{ not valid json');

    const s = store(file);
    assert.deepEqual(s.list(), []);
    const quarantined = fs.readdirSync(root).some((n) => n.startsWith('schedules.corrupt-'));
    assert.equal(quarantined, true);
  });

  test('drops an individually invalid entry rather than the whole file', () => {
    const file = path.join(root, 'partial.json');
    const valid = {
      id: 'job_ok',
      name: 'fine',
      instruction: 'x',
      schedule: daily,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify([valid, { garbage: true }]));

    const s = store(file);
    assert.deepEqual(
      s.list().map((j) => j.id),
      ['job_ok'],
    );
  });
});

describe('update and delete', () => {
  test('update recomputes nextRunAt when the schedule changes', () => {
    const now = () => new Date(2026, 7, 20, 7, 0, 0);
    const s = store(path.join(root, 'update.json'), now);
    const job = s.create({ name: 'x', instruction: 'y', schedule: daily });

    const updated = s.update(job.id, { schedule: { kind: 'daily', time: '20:00' } });
    assert.equal(new Date(updated!.nextRunAt!).getHours(), 20);
  });

  test('disabling clears nextRunAt', () => {
    const s = store(path.join(root, 'disable.json'));
    const job = s.create({ name: 'x', instruction: 'y', schedule: daily });
    const updated = s.update(job.id, { enabled: false });
    assert.equal(updated!.nextRunAt, null);
  });

  test('delete removes it, and returns false for an unknown id', () => {
    const s = store(path.join(root, 'delete.json'));
    const job = s.create({ name: 'x', instruction: 'y', schedule: daily });
    assert.equal(s.delete(job.id), true);
    assert.equal(s.list().length, 0);
    assert.equal(s.delete('job_nonexistent'), false);
  });
});

describe('due() and recordRun()', () => {
  test('due() only returns enabled jobs whose time has arrived', () => {
    // Created before either trigger time, so both compute a nextRunAt later
    // today rather than rolling to tomorrow; checked after only one of them.
    const createdAt = new Date(2026, 7, 20, 7, 0, 0);
    const checkAt = new Date(2026, 7, 20, 8, 30, 0);
    const s = store(path.join(root, 'due.json'), () => createdAt);
    const dueJob = s.create({ name: 'due', instruction: 'x', schedule: { kind: 'daily', time: '08:00' } });
    s.create({ name: 'not yet', instruction: 'x', schedule: { kind: 'daily', time: '09:00' } });
    s.create({ name: 'disabled', instruction: 'x', schedule: { kind: 'daily', time: '08:00' }, enabled: false });

    const due = s.due(checkAt);
    assert.deepEqual(
      due.map((j) => j.id),
      [dueJob.id],
    );
  });

  test('recordRun advances a recurring job past the run and records the outcome', () => {
    const now = () => new Date(2026, 7, 20, 8, 0, 0);
    const s = store(path.join(root, 'record.json'), now);
    const job = s.create({ name: 'x', instruction: 'y', schedule: { kind: 'daily', time: '08:00' } });

    s.recordRun(job.id, 'completed', 'Done. Opened VS Code.', now());

    const updated = s.get(job.id)!;
    assert.equal(updated.lastOutcome, 'completed');
    assert.equal(updated.lastSummary, 'Done. Opened VS Code.');
    assert.equal(updated.lastRunAt, now().toISOString());
    // Advanced to tomorrow, not stuck on today's already-run instant.
    assert.equal(new Date(updated.nextRunAt!).getDate(), 21);
  });

  test('recordRun leaves a one-off job with no further nextRunAt', () => {
    const now = () => new Date(2026, 7, 20, 8, 0, 0);
    const s = store(path.join(root, 'once.json'), now);
    const job = s.create({
      name: 'x',
      instruction: 'y',
      schedule: { kind: 'once', date: '2026-08-20', time: '08:00' },
    });

    s.recordRun(job.id, 'completed', 'Done.', now());
    assert.equal(s.get(job.id)!.nextRunAt, null);
  });
});
