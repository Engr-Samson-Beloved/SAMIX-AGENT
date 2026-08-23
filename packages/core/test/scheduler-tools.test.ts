import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, after } from 'node:test';
import {
  SchedulerStore,
  createSchedulerCreateTool,
  createSchedulerDeleteTool,
  createSchedulerListTool,
} from '../dist/index.js';
import { tempDir } from './helpers.ts';

const workspace = tempDir('samix-scheduler-tools-');
const root = fs.realpathSync(workspace.dir);
after(() => workspace.cleanup());

const nullLogger = { debug() {}, info() {}, warn() {}, error() {}, child: () => nullLogger };
let counter = 0;
function store(now?: () => Date): SchedulerStore {
  counter += 1;
  return new SchedulerStore(path.join(root, `t${counter}.json`), nullLogger as never, now);
}

const ctx = {
  taskId: 'task_test',
  stepId: 'step_test',
  signal: new AbortController().signal,
  timeoutMs: 10_000,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
};

describe('scheduler.create', () => {
  test('creates a job and verify() confirms it exists', async () => {
    const s = store();
    const tool = createSchedulerCreateTool(s);
    const args = {
      name: 'Morning setup',
      instruction: 'open VS Code and pull the latest changes',
      schedule: { kind: 'daily' as const, time: '08:00' },
    };

    const result = await tool.execute(args, ctx);
    assert.equal(result.success, true);
    assert.equal(result.data!.name, 'Morning setup');

    const verdict = await tool.verify!(args, result, ctx);
    assert.equal(verdict.status, 'verified');
  });

  test('refuses a one-off schedule already in the past', async () => {
    const s = store(() => new Date(2026, 7, 20));
    const tool = createSchedulerCreateTool(s);

    const result = await tool.execute(
      {
        name: 'too late',
        instruction: 'x',
        schedule: { kind: 'once', date: '2020-01-01', time: '08:00' },
      },
      ctx,
    );

    assert.equal(result.success, false);
    assert.equal(result.error?.code, 'INVALID_INPUT');
    assert.equal(s.list().length, 0, 'the dead job is not left behind');
  });

  test('describeEffect names the instruction and the schedule', () => {
    const tool = createSchedulerCreateTool(store());
    const effect = tool.describeEffect!({
      name: 'x',
      instruction: 'run the tests',
      schedule: { kind: 'daily', time: '08:00' },
    });
    assert.match(effect, /run the tests/);
    assert.match(effect, /every day at 08:00/);
  });

  test('is write-permission, reversible — deleting it undoes it completely', () => {
    const tool = createSchedulerCreateTool(store());
    assert.equal(tool.permission, 'write');
    assert.equal(tool.reversibility, 'reversible');
  });
});

describe('scheduler.list', () => {
  test('lists every job, including disabled ones', async () => {
    const s = store();
    s.create({ name: 'a', instruction: 'x', schedule: { kind: 'daily', time: '08:00' } });
    s.create({ name: 'b', instruction: 'y', schedule: { kind: 'daily', time: '09:00' }, enabled: false });

    const result = await createSchedulerListTool(s).execute({}, ctx);
    assert.equal(result.success, true);
    assert.equal(result.data!.jobs.length, 2);
  });
});

describe('scheduler.delete', () => {
  test('deletes an existing job and verifies it is gone', async () => {
    const s = store();
    const job = s.create({ name: 'x', instruction: 'y', schedule: { kind: 'daily', time: '08:00' } });
    const tool = createSchedulerDeleteTool(s);

    const result = await tool.execute({ id: job.id }, ctx);
    assert.equal(result.success, true);
    const verdict = await tool.verify!({ id: job.id }, result, ctx);
    assert.equal(verdict.status, 'verified');
    assert.equal(s.list().length, 0);
  });

  test('refuses an unknown id', async () => {
    const tool = createSchedulerDeleteTool(store());
    const result = await tool.execute({ id: 'job_nope' }, ctx);
    assert.equal(result.success, false);
    assert.equal(result.error?.code, 'FILE_NOT_FOUND');
  });
});
