import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import {
  IpcRequestFrameSchema,
  parseRequest,
  type AgentEvent,
  type IpcMethod,
} from '@samix/shared';
import type { Runtime } from '../runtime.js';
import type { RpcRouter } from '../rpc/router.js';
import { PHONE_CLIENT_CSS, PHONE_CLIENT_HTML, PHONE_CLIENT_JS } from './phone-client.js';

const PORT_DEFAULT = 18_787;
const PAIR_CODE_TTL_MS = 5 * 60_000;
const PAIR_CODE_MAX_ATTEMPTS = 5;
const PAIR_ATTEMPT_LIMIT = 10;
const PAIR_ATTEMPT_WINDOW_MS = 60_000;
const REQUEST_LIMIT = 120;
const REQUEST_WINDOW_MS = 60_000;
const BODY_LIMIT_BYTES = 64 * 1024;
const MAX_DEVICES = 8;

const PHONE_METHODS = new Set<IpcMethod>([
  'status.get',
  'tools.list',
  'task.submit',
  'task.resume',
  'task.cancel',
  'task.get',
  'task.history',
  'confirmation.respond',
  'agent.emergencyStop',
  'agent.resume',
]);

const DeviceRecordSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(60),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime(),
});
const DeviceFileSchema = z.object({ version: z.literal(1), devices: z.array(DeviceRecordSchema) });
const PairBodySchema = z.object({
  code: z.string().regex(/^\d{8}$/),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .refine((value) => !hasControlCharacters(value)),
});

type DeviceRecord = z.infer<typeof DeviceRecordSchema>;

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

export interface PhoneDeviceSummary {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface PhoneGatewayStatus {
  readonly running: boolean;
  readonly port: number | null;
  readonly localUrl: string | null;
  readonly pairedDevices: number;
}

export interface PhoneGatewayStartedStatus {
  readonly running: true;
  readonly port: number;
  readonly localUrl: string;
  readonly pairedDevices: number;
}

export interface PhoneGatewayStoppedStatus {
  readonly running: false;
  readonly port: null;
  readonly localUrl: null;
  readonly pairedDevices: number;
}

export interface PhonePairingCode {
  readonly code: string;
  readonly expiresAt: string;
}

interface PairingAttempt {
  readonly code: string;
  readonly expiresAt: number;
  failures: number;
}

/**
 * Opt-in phone transport. It binds only to loopback so remote access can be
 * provided by a private HTTPS proxy such as Tailscale Serve. There is no public
 * or LAN listener and no phone method can invoke a tool directly.
 */
export class PhoneGateway {
  private readonly runtime: Runtime;
  private readonly router: RpcRouter;
  private readonly dataFile: string;
  private readonly port: number;
  private server: http.Server | undefined;
  private currentPort: number | undefined;
  private unsubscribe: (() => void) | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private readonly streams = new Map<http.ServerResponse, string>();
  private pairing: PairingAttempt | undefined;
  private pairAttempts: number[] = [];
  private readonly requestTimes = new Map<string, number[]>();
  private devices: DeviceRecord[] = [];
  private loaded = false;
  private loading: Promise<void> | undefined;

  constructor(options: { runtime: Runtime; router: RpcRouter; dataFile: string; port?: number }) {
    this.runtime = options.runtime;
    this.router = options.router;
    this.dataFile = options.dataFile;
    this.port = options.port ?? PORT_DEFAULT;
  }

  async status(): Promise<PhoneGatewayStatus> {
    await this.ensureLoaded();
    const port = this.currentPort ?? null;
    return {
      running: this.server !== undefined,
      port,
      localUrl: port === null ? null : `http://127.0.0.1:${port}`,
      pairedDevices: this.devices.length,
    };
  }

  async start(): Promise<PhoneGatewayStartedStatus> {
    await this.ensureLoaded();
    if (this.server && this.currentPort !== undefined) {
      return {
        running: true,
        port: this.currentPort,
        localUrl: `http://127.0.0.1:${this.currentPort}`,
        pairedDevices: this.devices.length,
      };
    }

    const server = http.createServer((request, response) => void this.route(request, response));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (cause: Error): void => {
        server.off('listening', onListening);
        this.server = undefined;
        reject(cause);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, '127.0.0.1');
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      await this.stop();
      throw new Error('The phone gateway did not report a local port.');
    }
    this.currentPort = address.port;
    this.unsubscribe = this.runtime.bus.onAny((event) => this.broadcast(event));
    this.heartbeat = setInterval(() => {
      for (const stream of this.streams.keys()) stream.write(': ping\n\n');
    }, 25_000);
    this.heartbeat.unref?.();
    this.runtime.log.info('phone gateway started on loopback', { port: this.currentPort });
    return {
      running: true,
      port: this.currentPort,
      localUrl: `http://127.0.0.1:${this.currentPort}`,
      pairedDevices: this.devices.length,
    };
  }

  async stop(): Promise<PhoneGatewayStoppedStatus> {
    this.pairing = undefined;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const stream of this.streams.keys()) stream.end();
    this.streams.clear();

    const server = this.server;
    this.server = undefined;
    this.currentPort = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    this.runtime.log.info('phone gateway stopped');
    return { running: false, port: null, localUrl: null, pairedDevices: this.devices.length };
  }

  async beginPairing(): Promise<PhonePairingCode> {
    await this.ensureLoaded();
    if (!this.server) throw new Error('Start the private phone gateway before pairing a phone.');
    if (this.devices.length >= MAX_DEVICES) {
      throw new Error(
        `SAMIX already has ${MAX_DEVICES} paired phones. Revoke one before pairing another.`,
      );
    }
    const expiresAt = Date.now() + PAIR_CODE_TTL_MS;
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    this.pairing = { code, expiresAt, failures: 0 };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  async listDevices(): Promise<PhoneDeviceSummary[]> {
    await this.ensureLoaded();
    return this.devices.map(({ id, name, createdAt }) => ({ id, name, createdAt }));
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    await this.ensureLoaded();
    const before = this.devices.length;
    this.devices = this.devices.filter((device) => device.id !== deviceId);
    if (this.devices.length === before) return false;
    await this.persist();
    for (const [stream, id] of this.streams) {
      if (id === deviceId) {
        stream.end();
        this.streams.delete(stream);
      }
    }
    this.requestTimes.delete(deviceId);
    this.runtime.log.audit('paired phone revoked', { deviceId });
    return true;
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.secureHeaders(res);
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.currentPort ?? this.port}`);
      if (req.method === 'GET' && url.pathname === '/') {
        this.asset(res, 'text/html; charset=utf-8', PHONE_CLIENT_HTML);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app.js') {
        this.asset(res, 'text/javascript; charset=utf-8', PHONE_CLIENT_JS);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app.css') {
        this.asset(res, 'text/css; charset=utf-8', PHONE_CLIENT_CSS);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        this.json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pair') {
        await this.pair(req, res);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rpc') {
        await this.rpc(req, res);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        this.openEvents(req, res);
        return;
      }
      this.json(res, 404, { error: 'not found' });
    } catch (cause) {
      if (!res.headersSent) this.json(res, 500, { error: 'phone gateway request failed' });
      this.runtime.log.warn('phone gateway request failed', {
        method: req.method,
        path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  private async pair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.recordPairAttempt()) {
      this.json(res, 429, { error: 'Too many pairing attempts. Wait a minute and try again.' });
      return;
    }
    const body = await this.readJson(req, 2_048);
    if (!body.ok) {
      this.json(res, body.status, { error: body.message });
      return;
    }
    const parsed = PairBodySchema.safeParse(body.value);
    const attempt = this.pairing;
    if (!attempt || Date.now() > attempt.expiresAt) {
      this.pairing = undefined;
      this.json(res, 401, {
        error: 'That pairing code expired. Create a new code in SAMIX on the Mac.',
      });
      return;
    }
    if (!parsed.success || parsed.data.code !== attempt.code) {
      attempt.failures += 1;
      if (attempt.failures >= PAIR_CODE_MAX_ATTEMPTS) this.pairing = undefined;
      this.json(res, 401, { error: 'Pairing code is incorrect or expired.' });
      return;
    }

    if (this.devices.length >= MAX_DEVICES) {
      this.pairing = undefined;
      this.json(res, 409, {
        error: 'The SAMIX phone limit was reached. Revoke a paired phone on the Mac.',
      });
      return;
    }

    const token = randomBytes(32).toString('base64url');
    const device: DeviceRecord = {
      id: randomUUID(),
      name: parsed.data.name,
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString(),
    };
    this.devices.push(device);
    await this.persist();
    this.pairing = undefined;
    this.runtime.log.audit('phone paired', { deviceId: device.id });
    this.json(res, 200, { deviceId: device.id, token });
  }

  private async rpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const device = this.authenticate(req);
    if (!device) {
      this.json(res, 401, { error: 'unauthorised' });
      return;
    }
    if (!this.withinRequestLimit(device.id)) {
      this.json(res, 429, { error: 'Phone request limit reached. Wait a minute and try again.' });
      return;
    }
    const body = await this.readJson(req, BODY_LIMIT_BYTES);
    if (!body.ok) {
      this.json(res, body.status, { error: body.message });
      return;
    }
    const frame = IpcRequestFrameSchema.safeParse(body.value);
    if (!frame.success) {
      this.json(res, 400, { error: 'malformed request frame' });
      return;
    }
    const parsed = parseRequest(frame.data);
    if (!parsed.ok) {
      this.response(res, frame.data.id, false, undefined, parsed.error);
      return;
    }
    if (!PHONE_METHODS.has(parsed.request.method)) {
      this.response(res, frame.data.id, false, undefined, {
        code: 'PERMISSION_DENIED',
        message: 'This SAMIX method is unavailable from a paired phone.',
      });
      return;
    }

    const request =
      parsed.request.method === 'task.history'
        ? { ...parsed.request, params: { limit: Math.min(parsed.request.params.limit, 20) } }
        : parsed.request;
    const outcome = await this.router.handle(request);
    this.response(
      res,
      frame.data.id,
      outcome.ok,
      outcome.ok ? outcome.result : undefined,
      outcome.ok ? undefined : outcome.error,
    );
  }

  private openEvents(req: http.IncomingMessage, res: http.ServerResponse): void {
    const device = this.authenticate(req);
    if (!device) {
      this.json(res, 401, { error: 'unauthorised' });
      return;
    }
    if (!this.withinRequestLimit(device.id)) {
      this.json(res, 429, { error: 'Phone request limit reached. Wait a minute and try again.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    this.streams.set(res, device.id);
    req.on('close', () => this.streams.delete(res));
  }

  private broadcast(event: AgentEvent): void {
    if (
      ![
        'agent.pause.changed',
        'agent.state.changed',
        'confirmation.required',
        'confirmation.resolved',
        'task.cancelled',
        'task.completed',
        'task.created',
        'task.failed',
        'task.updated',
      ].includes(event.type)
    ) {
      return;
    }
    const payload = `data: ${JSON.stringify({ kind: 'event', event })}\n\n`;
    for (const stream of this.streams.keys()) {
      try {
        stream.write(payload);
      } catch {
        this.streams.delete(stream);
      }
    }
  }

  private authenticate(req: http.IncomingMessage): DeviceRecord | undefined {
    const match = /^Bearer ([A-Za-z0-9_-]{40,64})$/.exec(req.headers.authorization ?? '');
    if (!match) return undefined;
    const presented = Buffer.from(hashToken(match[1]!), 'hex');
    return this.devices.find((device) => {
      const stored = Buffer.from(device.tokenHash, 'hex');
      return presented.length === stored.length && timingSafeEqual(presented, stored);
    });
  }

  private recordPairAttempt(): boolean {
    const now = Date.now();
    this.pairAttempts = this.pairAttempts.filter((at) => now - at < PAIR_ATTEMPT_WINDOW_MS);
    if (this.pairAttempts.length >= PAIR_ATTEMPT_LIMIT) return false;
    this.pairAttempts.push(now);
    return true;
  }

  private withinRequestLimit(deviceId: string): boolean {
    const now = Date.now();
    const recent = (this.requestTimes.get(deviceId) ?? []).filter(
      (at) => now - at < REQUEST_WINDOW_MS,
    );
    if (recent.length >= REQUEST_LIMIT) return false;
    recent.push(now);
    this.requestTimes.set(deviceId, recent);
    return true;
  }

  private async readJson(
    req: http.IncomingMessage,
    limit: number,
  ): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
    const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') {
      return { ok: false, status: 415, message: 'content-type must be application/json' };
    }
    const body = await new Promise<{ ok: true; text: string } | { ok: false }>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          tooLarge = true;
          chunks.length = 0;
        } else if (!tooLarge) {
          chunks.push(chunk);
        }
      });
      req.on('end', () =>
        resolve(
          tooLarge ? { ok: false } : { ok: true, text: Buffer.concat(chunks).toString('utf8') },
        ),
      );
      req.on('error', () => resolve({ ok: false }));
    });
    if (!body.ok)
      return { ok: false, status: 413, message: 'request body is too large or unreadable' };
    try {
      return { ok: true, value: JSON.parse(body.text) as unknown };
    } catch {
      return { ok: false, status: 400, message: 'invalid JSON' };
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const raw: unknown = JSON.parse(await readFile(this.dataFile, 'utf8'));
        this.devices = DeviceFileSchema.parse(raw).devices;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') this.devices = [];
        else throw new Error(`Could not read paired phone records: ${String(cause)}`);
      }
      this.loaded = true;
    })();
    try {
      await this.loading;
    } finally {
      this.loading = undefined;
    }
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.dataFile), { recursive: true, mode: 0o700 });
    const temp = `${this.dataFile}.${randomBytes(8).toString('hex')}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ version: 1, devices: this.devices }, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temp, 0o600);
    try {
      await rename(temp, this.dataFile);
    } catch (cause) {
      await unlink(temp).catch(() => undefined);
      throw cause;
    }
  }

  private response(
    res: http.ServerResponse,
    id: string,
    ok: boolean,
    result?: unknown,
    error?: { code: string; message: string },
  ): void {
    this.json(
      res,
      200,
      ok ? { kind: 'response', id, ok: true, result } : { kind: 'response', id, ok: false, error },
    );
  }

  private secureHeaders(res: http.ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  }

  private asset(res: http.ServerResponse, contentType: string, body: string): void {
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
