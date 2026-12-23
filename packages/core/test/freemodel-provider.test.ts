import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FreeModelProvider,
  createConfiguredProvider,
  providerHasCredentials,
  providerSecretKey,
  type LlmRequest,
} from '../dist/index.js';

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    model: 'deepseek-v4.1-flash-1017',
    system: 'Act only through tools.',
    messages: [{ role: 'user', text: 'What is this machine?' }],
    tools: [
      {
        name: 'system.getInfo',
        description: 'Read system information.',
        parameters: { type: 'object', properties: { sections: { type: 'array' } } },
      },
    ],
    temperature: 0,
    maxOutputTokens: 2048,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function completion(content: string): Response {
  return new Response(
    JSON.stringify({
      model: 'grok-4.7',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('FreeModel provider', () => {
  it('uses the documented OpenAI endpoint and parses a SAMIX tool call', async () => {
    const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
    const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        init: init ?? {},
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model: 'grok-4.7',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_system_info',
                      type: 'function',
                      function: { name: 'system_getInfo', arguments: '{"sections":["os"]}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }) as typeof fetch;

    const provider = new FreeModelProvider({ apiKey: 'fm_test_secret', fetchImpl });
    const result = await provider.generate(request());

    assert.equal(provider.id, 'freemodel');
    assert.equal(provider.name, 'FreeModel');
    assert.equal(result.text, '');
    assert.equal(result.model, 'grok-4.7');
    assert.deepEqual(result.toolCalls, [
      { id: 'call_system_info', name: 'system.getInfo', input: { sections: ['os'] } },
    ]);
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 5 });
    assert.equal(calls[0]?.url, 'https://freemodel.in/v1/chat/completions');
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer fm_test_secret');
    assert.equal(calls[0]?.init.redirect, 'error');
    assert.equal(calls[0]?.body['model'], 'deepseek-v4.1-flash-1017');
    const tools = calls[0]?.body['tools'] as Array<Record<string, unknown>>;
    assert.equal((tools[0]?.['function'] as Record<string, unknown>)['name'], 'system_getInfo');
    assert.equal((tools[1]?.['function'] as Record<string, unknown>)['name'], 'samix__ask_user');
    assert.equal(JSON.stringify(tools).includes('propertyOrdering'), false);
    assert.equal(JSON.stringify(calls[0]?.body).includes('fm_test_secret'), false);
  });

  it('correlates tool results with the exact assistant call id', async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Promise.resolve(completion('Done.'));
    }) as typeof fetch;
    const provider = new FreeModelProvider({ apiKey: 'fm_test_secret', fetchImpl });

    await provider.generate(
      request({
        messages: [
          { role: 'user', text: 'go' },
          {
            role: 'model',
            toolCalls: [{ id: 'call_7', name: 'system.getInfo', input: { sections: ['os'] } }],
          },
          { role: 'tool', callId: 'call_7', name: 'system.getInfo', result: { os: 'macOS' } },
        ],
      }),
    );

    const messages = body?.['messages'] as Array<Record<string, unknown>>;
    assert.equal(messages[0]?.['role'], 'system');
    assert.equal(messages[1]?.['role'], 'user');
    assert.equal(messages[2]?.['role'], 'assistant');
    assert.equal(messages[3]?.['role'], 'tool');
    assert.equal(messages[3]?.['tool_call_id'], 'call_7');
    assert.equal(messages[3]?.['content'], '{"os":"macOS"}');
  });

  it('maps FreeModel quota responses to a non-retryable quota error', async () => {
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_secret',
      maxAttempts: 1,
      fetchImpl: (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { message: 'Free plan tokens are used up.', code: 'tokens_exhausted' },
            }),
            { status: 402, headers: { 'content-type': 'application/json' } },
          ),
        )) as unknown as typeof fetch,
    });

    await assert.rejects(provider.generate(request()), (error: unknown) => {
      assert.equal((error as { kind?: string }).kind, 'quota');
      assert.equal((error as { retryable?: boolean }).retryable, false);
      assert.match((error as { userMessage(): string }).userMessage(), /run out of tokens/i);
      return true;
    });
  });

  it('recognizes an exhausted FreeModel allowance when the response omits its error code', async () => {
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_secret',
      maxAttempts: 1,
      fetchImpl: (() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: 'Your free 1M tokens are used up.' } }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          }),
        )) as unknown as typeof fetch,
    });

    await assert.rejects(provider.generate(request()), (error: unknown) => {
      assert.equal((error as { providerCode?: string }).providerCode, 'tokens_exhausted');
      assert.match((error as { userMessage(): string }).userMessage(), /run out of tokens/i);
      return true;
    });
  });

  it('explains FreeModel verification and key-scope errors', async () => {
    for (const [code, phrase] of [
      ['telegram_verification_required', 'one-time Telegram verification'],
      ['insufficient_scope', 'inference access'],
    ] as const) {
      const provider = new FreeModelProvider({
        apiKey: 'fm_test_secret',
        maxAttempts: 1,
        fetchImpl: (() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: { message: 'Permission denied.', code } }), {
              status: 403,
              headers: { 'content-type': 'application/json' },
            }),
          )) as unknown as typeof fetch,
      });

      await assert.rejects(provider.generate(request()), (error: unknown) => {
        assert.equal((error as { kind?: string }).kind, 'auth');
        assert.match((error as { userMessage(): string }).userMessage(), new RegExp(phrase, 'i'));
        return true;
      });
    }
  });

  it('distinguishes FreeModel account or model quota from ordinary request-rate limits', async () => {
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_secret',
      maxAttempts: 1,
      fetchImpl: (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { code: 'upgrade_required', message: 'Not entitled to this model.' },
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          ),
        )) as unknown as typeof fetch,
    });

    await assert.rejects(provider.generate(request()), (error: unknown) => {
      assert.equal((error as { kind?: string }).kind, 'quota');
      assert.equal((error as { providerCode?: string }).providerCode, 'upgrade_required');
      assert.match((error as { userMessage(): string }).userMessage(), /free model/i);
      return true;
    });
  });

  it('retries one temporary server error and records per-attempt latency', async () => {
    let calls = 0;
    const attempts: Array<{ status: number | undefined; durationMs: number }> = [];
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_secret',
      onAttempt: ({ status, durationMs }) => attempts.push({ status, durationMs }),
      fetchImpl: (() => {
        calls += 1;
        return Promise.resolve(
          calls === 1
            ? new Response(JSON.stringify({ error: { message: 'Temporary failure.' } }), {
                status: 503,
              })
            : completion('Ready.'),
        );
      }) as unknown as typeof fetch,
    });

    const result = await provider.generate(request({ tools: [] }));
    assert.equal(result.text, 'Ready.');
    assert.equal(calls, 2);
    assert.deepEqual(
      attempts.map((attempt) => attempt.status),
      [503, 200],
    );
  });

  it('does not retry a timed-out inference request', async () => {
    let calls = 0;
    // Node's test runner may cancel the unref'd AbortSignal.timeout() timer
    // when no other work keeps the event loop alive.
    const keepAlive = setTimeout(() => undefined, 100);
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_secret',
      requestTimeoutMs: 30,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject((init.signal as AbortSignal).reason),
            { once: true },
          );
        });
      }) as typeof fetch,
    });

    try {
      await assert.rejects(provider.generate(request()), (error: unknown) => {
        assert.equal((error as { kind?: string }).kind, 'timeout');
        return true;
      });
      assert.equal(calls, 1);
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it('maps provider ids to separate credentials and checks only implemented providers', async () => {
    assert.equal(providerSecretKey('freemodel'), 'freemodel.apiKey');
    assert.equal(providerSecretKey('google'), 'google.apiKey');
    assert.equal(
      await providerHasCredentials('freemodel', async (key) =>
        key === 'freemodel.apiKey' ? 'fm_test_secret' : undefined,
      ),
      true,
    );
    assert.equal(
      await providerHasCredentials('anthropic', async () => 'present-but-not-supported'),
      false,
    );
  });

  it('switches the provider used by the runtime on the next turn', () => {
    let selected: 'google' | 'freemodel' = 'google';
    const provider = createConfiguredProvider(
      () => ({ provider: selected }),
      async (key) => (key === 'freemodel.apiKey' ? 'fm_test_secret' : 'google-test-secret'),
    );

    assert.equal(provider.id, 'google');
    assert.equal(provider.name, 'Google Gemini');
    selected = 'freemodel';
    assert.equal(provider.id, 'freemodel');
    assert.equal(provider.name, 'FreeModel');
  });
});
