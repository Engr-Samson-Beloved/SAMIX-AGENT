#!/usr/bin/env node
/** Smoke the exact Node/core files staged into a Tauri package. */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IPC_PROTOCOL_VERSION } from '../packages/shared/dist/index.js';
import { SnapshotSchema } from '../packages/core/dist/tools/desktop/protocol.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stagedResources = path.join(root, 'apps/desktop/src-tauri/target/runtime-resources');
const appResources = path.join(
  root,
  'apps/desktop/src-tauri/target/release/bundle/macos/SAMIX Agent.app/Contents/Resources',
);
const bundledApp = process.argv.includes('--bundle');
const resources = bundledApp ? appResources : stagedResources;
const node =
  process.platform === 'win32'
    ? path.join(resources, 'node/node.exe')
    : path.join(resources, 'node/bin/node');
const entry = path.join(resources, 'core/main.js');

for (const file of [node, entry]) {
  if (!fs.existsSync(file)) throw new Error(`Packaged runtime is missing: ${file}`);
}

if (process.platform === 'darwin') {
  const provider = bundledApp
    ? path.join(resources, '../Helpers/SamixAccessibility.app/Contents/MacOS/samix-accessibility')
    : path.join(resources, 'mac/SamixAccessibility.app/Contents/MacOS/samix-accessibility');
  if (!fs.existsSync(provider)) throw new Error(`Packaged runtime is missing: ${provider}`);
  const response = spawnSync(provider, [], {
    input: `${JSON.stringify({ id: 'smoke', op: 'ping', params: {} })}\n`,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, SAMIX_AX_TEST_MODE: '1' },
  });
  if (response.error) throw response.error;
  const frame = JSON.parse(response.stdout.trim());
  if (
    frame.id !== 'smoke' ||
    frame.ok !== true ||
    frame.data?.protocolVersion !== 1 ||
    typeof frame.data.uia !== 'boolean'
  ) {
    throw new Error(`Packaged Accessibility helper handshake failed: ${response.stdout}`);
  }
  console.log('Packaged SAMIX Accessibility helper starts and speaks protocol v1.');

  const controlProbe = spawn(provider, [], {
    env: { ...process.env, SAMIX_AX_TEST_MODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const controlReplies = new Map();
  const controlWaiters = new Map();
  let controlBuffer = '';
  controlProbe.stdout.setEncoding('utf8');
  controlProbe.stdout.on('data', (chunk) => {
    controlBuffer += chunk;
    let newline = controlBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = controlBuffer.slice(0, newline);
      controlBuffer = controlBuffer.slice(newline + 1);
      if (line.trim()) {
        const frame = JSON.parse(line);
        const waiter = controlWaiters.get(String(frame.id));
        if (waiter) {
          controlWaiters.delete(String(frame.id));
          waiter(frame);
        } else {
          controlReplies.set(String(frame.id), frame);
        }
      }
      newline = controlBuffer.indexOf('\n');
    }
  });
  const controlResponse = (id) =>
    new Promise((resolve, reject) => {
      const key = String(id);
      const ready = controlReplies.get(key);
      if (ready) {
        controlReplies.delete(key);
        resolve(ready);
        return;
      }
      const timer = setTimeout(() => {
        controlWaiters.delete(key);
        reject(new Error(`Timed out waiting for packaged Accessibility frame ${key}.`));
      }, 5_000);
      controlWaiters.set(key, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });

  try {
    controlProbe.stdin.write(`${JSON.stringify({ id: 'control-arm', op: 'test.controlArm' })}\n`);
    const armed = await controlResponse('control-arm');
    if (!armed.ok || armed.data?.armed !== true) {
      throw new Error(
        `Packaged Accessibility helper could not arm the stop probe: ${JSON.stringify(armed)}`,
      );
    }
    controlProbe.stdin.write(
      `${JSON.stringify({ id: 'control-active', op: 'test.controlWait' })}\n`,
    );
    const active = controlResponse('control-active');
    controlProbe.stdin.write(`${JSON.stringify({ id: 'control-stop', op: 'stop' })}\n`);
    const stopped = await controlResponse('control-stop');
    const cancelled = await active;
    if (
      !stopped.ok ||
      stopped.data?.released?.keys?.includes(55) !== true ||
      stopped.data?.released?.buttons?.includes('left') !== true ||
      cancelled.ok ||
      cancelled.error?.code !== 'USER_CANCELLED'
    ) {
      throw new Error(
        `Packaged Accessibility Stop did not cancel and release tracked input: ${JSON.stringify({ stopped, cancelled })}`,
      );
    }
    console.log(
      'Packaged Accessibility Stop cancels an in-flight action and releases tracked keys/buttons.',
    );
    controlProbe.stdin.write(`${JSON.stringify({ id: 'control-shutdown', op: 'shutdown' })}\n`);
    const shutdownFrame = await controlResponse('control-shutdown');
    if (!shutdownFrame.ok)
      throw new Error('Packaged Accessibility helper did not shut down cleanly.');
    controlProbe.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Packaged Accessibility helper did not exit.')),
        3_000,
      );
      controlProbe.once('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    if (code !== 0) throw new Error(`Packaged Accessibility helper exited with code ${code}.`);
  } finally {
    if (controlProbe.exitCode === null) controlProbe.kill('SIGTERM');
  }

  const snapshotProbe = spawnSync(provider, [], {
    input: `${JSON.stringify({
      id: 'snapshot-smoke',
      op: 'snapshot',
      params: { maxDepth: 2, maxNodes: 20, timeoutMs: 500 },
    })}\n`,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, SAMIX_AX_TEST_MODE: '1' },
  });
  if (snapshotProbe.error) throw snapshotProbe.error;
  const snapshotFrame = JSON.parse(snapshotProbe.stdout.trim());
  if (snapshotFrame.id !== 'snapshot-smoke') {
    throw new Error(
      `Packaged Accessibility snapshot response had the wrong id: ${snapshotProbe.stdout}`,
    );
  }
  if (snapshotFrame.ok) {
    const parsed = SnapshotSchema.safeParse(snapshotFrame.data);
    if (!parsed.success) {
      throw new Error(
        `Packaged Accessibility snapshot did not match the core protocol: ${JSON.stringify(parsed.error.issues)}`,
      );
    }
    console.log(
      `Packaged Accessibility snapshot returned ${parsed.data.elements.length} element(s).`,
    );
  } else if (
    snapshotFrame.error?.code === 'UNSUPPORTED_PLATFORM' &&
    /macOS Accessibility permission is missing/.test(snapshotFrame.error.message)
  ) {
    console.log(
      'Packaged Accessibility snapshot fails closed with the expected permission message.',
    );
  } else if (snapshotFrame.error?.code === 'WINDOW_NOT_FOUND') {
    console.log('Packaged Accessibility snapshot reports that no ordinary app window is open.');
  } else {
    throw new Error(`Packaged Accessibility snapshot failed unexpectedly: ${snapshotProbe.stdout}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samix-packaged-smoke-'));
fs.writeFileSync(
  path.join(dataDir, 'config.json'),
  JSON.stringify({
    schemaVersion: 1,
    llm: {
      provider: 'freemodel',
      plannerModel: 'gpt-6.2-astra',
      fastModel: 'deepseek-v4.1-flash-1017',
      visionModel: 'deepseek-v4.1-flash-1017',
    },
  }),
);
const env = { ...process.env, NODE_ENV: 'production', SAMIX_LOG_STDERR: '0' };
delete env['GEMINI_API_KEY'];
delete env['FREEMODEL_API_KEY'];
const child = spawn(node, [entry, '--data-dir', dataDir], {
  cwd: resources,
  env,
  stdio: ['pipe', 'pipe', 'pipe'],
});
const pending = new Map();
const stderr = [];
let sequence = 0;

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.kind !== 'response') return;
  const resolve = pending.get(frame.id);
  if (resolve) {
    pending.delete(frame.id);
    resolve(frame);
  }
});
readline.createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line));

function request(method, params = {}) {
  const id = `package_${(sequence += 1)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}. ${stderr.join('\n')}`));
    }, 10_000);
    pending.set(id, (frame) => {
      clearTimeout(timer);
      resolve(frame);
    });
    child.stdin.write(`${JSON.stringify({ kind: 'request', id, method, params })}\n`);
  });
}

async function waitForTask(taskId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await request('task.get', { taskId });
    if (!response.ok) throw new Error(`Could not read packaged task ${taskId}.`);
    const task = response.result;
    if (task && ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status)) {
      return task;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Packaged task ${taskId} did not reach a terminal state.`);
}

async function waitForConfirmation(taskId, timeoutMs = 10_000, allowTaskToFinish = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await request('status.get');
    if (!response.ok) throw new Error('Could not read packaged agent status.');
    const pending = response.result.pendingConfirmation;
    if (pending?.taskId === taskId) return pending;
    const task = await request('task.get', { taskId });
    if (!task.ok || !task.result) {
      throw new Error(`Could not inspect packaged task ${taskId}: ${JSON.stringify(task)}`);
    }
    if (['completed', 'failed', 'cancelled'].includes(task.result.status)) {
      if (allowTaskToFinish) return undefined;
      throw new Error(
        `Packaged close task ended before requesting confirmation: ${JSON.stringify(task)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Packaged close task ${taskId} did not request confirmation.`);
}

try {
  const handshake = await request('handshake', { protocolVersion: IPC_PROTOCOL_VERSION });
  if (!handshake.ok)
    throw new Error(`Packaged core handshake failed: ${JSON.stringify(handshake.error)}`);

  const migratedConfig = await request('config.get');
  if (
    !migratedConfig.ok ||
    migratedConfig.result.schemaVersion !== 2 ||
    migratedConfig.result.llm.provider !== 'freemodel' ||
    migratedConfig.result.llm.plannerModel !== 'gpt-6.2-astra' ||
    migratedConfig.result.llm.fastModel !== 'glm-5.3-flash' ||
    migratedConfig.result.llm.visionModel !== 'gpt-6.2-astra'
  ) {
    throw new Error(
      `Packaged config migration did not replace only the retired defaults: ${JSON.stringify(migratedConfig)}`,
    );
  }
  console.log(
    'Packaged core migrated retired FreeModel IDs while preserving planner/provider settings.',
  );

  const status = await request('secrets.google.status');
  if (!status.ok || status.result.persistent !== false) {
    throw new Error('Packaged development smoke expected an empty, ephemeral credential store.');
  }

  const set = await request('secrets.google.set', { value: 'packaged-test-key' });
  if (!set.ok || set.result.configured !== true)
    throw new Error('Packaged core could not set a test credential.');
  const remove = await request('secrets.google.delete');
  if (!remove.ok || remove.result.configured !== false)
    throw new Error('Packaged core could not remove a test credential.');

  const firstTaskStartedAt = performance.now();
  const firstTaskResponse = await request('task.submit', {
    instruction: 'What system am I on?',
    source: 'text',
  });
  if (!firstTaskResponse.ok) throw new Error('Packaged core did not accept a read-only task.');
  const firstTask = await waitForTask(firstTaskResponse.result.taskId);
  const firstTaskDurationMs = Math.round(performance.now() - firstTaskStartedAt);
  if (
    firstTask.status !== 'completed' ||
    !firstTask.steps.some(
      (step) =>
        step.tool === 'system.getInfo' &&
        step.status === 'succeeded' &&
        step.verification?.status === 'not-applicable',
    )
  ) {
    throw new Error(
      `Packaged read-only task did not complete and return its observation: ${JSON.stringify(firstTask)}`,
    );
  }
  console.log(
    `Packaged core completed “What system am I on?” via system.getInfo in ${firstTaskDurationMs}ms, without an LLM request.`,
  );

  const screenshotTaskResponse = await request('task.submit', {
    instruction: 'Take a screenshot of my current screen',
    source: 'text',
  });
  if (!screenshotTaskResponse.ok)
    throw new Error('Packaged core did not accept the desktop screenshot capability check.');
  const screenshotTask = await waitForTask(screenshotTaskResponse.result.taskId);
  if (
    screenshotTask.status !== 'completed' ||
    screenshotTask.steps.length !== 0 ||
    !/cannot capture your desktop yet/i.test(screenshotTask.summary ?? '')
  ) {
    throw new Error(
      `Packaged core sent a desktop screenshot request to an unsupported action: ${JSON.stringify(screenshotTask)}`,
    );
  }
  console.log(
    'Packaged core refused a desktop screenshot without sending a keyboard shortcut or requesting screen access.',
  );

  const stopTaskResponse = await request('task.submit', {
    instruction: 'close Safari',
    source: 'text',
  });
  if (!stopTaskResponse.ok)
    throw new Error('Packaged core did not accept the confirmation fixture.');
  const pendingConfirmation = await waitForConfirmation(stopTaskResponse.result.taskId);
  if (pendingConfirmation.tool !== 'app.close') {
    throw new Error(`Expected app.close confirmation, received ${pendingConfirmation.tool}.`);
  }
  const stop = await request('agent.emergencyStop');
  if (
    !stop.ok ||
    !stop.result.stopped ||
    stop.result.cancelledTaskId !== stopTaskResponse.result.taskId
  ) {
    throw new Error(`Packaged Stop did not cancel the pending task: ${JSON.stringify(stop)}`);
  }
  const stoppedTask = await waitForTask(stopTaskResponse.result.taskId);
  if (stoppedTask.status !== 'cancelled') {
    throw new Error(`Packaged Stop left the confirmation task ${stoppedTask.status}.`);
  }
  const resume = await request('agent.resume');
  if (!resume.ok || resume.result.stopped) {
    throw new Error(`Packaged Resume did not clear the stop latch: ${JSON.stringify(resume)}`);
  }

  const resumedTaskResponse = await request('task.submit', {
    instruction: 'What operating system is this computer running?',
    source: 'text',
  });
  if (!resumedTaskResponse.ok) throw new Error('Packaged core rejected work after Resume.');
  const resumedTask = await waitForTask(resumedTaskResponse.result.taskId);
  if (resumedTask.status !== 'completed') {
    throw new Error(`Packaged core did not complete a task after Resume: ${resumedTask.status}.`);
  }
  console.log(
    'Packaged Stop cancelled a pending confirmation; Resume accepted and completed the next task.',
  );

  const scheduleTaskResponse = await request('task.submit', {
    instruction: 'every weekday at 9:00 am, open Calculator',
    source: 'text',
  });
  if (!scheduleTaskResponse.ok) throw new Error('Packaged core rejected the schedule fixture.');
  const scheduleTask = await waitForTask(scheduleTaskResponse.result.taskId);
  const scheduleStep = scheduleTask.steps.find((step) => step.tool === 'scheduler.create');
  const scheduledJob = scheduleStep?.result?.data;
  if (
    scheduleTask.status !== 'completed' ||
    scheduleStep?.status !== 'succeeded' ||
    scheduleStep.verification?.status !== 'verified' ||
    !scheduledJob?.id
  ) {
    throw new Error(
      `Packaged scheduler did not save and verify the schedule: ${JSON.stringify(scheduleTask)}`,
    );
  }
  const savedJobs = JSON.parse(fs.readFileSync(path.join(dataDir, 'schedules.json'), 'utf8'));
  if (!Array.isArray(savedJobs) || !savedJobs.some((job) => job.id === scheduledJob.id)) {
    throw new Error('Packaged scheduler did not persist the verified job.');
  }
  console.log('Packaged scheduler created, verified, and persisted a weekday job.');

  if (process.argv.includes('--desktop-fixture')) {
    if (process.platform !== 'darwin') {
      throw new Error('The --desktop-fixture option requires macOS.');
    }
    const launchTaskResponse = await request('task.submit', {
      instruction: 'open Calculator',
      source: 'text',
    });
    if (!launchTaskResponse.ok) throw new Error('Packaged core rejected the app launch fixture.');
    const pendingLaunch = await waitForConfirmation(launchTaskResponse.result.taskId, 10_000, true);
    if (pendingLaunch) {
      const confirmationMentionsCalculator = JSON.stringify(pendingLaunch).includes('Calculator');
      if (pendingLaunch.tool !== 'app.launch' || !confirmationMentionsCalculator) {
        throw new Error(
          `Unexpected confirmation for packaged app launch: ${JSON.stringify(pendingLaunch)}`,
        );
      }
      const approved = await request('confirmation.respond', {
        id: pendingLaunch.id,
        approved: true,
        approveRemainingInTask: false,
      });
      if (!approved.ok || !approved.result.accepted) {
        throw new Error(
          `Packaged app launch confirmation was not accepted: ${JSON.stringify(approved)}`,
        );
      }
    }
    const launchTask = await waitForTask(launchTaskResponse.result.taskId);
    const launchStep = launchTask.steps.find((step) => step.tool === 'app.launch');
    if (
      launchTask.status !== 'completed' ||
      launchStep?.status !== 'succeeded' ||
      launchStep.verification?.status !== 'verified'
    ) {
      throw new Error(
        `Packaged app.launch did not verify Calculator: ${JSON.stringify(launchTask)}`,
      );
    }
    console.log('Packaged app.launch opened or found Calculator and verified its running process.');
  }

  const taskProbe = `
    const { TaskManager } = await import(process.env.SAMIX_TASK_MANAGER_URL);
    const file = process.env.SAMIX_TASK_HISTORY_FILE;
    const manager = new TaskManager({ file });
    manager.clearHistory();
    const task = manager.create('Packaged recovery fixture', 'text', 'controlled');
    manager.setStatus('planning');
    manager.setSteps([{
      id: 'fixture_step', index: 0, description: 'Run the fixture action',
      tool: 'app.launch', input: { name: 'fixture' }, status: 'running', attempts: 1,
      startedAt: new Date().toISOString(),
    }]);
    manager.setStatus('executing');
    const restarted = new TaskManager({ file });
    const recovered = restarted.recent(10)[0];
    if (restarted.hasActiveTask || recovered?.id !== task.id || recovered.status !== 'interrupted') {
      throw new Error('An active task was not recovered as interrupted.');
    }
    if (recovered.steps[0]?.status !== 'cancelled') {
      throw new Error('An in-flight step was not marked cancelled.');
    }
    if (restarted.clearHistory() !== 1 || new TaskManager({ file }).recent(10).length !== 0) {
      throw new Error('Saved task history did not clear.');
    }
    process.stdout.write('Packaged task history survived restart, interrupted in-flight work, and cleared.\\n');
  `;
  const taskResult = spawnSync(node, ['--input-type=module', '--eval', taskProbe], {
    cwd: resources,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...env,
      SAMIX_TASK_MANAGER_URL: new URL(
        './core/agent/task-manager.js',
        pathToFileURL(`${resources}/`),
      ).href,
      SAMIX_TASK_HISTORY_FILE: path.join(dataDir, 'tasks.json'),
    },
  });
  if (taskResult.error) throw taskResult.error;
  if (taskResult.status !== 0) {
    throw new Error(
      `Packaged task history smoke failed: ${taskResult.stderr || taskResult.stdout}`,
    );
  }
  console.log(taskResult.stdout.trim());

  const shutdown = await request('agent.shutdown');
  if (!shutdown.ok) throw new Error('Packaged core did not acknowledge shutdown.');
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdin.end();
  const exitCode = await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Packaged core did not exit.')), 3_000),
    ),
  ]);
  if (exitCode !== 0) throw new Error(`Packaged core exited with code ${exitCode}.`);
  console.log(
    'Packaged Node runtime, core imports, handshake, credential RPC, and shutdown passed.',
  );
} finally {
  if (child.exitCode === null) child.kill('SIGTERM');
  fs.rmSync(dataDir, { recursive: true, force: true });
}
