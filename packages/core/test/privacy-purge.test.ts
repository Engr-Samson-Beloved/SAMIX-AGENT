import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createRuntime, RpcRouter } from '../dist/index.js';
import { tempDir } from './helpers.ts';

describe('local activity purge', () => {
  it('clears task history, diagnostics, audit and SAMIX cache while preserving settings and keys', async () => {
    const storage = tempDir('samix-privacy-purge-');
    const runtime = createRuntime({ dataDir: storage.dir, logToStderr: false });
    const router = new RpcRouter(runtime);
    const cacheFile = path.join(runtime.paths.cacheDir, 'screenshots', 'fixture.png');
    const samixProfileFile = path.join(runtime.paths.cacheDir, 'browser-profile', 'fixture');
    const dataSentinel = 'private computer-derived fixture content';

    try {
      await runtime.secrets.set('freemodel.apiKey', 'fm_fixture_private_key_123456');
      runtime.tasks.create(dataSentinel, 'text', 'controlled');
      runtime.tasks.setStatus('completed', { summary: dataSentinel });
      runtime.tasks.clearCurrent();
      runtime.logger.scoped('purge-test').info(dataSentinel);

      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.mkdirSync(path.dirname(samixProfileFile), { recursive: true });
      fs.writeFileSync(cacheFile, dataSentinel);
      fs.writeFileSync(samixProfileFile, dataSentinel);
      fs.writeFileSync(runtime.paths.logFile, dataSentinel);
      fs.writeFileSync(`${runtime.paths.logFile}.1`, dataSentinel);
      fs.writeFileSync(runtime.paths.auditFile, dataSentinel);

      // Purge is limited to activity. Preferences, scheduled actions, paired
      // devices and provider credentials each have separate controls.
      fs.writeFileSync(
        runtime.paths.schedulesFile,
        JSON.stringify([{ instruction: dataSentinel }]),
      );
      fs.writeFileSync(runtime.paths.phoneDevicesFile, JSON.stringify({ fixture: dataSentinel }));
      const configBefore = fs.readFileSync(runtime.paths.configFile, 'utf8');

      const response = await router.handle({ method: 'privacy.activity.clear', params: {} });

      assert.equal(response.ok, true);
      if (!response.ok) return;
      assert.deepEqual(response.result, {
        completed: true,
        taskRecordsRemoved: 1,
        diagnosticLogFilesCleared: 2,
        auditLogCleared: true,
        cachedArtifactsCleared: true,
        sessionContextCleared: true,
        failures: [],
      });
      assert.deepEqual(runtime.tasks.recent(20), []);
      assert.deepEqual(runtime.logger.tail(20), []);
      assert.equal(fs.statSync(runtime.paths.logFile).size, 0);
      assert.equal(fs.existsSync(`${runtime.paths.logFile}.1`), false);
      assert.equal(
        fs.existsSync(runtime.paths.auditFile) ? fs.statSync(runtime.paths.auditFile).size : 0,
        0,
      );
      assert.equal(fs.existsSync(runtime.paths.cacheDir), false);
      assert.equal(fs.readFileSync(runtime.paths.configFile, 'utf8'), configBefore);
      assert.equal(await runtime.secrets.get('freemodel.apiKey'), 'fm_fixture_private_key_123456');
      assert.match(
        fs.readFileSync(runtime.paths.schedulesFile, 'utf8'),
        /private computer-derived/,
      );
      assert.match(
        fs.readFileSync(runtime.paths.phoneDevicesFile, 'utf8'),
        /private computer-derived/,
      );
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      storage.cleanup();
    }
  });

  it('refuses to clear activity while an action is still running', async () => {
    const storage = tempDir('samix-privacy-purge-active-');
    const runtime = createRuntime({ dataDir: storage.dir, logToStderr: false });
    try {
      runtime.tasks.create('keep this active task', 'text', 'controlled');

      await assert.rejects(runtime.clearLocalActivity(), /current task to finish/i);

      assert.equal(runtime.tasks.activeTask?.instruction, 'keep this active task');
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      storage.cleanup();
    }
  });
});
