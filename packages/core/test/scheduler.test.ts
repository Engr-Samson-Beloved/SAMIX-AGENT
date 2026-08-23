import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, after } from 'node:test';
import { EventBus, Scheduler, SchedulerStore, publish, type Schedule } from '../dist/index.js';
import { tempDir } from './helpers.ts';

/**
 * `Scheduler` (spec §56, §57) — Phase 12.
 *
 * Drives a real `SchedulerStore` and a real `EventBus`, with a fake `agent`
 * standing in for the one thing worth faking: nothing here should actually
 * plan or execute a tool. `tick()` is called directly rather than waiting on
 * the real interval, so these tests are deterministic and fast.
 *
 * Two clocks matter and are kept deliberately distinct: `createdAt` is
 * *before* the schedule's trigger time, so `SchedulerStore.create()` computes
 * a `nextRunAt` later today rather than rolling to tomorrow; `checkAt` is
 * *at or after* it, so the job is actually due when the scheduler looks.
 */

const workspace = tempDir('samix-scheduler-');
const root = fs.realpathSync(workspace.dir);
after(() => workspace.cleanup());

const nullLogger = { debug() {}, info() {}, warn() {}, error() {}, child: () => nullLogger };
let counter = 0;
function storeFile(): string {
  counter += 1;
  return path.join(root, `s${counter}.json`);
}

const createdAt = new Date(2026, 7, 20, 7, 0, 0); // 07:00 — before the 08:00 trigger below
const checkAt = new Date(2026, 7, 20, 8, 0, 0); // 08:00 — the trigger has arrived
const daily: Schedule = { kind: 'daily', time: '08:00' };

interface FakeAgent {
  submit(instruction: string, source: 'schedule'): { taskId: string };
  calls: Array<{ instruction: string; source: string }>;
  nextThrows?: string;
  nextTaskId: string;
}

function fakeAgent(): FakeAgent {
  const agent: FakeAgent = {
    calls: [],
    nextTaskId: 'task_1',
    submit(instruction, source) {
      if (agent.nextThrows) throw new Error(agent.nextThrows);
      agent.calls.push({ instruction, source });
      return { taskId: agent.nextTaskId };
    },
  };
  return agent;
}

describe('submitting a due job', () => {
  test('submits with source "schedule" and records a completed outcome', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    const job = store.create({ name: 'x', instruction: 'open VS Code', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000 });

    const tickDone = scheduler.tick();
    // Let the submit() call happen, then resolve it as the agent would.
    await Promise.resolve();
    publish(bus, { type: 'task.completed', taskId: agent.nextTaskId, summary: 'Done. Opened VS Code.' });
    await tickDone;

    assert.deepEqual(agent.calls, [{ instruction: 'open VS Code', source: 'schedule' }]);
    const updated = store.get(job.id)!;
    assert.equal(updated.lastOutcome, 'completed');
    assert.equal(updated.lastSummary, 'Done. Opened VS Code.');
    assert.equal(new Date(updated.nextRunAt!).getDate(), 21, 'advanced past this run');
  });

  test('does not submit a job whose time has not arrived', async () => {
    const beforeTrigger = new Date(2026, 7, 20, 6, 0, 0); // before 08:00
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => beforeTrigger);
    store.create({ name: 'x', instruction: 'open VS Code', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    const scheduler = new Scheduler({ store, agent, bus, now: () => beforeTrigger, tickMs: 60_000 });

    await scheduler.tick();
    assert.deepEqual(agent.calls, []);
  });

  test('records a failed outcome from task.failed', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    const job = store.create({ name: 'x', instruction: 'do something risky', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000 });

    const tickDone = scheduler.tick();
    await Promise.resolve();
    publish(bus, {
      type: 'task.failed',
      taskId: agent.nextTaskId,
      error: { code: 'FILE_NOT_FOUND', message: 'nope', recoverable: false },
      summary: 'I could not complete it.',
    });
    await tickDone;

    assert.equal(store.get(job.id)!.lastOutcome, 'failed');
  });

  test('records a cancelled outcome — this is the shape an unattended confirmation decline reports as', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    const job = store.create({ name: 'x', instruction: 'delete something', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000 });

    const tickDone = scheduler.tick();
    await Promise.resolve();
    publish(bus, {
      type: 'task.cancelled',
      taskId: agent.nextTaskId,
      reason: 'This needed your confirmation, but nobody was there to approve it.',
    });
    await tickDone;

    const updated = store.get(job.id)!;
    assert.equal(updated.lastOutcome, 'cancelled');
    assert.match(updated.lastSummary!, /nobody was there/);
  });
});

describe('one task at a time', () => {
  test('skips a due job when the agent is already busy, leaving it due for next tick', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    const job = store.create({ name: 'x', instruction: 'y', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    agent.nextThrows = 'A task is already running.';
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000 });

    await scheduler.tick();

    // Nothing recorded — still due, exactly as before the tick.
    assert.equal(store.get(job.id)!.lastOutcome, undefined);
    assert.deepEqual(store.due(checkAt).map((j) => j.id), [job.id]);
  });

  test('does not overlap ticks called concurrently', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    store.create({ name: 'x', instruction: 'y', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000 });

    const first = scheduler.tick();
    const second = scheduler.tick(); // should return immediately, no-op
    await second;
    assert.equal(agent.calls.length, 1, 'the second call must not have submitted a second time');

    publish(bus, { type: 'task.completed', taskId: agent.nextTaskId, summary: 'ok' });
    await first;
  });
});

describe('giving up on a stuck run', () => {
  test('resolves with a failed outcome after maxWaitMs rather than hanging forever', async () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never, () => createdAt);
    const job = store.create({ name: 'x', instruction: 'y', schedule: daily });

    const bus = new EventBus();
    const agent = fakeAgent();
    // No completion event is ever published — the only way this resolves is
    // the timeout fallback.
    const scheduler = new Scheduler({ store, agent, bus, now: () => checkAt, tickMs: 60_000, maxWaitMs: 20 });

    await scheduler.tick();
    assert.equal(store.get(job.id)!.lastOutcome, 'failed');
  });
});

describe('start() and stop()', () => {
  test('stop() is safe to call even if start() never ran, and idempotent', () => {
    const store = new SchedulerStore(storeFile(), nullLogger as never);
    const bus = new EventBus();
    const scheduler = new Scheduler({ store, agent: fakeAgent(), bus, logger: nullLogger as never });
    assert.doesNotThrow(() => scheduler.stop());
    assert.doesNotThrow(() => scheduler.stop());
  });
});
