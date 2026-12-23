import {
  ASK_USER_DECLARATION,
  CONTROL_FUNCTIONS,
  PROPOSE_ACTION_DECLARATION,
  assertEncodable,
  decodeToolName,
  encodeToolName,
  type GoogleProviderOptions,
} from './google.js';
import {
  LlmError,
  type FinishReason,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
} from './types.js';

const CHAT_COMPLETIONS_URL = 'https://freemodel.in/v1/chat/completions';

/**
 * FreeModel's documented OpenAI-compatible Chat Completions API.
 *
 * Keep the host fixed so a stored key cannot be redirected to a caller-supplied
 * URL. The credential is sent only as a Bearer header; it is never placed in
 * the body or diagnostics.
 */
export class FreeModelProvider implements LlmProvider {
  readonly id = 'freemodel' as const;
  readonly name = 'FreeModel';

  private readonly resolveKey: () => string | undefined | Promise<string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onAttempt: GoogleProviderOptions['onAttempt'];

  constructor(options: Omit<GoogleProviderOptions, 'baseUrl' | 'serviceName'>) {
    this.resolveKey =
      typeof options.apiKey === 'function'
        ? options.apiKey
        : (): string => options.apiKey as string;
    // Normal tool-call probes complete in a few seconds. Bound a stalled
    // request so a simple desktop instruction does not wait through repeated
    // long attempts before SAMIX can report the provider failure.
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 2);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onAttempt = options.onAttempt;
  }

  async generate(request: LlmRequest): Promise<LlmResponse> {
    const apiKey = (await this.resolveKey())?.trim();
    if (!apiKey) throw new LlmError('auth', 'No FreeModel API key is configured.');

    const body = {
      model: request.model,
      messages: toOpenAiMessages(request),
      temperature: request.temperature,
      max_tokens: request.maxOutputTokens,
      ...(request.tools.length > 0 ? { tools: toOpenAiTools(request), tool_choice: 'auto' } : {}),
    };
    const startedAt = Date.now();
    let lastError: LlmError | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (request.signal.aborted) throw new LlmError('cancelled', 'The request was cancelled.');
      const attemptStartedAt = Date.now();
      try {
        const response = await this.request(body, apiKey, request.signal);
        this.onAttempt?.({
          model: request.model,
          attempt,
          durationMs: Date.now() - attemptStartedAt,
          status: response.status,
          error: undefined,
        });
        return parseResponse(response.payload, request.model, Date.now() - startedAt);
      } catch (cause) {
        const error = cause instanceof LlmError ? cause : classifyThrown(cause, request.signal);
        this.onAttempt?.({
          model: request.model,
          attempt,
          durationMs: Date.now() - attemptStartedAt,
          status: error.status,
          error,
        });
        // Retrying a timed-out inference doubles the wait without improving a
        // provider that is already failing to answer. Keep the retry for quick
        // transient HTTP/network errors only.
        if (
          error.kind === 'cancelled' ||
          error.kind === 'timeout' ||
          !error.retryable ||
          attempt === this.maxAttempts
        ) {
          throw error;
        }
        lastError = error;
        await backoff(attempt, request.signal);
      }
    }

    throw lastError ?? new LlmError('server', 'The FreeModel request failed without a response.');
  }

  private async request(
    body: Record<string, unknown>,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<{ payload: unknown; status: number }> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let response: Response;
    let rawText: string;
    try {
      response = await this.fetchImpl(CHAT_COMPLETIONS_URL, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: combined,
      });
      rawText = await response.text();
    } catch (cause) {
      throw classifyThrown(cause, signal);
    }

    let payload: unknown;
    try {
      payload = rawText === '' ? {} : JSON.parse(rawText);
    } catch {
      if (response.ok) throw new LlmError('malformed_response', 'FreeModel returned invalid JSON.');
      payload = {};
    }
    if (!response.ok) throw classifyHttp(response.status, payload, rawText);
    return { payload, status: response.status };
  }
}

function toOpenAiMessages(request: LlmRequest): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  if (request.system.trim() !== '') messages.push({ role: 'system', content: request.system });

  const pendingCalls = new Map<string, string>();
  for (const message of request.messages) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: message.text });
    } else if (message.role === 'model') {
      const toolCalls = (message.toolCalls ?? []).map((call) => {
        pendingCalls.set(call.id, call.name);
        return {
          id: call.id,
          type: 'function',
          function: {
            name: providerToolName(call.name),
            arguments: stringifyJson(call.input ?? {}, 'tool arguments'),
          },
        };
      });
      messages.push({
        role: 'assistant',
        content: message.text && message.text !== '' ? message.text : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      const callId = message.callId ?? findPendingCall(pendingCalls, message.name);
      if (!callId || pendingCalls.get(callId) !== message.name) {
        throw new LlmError(
          'malformed_response',
          `FreeModel conversation is missing a matching tool call for ${message.name}.`,
        );
      }
      pendingCalls.delete(callId);
      messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: stringifyJson(message.result ?? null, 'tool result'),
      });
    }
  }
  return messages;
}

function toOpenAiTools(request: LlmRequest): Record<string, unknown>[] {
  const declarations: Array<{ name: string; description: string; parameters: unknown }> = [];
  for (const tool of request.tools) {
    assertEncodable(tool.name);
    declarations.push({
      name: providerToolName(tool.name),
      description: tool.description,
      parameters: cleanSchema(tool.parameters),
    });
  }

  for (const control of [ASK_USER_DECLARATION, PROPOSE_ACTION_DECLARATION]) {
    declarations.push({
      name: control.name,
      description: control.description,
      parameters: cleanSchema(control.parameters),
    });
  }

  return declarations.map((declaration) => ({
    type: 'function',
    function: declaration,
  }));
}

function providerToolName(name: string): string {
  return CONTROL_FUNCTIONS.has(name) ? name : encodeToolName(name);
}

function findPendingCall(pendingCalls: Map<string, string>, toolName: string): string | undefined {
  for (const [id, name] of pendingCalls) if (name === toolName) return id;
  return undefined;
}

/** Remove Gemini-only schema metadata before sending standard JSON Schema. */
function cleanSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanSchema);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== 'propertyOrdering').map(([key, child]) => [key, cleanSchema(child)]),
  );
}

function stringifyJson(value: unknown, label: string): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    throw new LlmError('malformed_response', `FreeModel ${label} is not valid JSON.`);
  }
}

function parseResponse(payload: unknown, requestedModel: string, durationMs: number): LlmResponse {
  const root = asRecord(payload);
  const choices = root['choices'];
  const choice = asRecord(Array.isArray(choices) ? choices[0] : undefined);
  const message = asRecord(choice['message']);
  const refusal = message['refusal'];
  if (typeof refusal === 'string' && refusal !== '') {
    throw new LlmError('safety', `FreeModel refused the request: ${refusal}`);
  }

  const text = extractText(message['content']);
  const rawCalls = message['tool_calls'];
  const toolCalls: LlmToolCall[] = [];
  if (Array.isArray(rawCalls)) {
    for (const [index, rawCall] of rawCalls.entries()) {
      const call = asRecord(rawCall);
      const fn = asRecord(call['function']);
      if (typeof fn['name'] !== 'string') {
        throw new LlmError('malformed_response', 'FreeModel returned a tool call without a name.');
      }
      const rawArguments = fn['arguments'];
      let input: unknown = {};
      try {
        input = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : (rawArguments ?? {});
      } catch {
        throw new LlmError('malformed_response', 'FreeModel returned invalid JSON tool arguments.');
      }
      toolCalls.push({
        id: typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : `call_${index}`,
        name: CONTROL_FUNCTIONS.has(fn['name']) ? fn['name'] : decodeToolName(fn['name']),
        input,
      });
    }
  }

  const rawFinishReason = typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : '';
  if (rawFinishReason === 'content_filter') {
    throw new LlmError('safety', 'FreeModel stopped the request with its content filter.');
  }
  if (text === '' && toolCalls.length === 0 && rawFinishReason !== 'length') {
    throw new LlmError('malformed_response', 'FreeModel returned neither text nor a tool call.');
  }

  const usage = asRecord(root['usage']);
  return {
    text,
    toolCalls,
    finishReason: mapFinishReason(rawFinishReason),
    usage: {
      inputTokens: numberOr(usage['prompt_tokens'], 0),
      outputTokens: numberOr(usage['completion_tokens'], 0),
    },
    model: typeof root['model'] === 'string' ? root['model'] : requestedModel,
    durationMs,
  };
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((part) => asRecord(part)['text'])
      .filter((part): part is string => typeof part === 'string')
      .join('')
      .trim();
  }
  return '';
}

function mapFinishReason(reason: string): FinishReason {
  if (reason === 'stop') return 'stop';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'safety';
  return 'other';
}

function classifyHttp(status: number, payload: unknown, rawText: string): LlmError {
  const error = asRecord(asRecord(payload)['error']);
  const message =
    typeof error['message'] === 'string' && error['message'] !== ''
      ? error['message']
      : rawText.slice(0, 300) || `HTTP ${status}`;
  const code = typeof error['code'] === 'string' ? error['code'].toLowerCase() : '';
  const description = `${code} ${message}`.toLowerCase();

  if (status === 401) return new LlmError('auth', message, { status, providerCode: code || 'invalid_api_key' });
  if (status === 402 || ['tokens_exhausted', 'key_token_limit_reached', 'key_spend_limit_reached'].includes(code)) {
    const providerCode = code || 'tokens_exhausted';
    return new LlmError('quota', message, { status, providerCode });
  }
  if (status === 403) {
    if (code === 'upgrade_required') {
      return new LlmError('quota', message, { status, providerCode: code });
    }
    return new LlmError('auth', message, { status, ...(code ? { providerCode: code } : {}) });
  }
  if (status === 404) return new LlmError('model_not_found', message, { status, ...(code ? { providerCode: code } : {}) });
  if (status === 429) {
    if (/tokens exhausted|quota|allowance used|token limit/.test(description)) {
      return new LlmError('quota', message, { status, providerCode: code || 'tokens_exhausted' });
    }
    return new LlmError('rate_limit', message, { status, ...(code ? { providerCode: code } : {}) });
  }
  if (status === 400 || status === 413) {
    const kind = status === 413 || /context.{0,20}(too long|exceed|limit)/.test(description) ? 'quota' : 'bad_request';
    const providerCode = kind === 'quota' ? 'prompt_exceeds_quota' : code;
    return new LlmError(kind, message, { status, ...(providerCode ? { providerCode } : {}) });
  }
  if (status >= 500) return new LlmError('server', message, { status, ...(code ? { providerCode: code } : {}) });
  return new LlmError('server', message, { status, ...(code ? { providerCode: code } : {}) });
}

function classifyThrown(cause: unknown, callerSignal: AbortSignal): LlmError {
  if (cause instanceof LlmError) return cause;
  const name = cause instanceof Error ? cause.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') {
    return callerSignal.aborted
      ? new LlmError('cancelled', 'The request was cancelled.', { cause })
      : new LlmError('timeout', 'The request to FreeModel timed out.', { cause });
  }
  return new LlmError('network', 'Could not reach FreeModel. Check the connection and try again.', { cause });
}

async function backoff(attempt: number, signal: AbortSignal): Promise<void> {
  const base = Math.min(500 * 2 ** (attempt - 1), 8_000);
  const delay = base / 2 + Math.random() * (base / 2);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new LlmError('cancelled', 'Cancelled while waiting to retry.'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
