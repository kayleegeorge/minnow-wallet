import type { ChatParams } from './transport.js';
import {
  MinnowError,
  redactSecrets,
  type ChatResponse,
  type ChatStreamChunk,
  type ProviderId,
} from '@minnow/protocol';
import { openaiChat, openaiChatStream, openaiTestKey } from './openai.js';
import { anthropicChat, anthropicChatStream, anthropicTestKey } from './anthropic.js';
import { geminiChat, geminiChatStream, geminiTestKey } from './gemini.js';
import { openrouterChat, openrouterChatStream, openrouterTestKey } from './openrouter.js';
import { ollamaChat, ollamaChatStream, ollamaTestKey } from './ollama.js';
import { listModels, type ListedModel } from './models.js';

interface ProviderExecuteParams extends ChatParams {
  provider: ProviderId;
  baseUrl?: string;
  knownSecrets?: string[];
}

interface KeyRequestParams {
  provider: ProviderId;
  apiKey: string;
  baseUrl?: string;
  knownSecrets?: string[];
  fetchFn?: typeof fetch;
}

const ADAPTERS: Record<
  ProviderId,
  {
    chat: (params: ProviderExecuteParams) => Promise<ChatResponse>;
    stream: (params: ProviderExecuteParams) => AsyncGenerator<ChatStreamChunk>;
    testKey: (params: KeyRequestParams) => Promise<void>;
  }
> = {
  openai: { chat: openaiChat, stream: openaiChatStream, testKey: (p) => openaiTestKey(p.apiKey, p.fetchFn) },
  anthropic: { chat: anthropicChat, stream: anthropicChatStream, testKey: (p) => anthropicTestKey(p.apiKey, p.fetchFn) },
  gemini: { chat: geminiChat, stream: geminiChatStream, testKey: (p) => geminiTestKey(p.apiKey, p.fetchFn) },
  openrouter: { chat: openrouterChat, stream: openrouterChatStream, testKey: (p) => openrouterTestKey(p.apiKey, p.fetchFn) },
  ollama: { chat: ollamaChat, stream: ollamaChatStream, testKey: (p) => ollamaTestKey(p.apiKey, p.baseUrl, p.fetchFn) },
};

/** The request's own key plus every other stored key, so none can leak through an error message. */
function secretsFor(params: { apiKey: string; knownSecrets?: string[] }): string[] {
  return [params.apiKey, ...(params.knownSecrets ?? [])].filter(Boolean);
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function toSanitizedError(err: unknown, knownSecrets: string[]): MinnowError {
  if (isAbortError(err)) {
    return new MinnowError('ABORTED', 'Request was aborted.');
  }
  if (err instanceof MinnowError) {
    return new MinnowError(err.code, redactSecrets(err.message, knownSecrets));
  }
  const raw = err instanceof Error ? err.message : String(err);
  return new MinnowError('PROVIDER_ERROR', redactSecrets(raw, knownSecrets));
}

/** Image output is only wired up for Gemini; never silently answer an image request with text. */
function assertImageOutputSupported(params: ProviderExecuteParams, streaming: boolean): void {
  if (!params.request.responseModalities?.includes('image')) return;
  if (streaming) {
    throw new MinnowError('INVALID_REQUEST', 'Image output is only supported on non-streaming chat.');
  }
  if (params.provider !== 'gemini') {
    throw new MinnowError(
      'INVALID_REQUEST',
      `Image output is not supported for ${params.provider} in this version of Minnow.`,
    );
  }
}

async function executeChatOnce(params: ProviderExecuteParams): Promise<ChatResponse> {
  assertImageOutputSupported(params, false);
  try {
    return await ADAPTERS[params.provider].chat(params);
  } catch (err) {
    throw toSanitizedError(err, secretsFor(params));
  }
}

async function* executeChatStreamOnce(
  params: ProviderExecuteParams,
): AsyncGenerator<ChatStreamChunk> {
  assertImageOutputSupported(params, true);
  const allSecrets = secretsFor(params);
  try {
    for await (const chunk of ADAPTERS[params.provider].stream(params)) {
      yield chunk.type === 'error' ? { ...chunk, message: redactSecrets(chunk.message, allSecrets) } : chunk;
    }
  } catch (err) {
    throw toSanitizedError(err, allSecrets);
  }
}

export async function testProviderKey(params: KeyRequestParams): Promise<void> {
  try {
    await ADAPTERS[params.provider].testKey(params);
  } catch (err) {
    throw toSanitizedError(err, secretsFor(params));
  }
}

/** The models a key can use, straight from its provider. Errors are scrubbed of secrets like key tests. */
export async function listProviderModels(params: KeyRequestParams): Promise<ListedModel[]> {
  try {
    return await listModels(params);
  } catch (err) {
    throw toSanitizedError(err, secretsFor(params));
  }
}

/**
 * Some models only accept their own default temperature and reject the request otherwise.
 * If a provider refuses because of temperature, send the same request once more without it.
 */
function rejectedForTemperature(err: unknown, params: ProviderExecuteParams): boolean {
  return (
    params.request.temperature !== undefined &&
    err instanceof MinnowError &&
    err.code === 'PROVIDER_ERROR' &&
    /temperature/i.test(err.message)
  );
}

function withoutTemperature(params: ProviderExecuteParams): ProviderExecuteParams {
  const { temperature: _dropped, ...request } = params.request;
  return { ...params, request };
}

/**
 * How long to wait for a provider to start answering, how long a stream may go silent, and the most
 * any request may take in total. The total stays under the budget lease lifetime in budget.ts.
 */
export const PROVIDER_TIMEOUTS = { firstResponseMs: 300_000, streamSilenceMs: 120_000, totalMs: 600_000 };

/**
 * Gives a call its own abort signal that also fires on timeout, so a hung provider can't hold a
 * request (and its reserved budget) forever. A timeout surfaces as a provider error, not a cancel.
 */
function withTimeout(params: ProviderExecuteParams) {
  const timer = new AbortController();
  const signals = [timer.signal, ...(params.signal ? [params.signal] : [])];
  const signal = signals.length > 1 ? AbortSignal.any(signals) : timer.signal;
  let timedOutAfter = '';
  const timeOut = (label: string) => {
    timedOutAfter ||= label;
    timer.abort();
  };
  const deadline = setTimeout(() => timeOut('still running after 10 minutes'), PROVIDER_TIMEOUTS.totalMs);
  let handle: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, label: string) => {
    if (handle) clearTimeout(handle);
    handle = setTimeout(() => timeOut(label), ms);
  };
  const toError = (err: unknown) =>
    timedOutAfter && !params.signal?.aborted
      ? new MinnowError('PROVIDER_ERROR', `The provider stopped responding (${timedOutAfter}).`)
      : err;
  const stop = () => {
    clearTimeout(deadline);
    if (handle) clearTimeout(handle);
  };
  return { params: { ...params, signal }, arm, stop, toError };
}

export async function executeChat(params: ProviderExecuteParams): Promise<ChatResponse> {
  const t = withTimeout(params);
  t.arm(PROVIDER_TIMEOUTS.firstResponseMs, 'no answer after 5 minutes');
  try {
    try {
      return await executeChatOnce(t.params);
    } catch (err) {
      if (!rejectedForTemperature(err, params)) throw err;
      return await executeChatOnce(withoutTemperature(t.params));
    }
  } catch (err) {
    throw t.toError(err);
  } finally {
    t.stop();
  }
}

export async function* executeChatStream(
  params: ProviderExecuteParams,
): AsyncGenerator<ChatStreamChunk> {
  const t = withTimeout(params);
  const silence = () => t.arm(PROVIDER_TIMEOUTS.streamSilenceMs, 'no data for 2 minutes');
  async function* attempt(p: ProviderExecuteParams) {
    t.arm(PROVIDER_TIMEOUTS.firstResponseMs, 'no answer after 5 minutes');
    for await (const chunk of executeChatStreamOnce(p)) {
      silence();
      yield chunk;
    }
  }
  let yielded = false;
  try {
    try {
      for await (const chunk of attempt(t.params)) {
        if (!yielded && chunk.type === 'error') {
          throw new MinnowError(chunk.code, chunk.message);
        }
        yielded = true;
        yield chunk;
      }
      return;
    } catch (err) {
      if (yielded || !rejectedForTemperature(err, params)) throw err;
    }
    yield* attempt(withoutTemperature(t.params));
  } catch (err) {
    throw t.toError(err);
  } finally {
    t.stop();
  }
}
