import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { IpcRequestSchema } from '@samix/shared';
import { createRuntime, PhoneGateway, RpcRouter, type Runtime } from '../dist/index.js';
import { tempDir } from './helpers.ts';

let runtime: Runtime | undefined;
let gateway: PhoneGateway | undefined;
let cleanup: (() => void) | undefined;

afterEach(async () => {
  await gateway?.stop().catch(() => undefined);
  gateway = undefined;
  runtime?.shutdown();
  runtime = undefined;
  cleanup?.();
  cleanup = undefined;
});

function setup() {
  const temp = tempDir('samix-phone-');
  cleanup = temp.cleanup;
  const rt = createRuntime({ dataDir: temp.dir, logToStderr: false });
  runtime = rt;
  const router = new RpcRouter(rt);
  const phone = new PhoneGateway({
    runtime: rt,
    router,
    dataFile: path.join(temp.dir, 'phone-devices.json'),
    port: 0,
  });
  gateway = phone;
  router.attachPhoneGateway(phone);
  return { rt, router, phone, dataFile: path.join(temp.dir, 'phone-devices.json') };
}

function request(method: string, params: unknown = {}) {
  return IpcRequestSchema.parse({ method, params });
}

async function postRpc(port: number, method: string, params: unknown, token?: string) {
  return fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ kind: 'request', id: 'test-request', method, params }),
  });
}

async function pair(router: RpcRouter, port: number) {
  const codeResult = await router.handle(request('phone.pair.begin'));
  assert.equal(codeResult.ok, true);
  if (!codeResult.ok) throw new Error('pairing code was unavailable');

  const response = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: codeResult.result.code, name: 'Mira iPhone' }),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as { deviceId: string; token: string };
}

describe('paired phone gateway', () => {
  test('serves a same-origin mobile page on loopback and pairs once with a one-time code', async () => {
    const { rt, router, phone, dataFile } = setup();
    const started = await phone.start();
    const root = await fetch(`${started.localUrl}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(await root.text(), /SAMIX/);
    assert.match(
      (await fetch(`${started.localUrl}/app.js`)).headers.get('content-type') ?? '',
      /javascript/,
    );

    const paired = await pair(router, started.port);
    assert.match(paired.token, /^[A-Za-z0-9_-]{40,64}$/);
    assert.equal(
      rt.logger
        .tail(20)
        .some(
          (entry) =>
            entry.level === 'audit' &&
            entry.message === 'phone paired' &&
            entry.fields?.['deviceId'] === paired.deviceId,
        ),
      true,
      'pairing records the device id at audit level without its bearer token',
    );
    const records = await readFile(dataFile, 'utf8');
    assert.equal(
      records.includes(paired.token),
      false,
      'the bearer token is never stored in clear text',
    );
    assert.match(records, /tokenHash/);
    assert.equal((await stat(dataFile)).mode & 0o777, 0o600);

    const listed = await router.handle(request('phone.devices.list'));
    assert.equal(listed.ok, true);
    if (listed.ok)
      assert.deepEqual(
        listed.result.map((device) => device.name),
        ['Mira iPhone'],
      );

    const reusedCode = await fetch(`${started.localUrl}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '00000000', name: 'Another phone' }),
    });
    assert.equal(reusedCode.status, 401, 'a pairing code is consumed after one successful pair');
  });

  test('requires a paired bearer token and limits phone RPC to user task controls', async () => {
    const { router, phone } = setup();
    const started = await phone.start();
    const paired = await pair(router, started.port);

    const unauthenticated = await postRpc(started.port, 'status.get', {});
    assert.equal(unauthenticated.status, 401);
    const status = await postRpc(started.port, 'status.get', {}, paired.token);
    assert.equal(status.status, 200);
    const statusFrame = (await status.json()) as { ok: boolean; result?: { state: string } };
    assert.equal(statusFrame.ok, true);
    assert.equal(typeof statusFrame.result?.state, 'string');

    const secrets = await postRpc(started.port, 'config.get', {}, paired.token);
    const denied = (await secrets.json()) as { ok: boolean; error?: { code: string } };
    assert.equal(secrets.status, 200);
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'PERMISSION_DENIED');

    const events = await fetch(`${started.localUrl}/events`, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    assert.equal(events.status, 200);
    assert.match(events.headers.get('content-type') ?? '', /text\/event-stream/);
    await events.body?.cancel();
  });

  test('caps request bodies and makes revocation immediate', async () => {
    const { router, phone } = setup();
    const started = await phone.start();
    const paired = await pair(router, started.port);

    const tooLarge = await postRpc(
      started.port,
      'task.submit',
      { oversized: 'x'.repeat(70_000) },
      paired.token,
    );
    assert.equal(tooLarge.status, 413);

    assert.equal(await phone.revokeDevice(paired.deviceId), true);
    const afterRevoke = await postRpc(started.port, 'status.get', {}, paired.token);
    assert.equal(afterRevoke.status, 401);
    assert.equal(await phone.revokeDevice(paired.deviceId), false);
  });

  test('a pairing code is invalidated after repeated bad guesses', async () => {
    const { router, phone } = setup();
    const started = await phone.start();
    const issued = await router.handle(request('phone.pair.begin'));
    assert.equal(issued.ok, true);
    if (!issued.ok) throw new Error('pairing code was unavailable');
    const wrongCode = issued.result.code === '00000000' ? '11111111' : '00000000';

    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fetch(`${started.localUrl}/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: wrongCode, name: 'Unknown phone' }),
      });
      assert.equal(response.status, 401);
    }
    const correctCode = await fetch(`${started.localUrl}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: issued.result.code, name: 'Unknown phone' }),
    });
    assert.equal(correctCode.status, 401);
  });
});
