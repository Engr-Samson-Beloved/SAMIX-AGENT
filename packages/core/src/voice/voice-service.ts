import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { AgentEvent } from '@samix/shared';
import type { EventBus } from '../events/event-bus.js';
import type { Logger } from '../observability/logger.js';

export type VoiceState = 'idle' | 'starting' | 'listening';
type EventPayload = AgentEvent extends infer Event
  ? Event extends { at: string }
    ? Omit<Event, 'at'>
    : never
  : never;

export interface VoiceTranscript {
  readonly text: string;
  readonly durationMs: number;
}

interface VoiceResponse {
  readonly id?: string;
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: { readonly message?: string };
}

interface VoiceEvent {
  readonly event?: string;
  readonly text?: string;
  readonly message?: string;
}

interface PendingRequest {
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Supervises the bundled, local macOS Speech helper.
 *
 * Audio stays in the helper's memory. It is not written to disk or passed to a
 * model provider. The helper is required to use on-device recognition and
 * refuses to start when the selected locale cannot do that.
 */
export class VoiceService {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private counter = 0;
  private generation = 0;
  private currentState: VoiceState = 'idle';
  private disposed = false;

  constructor(
    private readonly options: {
      readonly command: string | undefined;
      readonly args?: readonly string[];
      readonly microphoneDisabled: () => boolean;
      readonly bus: EventBus;
      readonly logger: Logger;
    },
  ) {}

  get available(): boolean {
    return this.options.command !== undefined;
  }

  get state(): VoiceState {
    return this.currentState;
  }

  async start(): Promise<{ listening: true }> {
    if (!this.available) {
      throw new Error('Local push-to-talk is not available in this build.');
    }
    if (this.options.microphoneDisabled()) {
      throw new Error('Microphone access is disabled in SAMIX Settings.');
    }
    if (this.disposed) throw new Error('Voice capture has stopped because SAMIX is closing.');
    if (this.currentState !== 'idle') throw new Error('Voice capture is already active.');

    const generation = ++this.generation;
    this.currentState = 'starting';
    try {
      await this.request('start', {}, 90_000);
      if (generation !== this.generation) {
        throw new Error('Voice capture was cancelled before the microphone became active.');
      }
      this.currentState = 'listening';
      this.emit({ type: 'agent.listening' });
      this.emit({ type: 'agent.transcription.started' });
      this.options.logger.info('local push-to-talk started');
      return { listening: true };
    } catch (cause) {
      if (generation === this.generation) this.currentState = 'idle';
      throw cause;
    }
  }

  async stop(): Promise<VoiceTranscript> {
    if (this.currentState !== 'listening') throw new Error('Voice capture is not listening.');
    if (this.options.microphoneDisabled()) {
      await this.cancel();
      throw new Error('Microphone access was disabled, so the recording was discarded.');
    }

    try {
      const result = await this.request('stop', {}, 20_000);
      const data = asRecord(result);
      const transcript = {
        text: typeof data['text'] === 'string' ? data['text'] : '',
        durationMs:
          typeof data['durationMs'] === 'number' && Number.isFinite(data['durationMs'])
            ? Math.max(0, data['durationMs'])
            : 0,
      };
      this.currentState = 'idle';
      if (transcript.text.trim() !== '') {
        this.emit({
          type: 'agent.transcription.completed',
          text: transcript.text,
          durationMs: transcript.durationMs,
        });
      }
      this.options.logger.info('local push-to-talk stopped', {
        durationMs: transcript.durationMs,
        recognized: transcript.text.trim() !== '',
      });
      return transcript;
    } catch (cause) {
      this.currentState = 'idle';
      this.emit({
        type: 'agent.transcription.failed',
        message: cause instanceof Error ? cause.message : String(cause),
      });
      throw cause;
    }
  }

  async cancel(): Promise<{ cancelled: true }> {
    if (this.currentState === 'idle') return { cancelled: true };
    this.generation += 1;
    this.currentState = 'idle';
    try {
      if (this.child) await this.request('cancel', {}, 5_000);
    } finally {
      this.emit({ type: 'agent.transcription.cancelled' });
    }
    return { cancelled: true };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const child = this.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    try {
      await this.request('shutdown', {}, 1_500);
      child.stdin.end();
    } catch {
      child.kill('SIGTERM');
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 750))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    this.child = undefined;
    this.currentState = 'idle';
  }

  private emit(event: EventPayload): void {
    this.options.bus.emit({ ...event, at: new Date().toISOString() } as AgentEvent);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const command = this.options.command;
    if (!command) throw new Error('Local voice capture is not available in this build.');
    const child = spawn(command, [...(this.options.args ?? [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => this.receive(line));
    child.stderr.resume();
    child.once('error', (error) => this.rejectAll(error));
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      this.rejectAll(new Error(`The local voice helper exited (${code ?? signal ?? 'unknown'}).`));
      if (this.currentState !== 'idle' && !this.disposed) {
        this.currentState = 'idle';
        this.emit({
          type: 'agent.transcription.failed',
          message: 'The local voice helper stopped unexpectedly. No audio was sent to a provider.',
        });
      }
    });
    return child;
  }

  private receive(line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.options.logger.warn('ignored an invalid local voice frame');
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    const record = frame as VoiceResponse & VoiceEvent;
    if (record.event === 'partial' && typeof record.text === 'string') {
      this.emit({ type: 'agent.transcription.partial', text: record.text });
      return;
    }
    if (record.event === 'failure') {
      this.currentState = 'idle';
      this.emit({
        type: 'agent.transcription.failed',
        message: record.message ?? 'On-device speech recognition stopped unexpectedly.',
      });
      return;
    }
    if (typeof record.id !== 'string') return;
    const pending = this.pending.get(record.id);
    if (!pending) return;
    this.pending.delete(record.id);
    clearTimeout(pending.timer);
    if (record.ok === true) pending.resolve(record.data);
    else pending.reject(new Error(record.error?.message ?? 'Local voice recognition failed.'));
  }

  private request(
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.ensureChild();
    const id = `voice_${++this.counter}_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Local voice ${op} timed out.`));
        child.kill('SIGTERM');
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, op, params })}\n`, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        reject(error);
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
