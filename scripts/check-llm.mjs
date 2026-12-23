#!/usr/bin/env node
/**
 * Verify a provider's SAMIX tool-call wire path using synthetic input only.
 *
 * This check deliberately does not inspect the host, enumerate apps, read
 * user files, inspect browser state, or execute any returned tool call. It
 * sends one generic "Open Calculator" request and a fake app.open schema.
 *
 * Run: pnpm check:llm
 * Provider: SAMIX_LLM_PROVIDER=freemodel (default) or google
 * Models: SAMIX_LLM_PROBE_MODELS=model-a,model-b
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadEnv } from './lib/env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(root);

const providerId = process.env['SAMIX_LLM_PROVIDER'] ?? 'freemodel';
if (providerId !== 'freemodel' && providerId !== 'google') {
  console.error('SAMIX_LLM_PROVIDER must be freemodel or google.');
  process.exit(1);
}

const apiKey =
  providerId === 'freemodel' ? process.env['FREEMODEL_API_KEY'] : process.env['GEMINI_API_KEY'];
if (!apiKey) {
  const envName = providerId === 'freemodel' ? 'FREEMODEL_API_KEY' : 'GEMINI_API_KEY';
  console.error(`No ${envName} found. Add it to .env or the environment.`);
  process.exit(1);
}

const defaults =
  providerId === 'freemodel'
    ? ['gpt-6.2-astra', 'glm-5.3-flash']
    : ['gemini-3.6-flash', 'gemini-3.5-flash-lite'];
const models = process.env['SAMIX_LLM_PROBE_MODELS']
  ?.split(',')
  .map((model) => model.trim())
  .filter(Boolean);
const selectedModels = [...new Set(models?.length ? models : defaults)];
const { FreeModelProvider, GoogleProvider } = await import('../packages/core/dist/index.js');
const provider =
  providerId === 'freemodel'
    ? new FreeModelProvider({ apiKey, maxAttempts: 1, requestTimeoutMs: 20_000 })
    : new GoogleProvider({ apiKey, maxAttempts: 1, requestTimeoutMs: 20_000 });

const tool = {
  name: 'app.open',
  description: 'Open the named desktop application.',
  parameters: {
    type: 'object',
    properties: { appName: { type: 'string' } },
    required: ['appName'],
    additionalProperties: false,
  },
};
let failed = false;

console.log(`SAMIX synthetic LLM probe — ${providerId}`);
console.log('Sent data: generic instruction and fake app.open schema only. No tool is executed.\n');

for (const model of selectedModels) {
  const startedAt = Date.now();
  try {
    const response = await provider.generate({
      model,
      system:
        'You are SAMIX, a desktop task planner. For an explicit request to open an application, call app.open with the exact app name. Do not describe the action instead of calling the tool.',
      messages: [{ role: 'user', text: 'Open Calculator.' }],
      tools: [tool],
      temperature: 0,
      maxOutputTokens: 256,
      signal: new globalThis.AbortController().signal,
    });
    const call = response.toolCalls.find((candidate) => candidate.name === 'app.open');
    const passed = call?.input !== undefined;
    failed ||= !passed;
    console.log(
      JSON.stringify({
        model,
        passed,
        elapsedMs: Date.now() - startedAt,
        returnedModel: response.model,
        ...(call ? { tool: call.name, arguments: call.input } : { tool: null }),
      }),
    );
  } catch (error) {
    failed = true;
    console.log(
      JSON.stringify({
        model,
        passed: false,
        elapsedMs: Date.now() - startedAt,
        error:
          typeof error?.userMessage === 'function'
            ? error.userMessage()
            : 'Provider request failed.',
      }),
    );
  }
}

if (failed) process.exitCode = 1;
