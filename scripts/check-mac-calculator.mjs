#!/usr/bin/env node
/**
 * Exercise the packaged macOS Accessibility helper against Calculator.
 *
 * The probe is entirely local. It does not start SAMIX's planner, read a
 * provider credential, or access user files. Without --run it only checks the
 * helper's Accessibility permission and exits before opening Calculator.
 * With --run it focuses Calculator, clears the display through an accessible
 * control, enters the synthetic expression `2 + 2`, and verifies the displayed
 * result through a fresh Accessibility snapshot.
 *
 * Run:
 *   node scripts/check-mac-calculator.mjs
 *   node scripts/check-mac-calculator.mjs --run
 */

import { spawn, spawnSync } from 'node:child_process';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = path.join(
  root,
  'apps/desktop/src-tauri/target/release/bundle/macos/SAMIX Agent.app',
);
const provider = path.join(
  bundle,
  'Contents/Helpers/SamixAccessibility.app/Contents/MacOS/samix-accessibility',
);
const executeFile = promisify(execFile);
const runActions = process.argv.includes('--run');

if (process.platform !== 'darwin') {
  console.error('This check runs on macOS only.');
  process.exit(1);
}
if (!fs.existsSync(provider)) {
  console.error(`Packaged Accessibility helper is missing: ${provider}`);
  console.error('Build the app first with `./node_modules/.bin/tauri build --bundles app`.');
  process.exit(1);
}

const env = { ...process.env };
delete env['SAMIX_AX_TEST_MODE'];
const permissionProbe = spawnSync(provider, [], {
  input: `${JSON.stringify({ id: 'permission-check', op: 'ping', params: {} })}\n`,
  encoding: 'utf8',
  timeout: 10_000,
  // In this mode `ping` calls AXIsProcessTrustedWithOptions(prompt: false).
  // It is the only process we start until permission is confirmed.
  env: { ...env, SAMIX_AX_TEST_MODE: '1' },
});
if (permissionProbe.error) throw permissionProbe.error;
let permissionFrame;
try {
  permissionFrame = JSON.parse(permissionProbe.stdout.trim());
} catch {
  console.error('The packaged Accessibility helper returned an invalid permission response.');
  console.error(permissionProbe.stderr.trim());
  process.exit(1);
}
if (permissionFrame.ok !== true || permissionFrame.data?.uia !== true) {
  console.error('macOS Accessibility permission is not enabled for SAMIX Accessibility.');
  console.error(
    'Enable it under System Settings → Privacy & Security → Accessibility, then restart SAMIX.',
  );
  console.error('This permission check did not open Calculator or request any password.');
  process.exit(2);
}
if (!runActions) {
  console.log('SAMIX Accessibility permission is enabled for the packaged helper.');
  console.log('Run `node scripts/check-mac-calculator.mjs --run` to exercise Calculator locally.');
  process.exit(0);
}

const child = spawn(provider, [], { stdio: ['pipe', 'pipe', 'pipe'], env });
const pending = new Map();
let nextId = 0;
let stderr = '';

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr = `${stderr}${chunk}`.slice(-4_000);
});

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  const resolve = pending.get(String(frame.id));
  if (!resolve) return;
  pending.delete(String(frame.id));
  resolve(frame);
});

child.once('error', (error) => {
  for (const resolve of pending.values()) resolve({ ok: false, error: { message: error.message } });
  pending.clear();
});
child.once('exit', (code) => {
  for (const resolve of pending.values()) {
    resolve({ ok: false, error: { message: `Accessibility helper exited (${code}). ${stderr}` } });
  }
  pending.clear();
});

function request(op, params = {}, timeoutMs = 10_000) {
  const id = `calculator_${++nextId}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for packaged Accessibility operation ${op}.`));
    }, timeoutMs);
    pending.set(id, (frame) => {
      clearTimeout(timer);
      if (frame.ok === true) resolve(frame.data);
      else {
        const error = new Error(frame.error?.message ?? `Accessibility operation ${op} failed.`);
        error.code = frame.error?.code;
        reject(error);
      }
    });
    child.stdin.write(`${JSON.stringify({ id, op, params })}\n`, (error) => {
      if (!error) return;
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCalculator(window) {
  return `${window.processName} ${window.title}`.toLowerCase().includes('calculator');
}

function requireCalculatorWindow(data, expectedHandle) {
  const window = data?.window;
  if (!window || window.handle !== expectedHandle || !isCalculator(window)) {
    throw new Error('The fresh snapshot did not match the focused Calculator window.');
  }
  return window;
}

async function findCalculatorWindow() {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const result = await request('window.list');
    const windows = Array.isArray(result.windows) ? result.windows : [];
    const calculator = windows.find(isCalculator);
    if (calculator) return calculator;
    await wait(250);
  }
  throw new Error('Calculator did not expose an ordinary accessible window within 12 seconds.');
}

async function shutdown() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await request('shutdown', {}, 3_000).catch(() => undefined);
  child.stdin.end();
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

try {
  const beforeLaunch = await request('window.list');
  const existing = Array.isArray(beforeLaunch.windows)
    ? beforeLaunch.windows.find(isCalculator)
    : undefined;
  if (existing) {
    throw new Error(
      'Calculator already has a window open. Close it first so this check cannot clear an existing calculation.',
    );
  }
  await executeFile('/usr/bin/open', ['-a', 'Calculator'], { timeout: 10_000 });
  const target = await findCalculatorWindow();
  const focus = await request('window.focus', { handle: target.handle });
  if (focus.focused !== true || focus.active?.handle !== target.handle) {
    throw new Error('SAMIX could not verify Calculator in the foreground.');
  }

  const initial = await request('snapshot', {
    handle: target.handle,
    maxDepth: 12,
    maxNodes: 500,
    timeoutMs: 1_500,
  });
  requireCalculatorWindow(initial, target.handle);
  const clear = initial.elements.find((element) =>
    ['ac', 'all clear', 'clear'].includes(element.name.trim().toLowerCase()),
  );
  if (!clear || !clear.patterns.includes('invoke')) {
    throw new Error(
      'Calculator did not expose a safe Clear/AC control; no expression was entered.',
    );
  }

  await request('invoke', { handle: target.handle, ref: clear.ref, tree: initial.tree });
  const ready = await request('snapshot', {
    handle: target.handle,
    maxDepth: 12,
    maxNodes: 500,
    timeoutMs: 1_500,
  });
  requireCalculatorWindow(ready, target.handle);

  const active = await request('window.active');
  if (active.active?.handle !== target.handle) {
    throw new Error('Calculator lost foreground focus; no text was sent.');
  }
  await request('type', { handle: target.handle, text: '2+2' });
  await request('pressKey', { keys: 'Return' });
  await wait(250);

  const result = await request('snapshot', {
    handle: target.handle,
    maxDepth: 12,
    maxNodes: 500,
    timeoutMs: 1_500,
  });
  requireCalculatorWindow(result, target.handle);
  const displaysFour = result.elements.some((element) => {
    const value = element.value?.trim();
    const name = element.name.trim();
    return value === '4' || value === '4.0' || name === '4' || name === '4.0';
  });
  if (!displaysFour) {
    throw new Error(
      `Calculator did not expose the result 4 in the fresh snapshot.\n${result.text}`,
    );
  }

  console.log(
    `Verified Calculator handle ${target.handle}: fresh snapshot displayed 4 after 2 + 2.`,
  );
  console.log(
    'The packaged helper ran locally; no LLM request, Keychain access, or personal-file access occurred.',
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await shutdown();
}
