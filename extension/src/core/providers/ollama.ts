import { checkProviderResponse, providerFetch, type ChatParams } from './transport.js';
import {
  validateCustomEndpointUrl,
  type ChatResponse,
  type ChatStreamChunk,
} from '@minnow/protocol';
import { executeOpenAICompatibleChat, executeOpenAICompatibleStream } from './openai.js';

const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

export function resolveOllamaBaseUrl(rawUrl?: string): string {
  const parsed = validateCustomEndpointUrl(rawUrl?.trim() || DEFAULT_OLLAMA_BASE_URL);
  return (parsed.origin + parsed.pathname).replace(/\/+$/, '');
}

function buildChatCompletionsUrl(baseUrl: string): string {
  if (baseUrl.endsWith('/v1')) {
    return `${baseUrl}/chat/completions`;
  }
  return `${baseUrl}/v1/chat/completions`;
}

export async function ollamaChat(params: ChatParams & { baseUrl?: string }): Promise<ChatResponse> {
  const baseUrl = resolveOllamaBaseUrl(params.baseUrl);
  return executeOpenAICompatibleChat({
    ...params,
    provider: 'ollama',
    endpointUrl: buildChatCompletionsUrl(baseUrl),
  });
}

export function ollamaChatStream(params: ChatParams & { baseUrl?: string }): AsyncGenerator<ChatStreamChunk> {
  const baseUrl = resolveOllamaBaseUrl(params.baseUrl);
  return executeOpenAICompatibleStream({
    ...params,
    provider: 'ollama',
    endpointUrl: buildChatCompletionsUrl(baseUrl),
  });
}

export async function ollamaTestKey(
  apiKey: string,
  baseUrl?: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const resolved = resolveOllamaBaseUrl(baseUrl);
  const headers: Record<string, string> = {};
  if (apiKey.trim()) {
    headers.authorization = `Bearer ${apiKey.trim()}`;
  }

  // Try /v1/models first (works for Ollama, LM Studio, vLLM, etc.), fall back to /api/tags
  const modelsUrl = resolved.endsWith('/v1') ? `${resolved}/models` : `${resolved}/v1/models`;
  let res = await providerFetch(fetchFn, modelsUrl, { method: 'GET', headers });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    const tagsUrl = resolved.replace(/\/v1$/, '') + '/api/tags';
    res = await providerFetch(fetchFn, tagsUrl, { method: 'GET', headers });
  }
  await checkProviderResponse(res);
}
