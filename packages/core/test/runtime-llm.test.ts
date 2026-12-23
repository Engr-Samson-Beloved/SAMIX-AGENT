import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createRuntime,
  FreeModelProvider,
  type LlmProvider,
  type LlmRequest,
} from '../dist/index.js';
import { ok, verification } from '@samix/shared';
import { tempDir } from './helpers.ts';

function mockProvider(onGenerate: (request: LlmRequest) => boolean): LlmProvider {
  return {
    id: 'google',
    name: 'Test provider',
    generate: async (request) => ({
      text: '',
      toolCalls: onGenerate(request)
        ? [{ id: 'probe_1', name: 'samix.connectionCheck', input: { result: 'ok' } }]
        : [],
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 2 },
      model: request.model,
      durationMs: 1,
    }),
  };
}

describe('runtime LLM connection test', () => {
  it('pauses before sharing a fresh Calculator window observation with the hosted model', async () => {
    const storage = tempDir('samix-runtime-provider-consent-');
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: 'google',
      name: 'Test hosted provider',
      generate: async (request) => {
        requests.push(request);
        return {
          text: requests.length === 1 ? '' : 'Calculator is open and ready.',
          toolCalls:
            requests.length === 1
              ? [{ id: 'launch_1', name: 'app.launch', input: { name: 'Calculator' } }]
              : [],
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 2 },
          model: request.model,
          durationMs: 1,
        };
      },
    };
    const runtime = createRuntime({
      dataDir: storage.dir,
      logToStderr: false,
      llmProvider: provider,
    });
    let consentPrompts = 0;
    const unsubscribe = runtime.bus.on('confirmation.required', ({ request }) => {
      if (request.tool === 'llm.shareComputerContext') consentPrompts++;
    });

    try {
      await runtime.secrets.set('google.apiKey', 'test-google-key');
      runtime.config.update({
        automation: { mode: 'controlled' },
        security: { trustedApplications: ['Calculator'] },
        llm: { provider: 'google', plannerModel: 'planner-test', fastModel: 'fast-test' },
      });
      await runtime.activate();

      const launch = runtime.registry.get('app.launch');
      const focus = runtime.registry.get('window.focus');
      assert.ok(launch);
      assert.ok(focus);
      Object.assign(launch, {
        execute: () =>
          Promise.resolve(ok({ app: 'Calculator', executable: '/fixture/Calculator' })),
        verify: () => Promise.resolve(verification('verified', 'Calculator was launched.')),
      });
      Object.assign(focus, {
        execute: () =>
          Promise.resolve(
            ok({ handle: 42, title: 'Calculator', processName: 'Calculator', focused: true }),
          ),
        verify: () => Promise.resolve(verification('verified', 'Calculator is active.')),
      });

      runtime.agent.start();
      const requested = runtime.bus.waitFor('confirmation.required', 5_000);
      const completed = runtime.bus.waitFor('task.completed', 5_000);
      runtime.agent.submit('Open Calculator and enter 2 + 2', 'text');
      const { request } = await requested;

      assert.equal(request.tool, 'llm.shareComputerContext');
      assert.match(request.effect, /Test hosted provider.*planner-test/);
      assert.match(JSON.stringify(request.facts), /window titles and active-window details/);
      assert.equal(requests.length, 1, 'the continuation call waits behind the consent prompt');
      assert.equal(runtime.agent.state, 'awaiting_confirmation');

      runtime.agent.respondToConfirmation({
        id: request.id,
        approved: true,
        approveRemainingInTask: true,
      });
      assert.equal((await completed).type, 'task.completed');
      assert.equal(requests.length, 3, 'continuation and summary use the same task approval');
      assert.equal(consentPrompts, 1);
      assert.match(JSON.stringify(requests[1]?.messages), /Calculator/);
    } finally {
      unsubscribe();
      runtime.shutdown();
      storage.cleanup();
    }
  });

  it('checks tool calling on both the planner and fast models', async () => {
    const storage = tempDir('samix-runtime-llm-test-');
    const requests: LlmRequest[] = [];
    const runtime = createRuntime({
      dataDir: storage.dir,
      logToStderr: false,
      llmProvider: mockProvider((request) => {
        requests.push(request);
        return true;
      }),
    });

    try {
      await runtime.secrets.set('google.apiKey', 'test-google-key');
      runtime.config.update({
        llm: { provider: 'google', plannerModel: 'planner-test', fastModel: 'fast-test' },
      });
      await runtime.activate();

      const result = await runtime.testLlm();

      assert.equal(result.ok, true);
      assert.deepEqual(
        requests.map((request) => request.model),
        ['planner-test', 'fast-test'],
      );
      assert.equal(requests[0]?.tools[0]?.name, 'samix.connectionCheck');
      assert.match(result.message, /planner and fast models/i);
    } finally {
      runtime.shutdown();
      storage.cleanup();
    }
  });

  it('sends a correctly encoded probe tool through the real FreeModel adapter', async () => {
    const storage = tempDir('samix-runtime-freemodel-probe-');
    const sentToolNames: string[] = [];
    const provider = new FreeModelProvider({
      apiKey: 'fm_test_runtime_probe',
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          tools?: Array<{ function?: { name?: string } }>;
        };
        const functionName = body.tools?.[0]?.function?.name;
        assert.ok(functionName);
        sentToolNames.push(functionName);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'probe_1',
                      type: 'function',
                      function: { name: functionName, arguments: '{"result":"ok"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const runtime = createRuntime({
      dataDir: storage.dir,
      logToStderr: false,
      llmProvider: provider,
    });

    try {
      await runtime.secrets.set('freemodel.apiKey', 'fm_test_runtime_probe');
      runtime.config.update({
        llm: {
          provider: 'freemodel',
          plannerModel: 'planner-test',
          fastModel: 'fast-test',
        },
      });
      await runtime.activate();

      const result = await runtime.testLlm();

      assert.equal(result.ok, true);
      assert.deepEqual(sentToolNames, ['samix_connectionCheck', 'samix_connectionCheck']);
    } finally {
      runtime.shutdown();
      storage.cleanup();
    }
  });

  it('fails when the provider responds without returning a SAMIX tool call', async () => {
    const storage = tempDir('samix-runtime-llm-no-tools-');
    const runtime = createRuntime({
      dataDir: storage.dir,
      logToStderr: false,
      llmProvider: mockProvider(() => false),
    });

    try {
      await runtime.secrets.set('google.apiKey', 'test-google-key');
      runtime.config.update({ llm: { plannerModel: 'planner-test', fastModel: 'fast-test' } });
      await runtime.activate();

      const result = await runtime.testLlm();

      assert.equal(result.ok, false);
      assert.match(result.message, /did not return SAMIX.s test tool call/i);
    } finally {
      runtime.shutdown();
      storage.cleanup();
    }
  });
});
