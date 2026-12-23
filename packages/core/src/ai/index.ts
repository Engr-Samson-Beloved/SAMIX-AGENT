import type { LlmConfig, LlmProvider as LlmProviderId } from '@samix/shared';
import type { SecretKey } from '../security/secrets.js';
import { FreeModelProvider } from './freemodel.js';
import { GoogleProvider, type GoogleProviderOptions } from './google.js';
import { LlmError, type LlmProvider } from './types.js';

export { toGeminiSchema } from './json-schema.js';
export type { GeminiSchema, SchemaConversionResult } from './json-schema.js';
export { FreeModelProvider } from './freemodel.js';
export {
  GoogleProvider,
  ASK_USER_FUNCTION,
  ASK_USER_DECLARATION,
  CONTROL_FUNCTIONS,
  PROPOSE_ACTION_FUNCTION,
  PROPOSE_ACTION_DECLARATION,
  assertEncodable,
  decodeToolName,
  encodeToolName,
  toFunctionDeclarations,
} from './google.js';
export type { AttemptInfo, GoogleProviderOptions } from './google.js';
export { ModelRouter, classifyInstruction } from './model-router.js';
export type { InstructionVerdict, Route, RouteRequest, TurnKind } from './model-router.js';
export { LlmError } from './types.js';
export type {
  FinishReason,
  LlmErrorKind,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
  LlmUsage,
  ToolSchema,
} from './types.js';

export type SecretResolver = (key: SecretKey) => string | undefined | Promise<string | undefined>;

/**
 * Build the provider named in configuration.
 *
 * This is the ONLY place in the codebase that maps a provider id to an
 * implementation. Spec §6's requirement — that swapping providers not ripple
 * outwards — is only true if that mapping exists once, so anything tempted to
 * write `if (provider === 'google')` elsewhere belongs here instead.
 *
 * Unimplemented providers throw rather than silently degrading to Google. A user
 * who selected OpenAI and got Gemini would have no way to tell, and could send
 * data to a provider they deliberately did not choose.
 */
export function createProvider(id: LlmProviderId, options: GoogleProviderOptions): LlmProvider {
  switch (id) {
    case 'google':
      return new GoogleProvider(options);
    case 'freemodel':
      return new FreeModelProvider({
        apiKey: options.apiKey,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
        ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
        ...(options.onAttempt ? { onAttempt: options.onAttempt } : {}),
      });
    case 'anthropic':
    case 'openai':
    case 'local':
      throw new LlmError(
        'bad_request',
        `The "${id}" provider is not implemented yet. This build supports Google Gemini and FreeModel.`,
      );
  }
}

/**
 * A provider that follows the live LLM setting. Changing providers in Settings
 * therefore affects the next turn, just like rotating its credential.
 */
export function createConfiguredProvider(
  config: () => Pick<LlmConfig, 'provider'>,
  resolveSecret: SecretResolver,
): LlmProvider {
  const cache = new Map<LlmProviderId, LlmProvider>();
  const get = (): LlmProvider => {
    const id = config().provider;
    let provider = cache.get(id);
    if (!provider) {
      provider = createProvider(id, { apiKey: () => resolveSecret(providerSecretKey(id)) });
      cache.set(id, provider);
    }
    return provider;
  };

  return {
    get id() {
      return get().id;
    },
    get name() {
      return get().name;
    },
    generate(request) {
      return get().generate(request);
    },
  };
}

/** Credential lookup remains inside the provider boundary. */
export function providerSecretKey(id: LlmProviderId): SecretKey {
  switch (id) {
    case 'google':
      return 'google.apiKey';
    case 'freemodel':
      return 'freemodel.apiKey';
    case 'anthropic':
      return 'anthropic.apiKey';
    case 'openai':
      return 'openai.apiKey';
    case 'local':
      // The local provider will not use a remote credential when implemented.
      return 'openai.apiKey';
  }
}

export async function providerHasCredentials(
  id: LlmProviderId,
  resolveSecret: SecretResolver,
): Promise<boolean> {
  if (id !== 'google' && id !== 'freemodel') return false;
  const value = await resolveSecret(providerSecretKey(id));
  return value !== undefined && value.trim() !== '';
}
