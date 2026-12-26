import { checkProviderResponse, providerFetch, type ChatParams } from './transport.js';
import type { ChatResponse, ChatStreamChunk } from '@minnow/protocol';
import { executeOpenAICompatibleChat, executeOpenAICompatibleStream } from './openai.js';

const OPENROUTER_BASE_URL = 'https://openrouter.ai';
const OPENROUTER_HEADERS = {
  'HTTP-Referer': 'https://kayleegeorge.github.io/blog/minnow-wallet/',
  'X-Title': 'Minnow',
};

export async function openrouterChat(params: ChatParams): Promise<ChatResponse> {
  return executeOpenAICompatibleChat({
    ...params,
    provider: 'openrouter',
    endpointUrl: `${OPENROUTER_BASE_URL}/api/v1/chat/completions`,
    extraHeaders: OPENROUTER_HEADERS,
  });
}

export function openrouterChatStream(params: ChatParams): AsyncGenerator<ChatStreamChunk> {
  return executeOpenAICompatibleStream({
    ...params,
    provider: 'openrouter',
    endpointUrl: `${OPENROUTER_BASE_URL}/api/v1/chat/completions`,
    extraHeaders: OPENROUTER_HEADERS,
  });
}

export async function openrouterTestKey(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const res = await providerFetch(fetchFn, `${OPENROUTER_BASE_URL}/api/v1/auth/key`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${apiKey.trim()}`,
      ...OPENROUTER_HEADERS,
    },
  });
  await checkProviderResponse(res);
}
