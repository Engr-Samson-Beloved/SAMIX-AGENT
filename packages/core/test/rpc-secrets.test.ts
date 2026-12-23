import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseRequest } from '@samix/shared';
import { createRuntime, RpcRouter, type Runtime } from '../dist/index.js';
import { tempDir } from './helpers.ts';

let dir: string;
let cleanup: () => void;
let runtime: Runtime;
let router: RpcRouter;

beforeEach(() => {
  ({ dir, cleanup } = tempDir('samix-rpc-secrets-'));
  runtime = createRuntime({ dataDir: dir, logToStderr: false });
  router = new RpcRouter(runtime);
});

afterEach(() => {
  runtime.shutdown();
  cleanup();
});

describe('Google credential IPC', () => {
  it('reports a credential manager supplied by the native host as persistent', () => {
    const nativeDir = tempDir('samix-native-secret-store-');
    const nativeRuntime = createRuntime({
      dataDir: nativeDir.dir,
      logToStderr: false,
      nativeCredentialStore: true,
    });
    try {
      assert.equal(nativeRuntime.credentialsPersistent, true);
      assert.equal(
        nativeRuntime.agent.status().subsystems.find((item) => item.name === 'secrets')?.status,
        'ready',
      );
    } finally {
      nativeRuntime.shutdown();
      nativeDir.cleanup();
    }
  });

  it('reports the native application-control provider on macOS', () => {
    if (process.platform !== 'darwin') return;
    const applications = runtime.agent
      .status()
      .subsystems.find((item) => item.name === 'applications');
    assert.equal(applications?.status, 'ready');
  });

  it('waits for native credential hydration before running a due startup schedule', async () => {
    const nativeDir = tempDir('samix-native-startup-schedule-');
    const now = new Date();
    const past = new Date(now.getTime() - 60_000).toISOString();
    fs.writeFileSync(
      path.join(nativeDir.dir, 'schedules.json'),
      JSON.stringify([
        {
          id: 'job_startup_test',
          name: 'startup test',
          instruction: 'What system am I on?',
          schedule: { kind: 'daily', time: '00:00' },
          enabled: true,
          createdAt: past,
          updatedAt: past,
          nextRunAt: past,
        },
      ]),
    );
    const nativeRuntime = createRuntime({
      dataDir: nativeDir.dir,
      logToStderr: false,
      nativeCredentialStore: true,
    });
    const nativeRouter = new RpcRouter(nativeRuntime);
    let created = 0;
    nativeRuntime.bus.on('task.created', () => {
      created += 1;
    });

    try {
      // Force the supported deterministic path so this fixture makes no network call.
      await nativeRuntime.secrets.delete('freemodel.apiKey');
      nativeRuntime.config.update({ llm: { provider: 'freemodel' } });
      nativeRuntime.agent.start();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(created, 0, 'native runtime does not run schedules before host activation');

      const completed = nativeRuntime.bus.waitFor('task.completed', 5000);
      const activated = await nativeRouter.handle({ method: 'runtime.activate', params: {} });
      assert.deepEqual(activated, { ok: true, result: { activated: true } });
      const outcome = await completed.catch(() => undefined);

      assert.ok(
        outcome,
        `due job did not finish; logs: ${JSON.stringify(nativeRuntime.logger.tail(20))}; active task: ${JSON.stringify(nativeRuntime.tasks.activeTask)}`,
      );
      assert.equal(outcome?.type, 'task.completed');
      assert.equal(created, 1, 'activation runs one due schedule');
      assert.equal(nativeRuntime.tasks.find(outcome!.taskId)?.source, 'schedule');
    } finally {
      nativeRuntime.shutdown();
      nativeDir.cleanup();
    }
  });

  it('reports when the selected provider has no saved key before making a test request', async () => {
    await runtime.secrets.delete('freemodel.apiKey');
    runtime.config.update({ llm: { provider: 'freemodel' } });

    const result = await router.handle({ method: 'llm.test', params: {} });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.result.ok, false);
    assert.equal(result.result.provider, 'freemodel');
    assert.equal(result.result.model, runtime.config.get().llm.plannerModel);
    assert.ok(result.result.durationMs >= 0);
    assert.match(result.result.message, /No API key is saved for freemodel/);
  });

  it('keeps recognized local tasks working when the saved provider has no quota', async () => {
    await router.handle({ method: 'config.update', params: { llm: { provider: 'freemodel' } } });
    await router.handle({
      method: 'secrets.freemodel.set',
      params: { value: 'fm_test_key_no_network_call' },
    });

    const completed = runtime.bus.waitFor('task.completed', 5000);
    const submitted = await router.handle({
      method: 'task.submit',
      params: { instruction: 'What system am I on?', source: 'text' },
    });
    assert.equal(submitted.ok, true);
    const outcome = await completed;
    const task = runtime.tasks.find(outcome.taskId);

    assert.equal(outcome.type, 'task.completed');
    assert.ok(task?.steps.some((step) => step.tool === 'system.getInfo'));
    assert.match(task?.summary ?? '', /macOS|Darwin|arm64|Apple|Intel/i);
  });

  it('sets, reports, and deletes a key without writing it to configuration', async () => {
    const value = 'test-key-not-a-real-credential';
    const set = await router.handle({
      method: 'secrets.google.set',
      params: { value },
    });
    assert.deepEqual(set, { ok: true, result: { configured: true, persistent: false } });

    const status = await router.handle({ method: 'secrets.google.status', params: {} });
    assert.deepEqual(status, { ok: true, result: { configured: true, persistent: false } });
    assert.equal(await runtime.secrets.get('google.apiKey'), value);
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').includes(value), false);

    const remove = await router.handle({ method: 'secrets.google.delete', params: {} });
    assert.deepEqual(remove, { ok: true, result: { configured: false, persistent: false } });
    assert.equal(await runtime.secrets.get('google.apiKey'), undefined);
  });

  it('keeps a FreeModel key separate and changes providers without a restart', async () => {
    const value = 'fm_test_key_not_a_real_credential';
    runtime.config.update({ llm: { provider: 'freemodel' } });

    const set = await router.handle({ method: 'secrets.freemodel.set', params: { value } });
    assert.deepEqual(set, { ok: true, result: { configured: true, persistent: false } });
    assert.equal(await runtime.secrets.get('freemodel.apiKey'), value);
    assert.equal(await runtime.secrets.get('google.apiKey'), undefined);
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').includes(value), false);

    const status = await router.handle({ method: 'secrets.freemodel.status', params: {} });
    assert.deepEqual(status, { ok: true, result: { configured: true, persistent: false } });
    const remove = await router.handle({ method: 'secrets.freemodel.delete', params: {} });
    assert.deepEqual(remove, { ok: true, result: { configured: false, persistent: false } });
    assert.equal(await runtime.secrets.get('freemodel.apiKey'), undefined);
  });

  it('keeps a session-only FreeModel key in memory even when native storage is enabled', async () => {
    const value = 'fm_test_session_only_key';
    const nativeDir = tempDir('samix-session-secret-store-');
    const nativeRuntime = createRuntime({
      dataDir: nativeDir.dir,
      logToStderr: false,
      nativeCredentialStore: true,
    });
    const nativeRouter = new RpcRouter(nativeRuntime);
    try {
      nativeRuntime.config.update({ llm: { provider: 'freemodel' } });
      const set = await nativeRouter.handle({
        method: 'secrets.freemodel.session.set',
        params: { value },
      });
      assert.deepEqual(set, { ok: true, result: { configured: true, persistent: false } });
      assert.equal(await nativeRuntime.secrets.get('freemodel.apiKey'), value);
      assert.equal(fs.readFileSync(path.join(nativeDir.dir, 'config.json'), 'utf8').includes(value), false);

      const remove = await nativeRouter.handle({
        method: 'secrets.freemodel.session.delete',
        params: {},
      });
      assert.deepEqual(remove, { ok: true, result: { configured: false, persistent: false } });
      assert.equal(await nativeRuntime.secrets.get('freemodel.apiKey'), undefined);
    } finally {
      nativeRuntime.shutdown();
      nativeDir.cleanup();
    }
  });

  it('reports the selected provider during the initial credential check', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousFreeModelKey = process.env.FREEMODEL_API_KEY;
    const storage = tempDir('samix-startup-freemodel-status-');
    process.env.NODE_ENV = 'development';
    process.env.FREEMODEL_API_KEY = 'fm_test_startup_credential';

    const selectedRuntime = createRuntime({ dataDir: storage.dir, logToStderr: false });
    selectedRuntime.config.update({ llm: { provider: 'freemodel' } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    try {
      const llm = selectedRuntime.agent.status().subsystems.find((item) => item.name === 'llm');
      assert.equal(llm?.status, 'ready');
      assert.match(llm?.detail ?? '', /^freemodel:/);
    } finally {
      selectedRuntime.shutdown();
      storage.cleanup();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousFreeModelKey === undefined) delete process.env.FREEMODEL_API_KEY;
      else process.env.FREEMODEL_API_KEY = previousFreeModelKey;
    }
  });

  it('rejects malformed keys at the shared protocol boundary', () => {
    const parsed = parseRequest({
      kind: 'request',
      id: 'test',
      method: 'secrets.google.set',
      params: { value: 'short' },
    });
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.equal(parsed.error.code, 'INVALID_INPUT');

    const badSessionKey = parseRequest({
      kind: 'request',
      id: 'test-session',
      method: 'secrets.freemodel.session.set',
      params: { value: 'not-a-freemodel-key' },
    });
    assert.equal(badSessionKey.ok, false);
    if (!badSessionKey.ok) assert.equal(badSessionKey.error.code, 'INVALID_INPUT');
  });

  it('clears persisted task history through the same RPC used by the Activity pane', async () => {
    runtime.tasks.create('Open a fixture app', 'text', 'controlled');
    runtime.tasks.setStatus('completed', { summary: 'Fixture complete.' });
    runtime.tasks.clearCurrent();

    const before = await router.handle({ method: 'task.history', params: { limit: 20 } });
    assert.equal(before.ok, true);
    if (before.ok) assert.equal(before.result.length, 1);

    const cleared = await router.handle({ method: 'task.history.clear', params: {} });
    assert.deepEqual(cleared, { ok: true, result: { cleared: 1 } });
    assert.deepEqual(runtime.tasks.recent(20), []);
  });

  it('refuses new work when a newer task history file cannot be safely updated', () => {
    const storage = tempDir('samix-future-task-history-');
    const file = path.join(storage.dir, 'tasks.json');
    const future = { schemaVersion: 999, history: [], current: null };
    fs.writeFileSync(file, JSON.stringify(future));
    const protectedRuntime = createRuntime({ dataDir: storage.dir, logToStderr: false });
    try {
      assert.throws(
        () => protectedRuntime.agent.submit('Open Safari', 'text'),
        /task history is unavailable/,
      );
      assert.equal(
        protectedRuntime.agent.status().subsystems.find((item) => item.name === 'task history')
          ?.status,
        'error',
      );
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), future);
    } finally {
      protectedRuntime.shutdown();
      storage.cleanup();
    }
  });
});
