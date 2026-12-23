import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { EventBus, VoiceService } from '../dist/index.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function helperFixture(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'samix-voice-test-'));
  temporaryDirectories.push(directory);
  const file = path.join(directory, 'voice-helper.mjs');
  writeFileSync(
    file,
    `import readline from 'node:readline';
const input = readline.createInterface({ input: process.stdin });
function send(value) { process.stdout.write(JSON.stringify(value) + '\\n'); }
input.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.op === 'start') {
    send({ id: frame.id, ok: true, data: { listening: true } });
    setTimeout(() => send({ event: 'partial', text: 'Hello SAMIX' }), 5);
  } else if (frame.op === 'stop') {
    send({ id: frame.id, ok: true, data: { text: 'Hello SAMIX', durationMs: 640 } });
  } else if (frame.op === 'cancel') {
    send({ id: frame.id, ok: true, data: { cancelled: true } });
  } else if (frame.op === 'shutdown') {
    send({ id: frame.id, ok: true, data: { shutdown: true } });
    input.close();
  }
});
`,
  );
  return file;
}

function service(options: { microphoneDisabled?: boolean } = {}): {
  voice: VoiceService;
  bus: EventBus;
} {
  const bus = new EventBus();
  const voice = new VoiceService({
    command: process.execPath,
    args: [helperFixture()],
    microphoneDisabled: () => options.microphoneDisabled === true,
    bus,
    logger: { info() {}, warn() {} } as never,
  });
  return { voice, bus };
}

describe('local push-to-talk service', () => {
  test('streams local partial text and returns final text without persisting audio', async () => {
    const { voice, bus } = service();
    const partial = bus.waitFor('agent.transcription.partial', 1_000);
    const completed = bus.waitFor('agent.transcription.completed', 1_000);

    assert.deepEqual(await voice.start(), { listening: true });
    assert.equal(voice.state, 'listening');
    assert.equal((await partial).text, 'Hello SAMIX');

    assert.deepEqual(await voice.stop(), { text: 'Hello SAMIX', durationMs: 640 });
    assert.equal((await completed).text, 'Hello SAMIX');
    assert.equal(voice.state, 'idle');
    await voice.dispose();
  });

  test('hard mute blocks capture before the native helper is started', async () => {
    const { voice } = service({ microphoneDisabled: true });
    await assert.rejects(voice.start(), /Microphone access is disabled/);
    assert.equal(voice.state, 'idle');
    await voice.dispose();
  });

  test('cancel discards the transcript and returns to idle', async () => {
    const { voice, bus } = service();
    const cancelled = bus.waitFor('agent.transcription.cancelled', 1_000);
    let completedCount = 0;
    bus.on('agent.transcription.completed', () => {
      completedCount += 1;
    });

    await voice.start();
    assert.deepEqual(await voice.cancel(), { cancelled: true });
    await cancelled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(completedCount, 0);
    assert.equal(voice.state, 'idle');
    await voice.dispose();
  });
});
