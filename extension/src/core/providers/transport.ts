import type { ChatRequest } from '@minnow/protocol';

export interface ChatParams {
  apiKey: string;
  model: string;
  request: ChatRequest;
  clampedMaxOutputTokens: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

/** Thrown when a stream ends without the provider's end-of-answer marker, so the call is charged by estimate. */
export const STREAM_CUT_OFF = 'The answer stopped before it finished (the connection dropped).';

// Every credentialed request, including key tests, must stay on its configured endpoint.
export function providerFetch(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  return fetchFn(url, {
    ...init,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
}

export async function checkProviderResponse(res: Response): Promise<void> {
  if (res.ok) return;
  const reader = res.body?.getReader();
  let diagnostic = '';
  if (reader) {
    try {
      const { value } = await reader.read();
      diagnostic = new TextDecoder().decode(value?.subarray(0, 500));
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
  throw new Error(`HTTP ${res.status}: ${diagnostic || res.statusText}`);
}
