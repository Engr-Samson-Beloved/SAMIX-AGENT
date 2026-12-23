import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { TaskStep } from '@samix/shared';
import { TaskManager } from '../dist/index.js';
import { tempDir } from './helpers.ts';

let dir: string;
let cleanup: () => void;
let clock: Date;
const file = () => path.join(dir, 'tasks.json');

beforeEach(() => {
  ({ dir, cleanup } = tempDir('samix-task-history-'));
  clock = new Date('2026-12-21T10:00:00.000Z');
});

afterEach(() => cleanup());

function manager(onPersistenceError?: (detail: string) => void): TaskManager {
  return new TaskManager({
    file: file(),
    now: () => new Date(clock),
    ...(onPersistenceError ? { onPersistenceError } : {}),
  });
}

function step(id: string, status: TaskStep['status'], index = 0): TaskStep {
  return {
    id,
    index,
    description: `Fixture ${id}`,
    tool: 'app.launch',
    input: { name: 'Safari' },
    status,
    attempts: 1,
    ...(status === 'running' ? { startedAt: clock.toISOString() } : {}),
  };
}

describe('persistent task history', () => {
  it('round-trips terminal tasks in newest-first order with private file permissions', () => {
    const tasks = manager();
    const first = tasks.create('Open Safari', 'text', 'controlled');
    tasks.setStatus('completed', { summary: 'Opened Safari.' });
    tasks.clearCurrent();
    clock = new Date('2026-12-21T10:01:00.000Z');
    const second = tasks.create('Check the browser', 'text', 'controlled');
    tasks.setStatus('failed', { summary: 'The check failed.' });
    tasks.clearCurrent();

    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    const restored = manager();
    assert.deepEqual(
      restored.recent(10).map((task) => task.id),
      [second.id, first.id],
    );
    assert.equal(restored.find(first.id)?.summary, 'Opened Safari.');
    assert.equal(restored.find(second.id)?.status, 'failed');
  });

  it('archives active work as interrupted and marks in-flight steps cancelled without replay', () => {
    const tasks = manager();
    const task = tasks.create('Fill in a form', 'text', 'controlled');
    tasks.setStatus('planning');
    tasks.setSteps([
      step('done', 'succeeded'),
      step('active', 'running', 1),
      step('later', 'pending', 2),
    ]);
    tasks.setStatus('executing');

    clock = new Date('2026-12-21T10:02:00.000Z');
    const restored = manager();
    assert.equal(restored.hasActiveTask, false);
    assert.equal(restored.activeTask, undefined);
    const interrupted = restored.find(task.id)!;
    assert.equal(interrupted.status, 'interrupted');
    assert.match(interrupted.summary ?? '', /No actions were replayed/);
    assert.deepEqual(
      interrupted.steps.map((candidate) => candidate.status),
      ['succeeded', 'cancelled', 'cancelled'],
    );
    assert.equal(interrupted.steps[1]?.error?.code, 'USER_CANCELLED');

    const restartedAgain = manager();
    assert.equal(
      restartedAgain.recent(10).filter((candidate) => candidate.id === task.id).length,
      1,
    );
    assert.equal(restartedAgain.hasActiveTask, false);
  });

  it('preserves a history file from a newer version and disables writes', () => {
    const future = { schemaVersion: 999, history: [], current: null };
    fs.writeFileSync(file(), JSON.stringify(future));
    const restored = manager();

    assert.equal(restored.persistent, false);
    assert.match(restored.persistenceDetail ?? '', /newer SAMIX version/);
    assert.throws(
      () => restored.create('This remains in memory', 'text', 'controlled'),
      /newer SAMIX version/,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(file(), 'utf8')), future);
  });

  it('clears archived tasks from disk and returns an empty history after restart', () => {
    const tasks = manager();
    tasks.create('Open Safari', 'text', 'controlled');
    tasks.setStatus('completed', { summary: 'Opened Safari.' });
    tasks.clearCurrent();

    assert.equal(tasks.clearHistory(), 1);
    assert.deepEqual(manager().recent(20), []);
  });

  it('keeps desktop details in memory while removing them from saved task history', () => {
    const tasks = manager();
    const task = tasks.create('Enter a private value in Calculator', 'text', 'controlled');
    const privateValue = 'fixture-private-value-9472';
    const desktopSteps: TaskStep[] = [
      {
        ...step('snapshot', 'succeeded'),
        tool: 'desktop.snapshot',
        input: { handle: 42 },
        result: {
          success: true,
          data: {
            window: 'Calculator',
            text: `Display value: ${privateValue}`,
            tree: 'fixture-tree',
          },
        },
        verification: {
          status: 'not-applicable',
          detail: `Observed Calculator display value ${privateValue}.`,
          checkedAt: clock.toISOString(),
        },
      },
      {
        ...step('type', 'succeeded', 1),
        tool: 'desktop.setValue',
        input: { handle: 42, ref: 7, tree: 'fixture-tree', text: privateValue },
        result: { success: true, data: { changed: true } },
      },
    ];

    tasks.setSteps(desktopSteps);

    const active = tasks.activeTask!;
    assert.equal(
      (active.steps[0]?.result?.data as { text?: string } | undefined)?.text,
      `Display value: ${privateValue}`,
      'the running task keeps the real snapshot for planning',
    );
    const savedWhileActive = fs.readFileSync(file(), 'utf8');
    assert.equal(savedWhileActive.includes(privateValue), false);
    const persisted = JSON.parse(savedWhileActive) as {
      current: { steps: TaskStep[] };
    };
    assert.deepEqual(persisted.current.steps[0]?.input, { redacted: true });
    assert.deepEqual(persisted.current.steps[0]?.result?.data, { redacted: true });
    assert.deepEqual(persisted.current.steps[1]?.input, { redacted: true });

    tasks.setStatus('completed', { summary: 'The Calculator task completed.' });
    tasks.clearCurrent();
    const archived = tasks.find(task.id)!;
    assert.equal(JSON.stringify(archived).includes(privateValue), false);
    assert.deepEqual(archived.steps[0]?.result?.data, { redacted: true });
    assert.deepEqual(manager().find(task.id)?.steps[1]?.input, { redacted: true });
  });

  it('scrubs desktop details from task history written by an older SAMIX build', () => {
    const source = manager();
    const task = source.create('Check Calculator', 'text', 'controlled');
    const privateValue = 'legacy-private-value-5183';
    const legacyTask = {
      ...task,
      status: 'completed' as const,
      finishedAt: clock.toISOString(),
      summary: 'Calculator was checked.',
      steps: [
        {
          ...step('legacy-snapshot', 'succeeded'),
          tool: 'desktop.snapshot',
          input: { handle: 42 },
          result: { success: true, data: { text: privateValue } },
        },
      ],
    };
    fs.writeFileSync(file(), JSON.stringify({ schemaVersion: 1, history: [legacyTask] }), 'utf8');

    const restored = manager();
    const migrated = fs.readFileSync(file(), 'utf8');
    assert.equal(migrated.includes(privateValue), false);
    assert.deepEqual(restored.find(task.id)?.steps[0]?.result?.data, { redacted: true });
  });

  it('quarantines corrupt history and keeps a diagnostic', () => {
    fs.writeFileSync(file(), '{broken');
    const diagnostics: string[] = [];
    const restored = manager((detail) => diagnostics.push(detail));

    assert.equal(restored.recent(10).length, 0);
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('tasks.corrupt-')).length, 1);
    assert.match(diagnostics[0] ?? '', /preserved/);
    restored.create('New task', 'text', 'controlled');
    assert.ok(fs.existsSync(file()));
  });

  it('preserves the whole snapshot when one saved task is invalid', () => {
    const tasks = manager();
    tasks.create('Open Safari', 'text', 'controlled');
    tasks.setStatus('completed', { summary: 'Opened Safari.' });
    tasks.clearCurrent();

    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as {
      schemaVersion: number;
      history: unknown[];
    };
    saved.history.push({ id: 'incomplete-task' });
    fs.writeFileSync(file(), JSON.stringify(saved));

    const diagnostics: string[] = [];
    const restored = manager((detail) => diagnostics.push(detail));
    assert.deepEqual(restored.recent(10), []);
    assert.match(diagnostics[0] ?? '', /record 2 is invalid/);
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('tasks.corrupt-')).length, 1);
  });
});
