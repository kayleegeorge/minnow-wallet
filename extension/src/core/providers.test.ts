import { describe, expect, it, vi } from 'vitest';
import type { ChatStreamChunk } from '@minnow/protocol';
import { executeChat, executeChatStream, testProviderKey } from './providers/router.js';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Provider Router & Adapters', () => {
  it.each(['openai', 'anthropic', 'gemini', 'openrouter', 'ollama'] as const)(
    'uses the restricted transport when checking a %s key',
    async (provider) => {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
      await testProviderKey({ provider, apiKey: 'example', fetchFn });
      expect(fetchFn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      }));
    },
  );

  it('OpenAI: handles chat completion and SSE streaming with usage', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'gpt-4o-mini',
          choices: [
            {
              message: { role: 'assistant', content: 'Hello from OpenAI!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await executeChat({
      provider: 'openai',
      apiKey: 'sk-proj-testkey1234567890',
      model: 'gpt-4o-mini',
      request: { messages: [{ role: 'user', content: 'Hi' }] },
      clampedMaxOutputTokens: 512,
      fetchFn: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          authorization: 'Bearer sk-proj-testkey1234567890',
        }),
      }),
    );
    expect(res.message.content).toBe('Hello from OpenAI!');
    expect(res.usage.inputTokens).toBe(120);
    expect(res.usage.outputTokens).toBe(30);
    expect(res.usage.costSource).toBe('estimated');

    const streamFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"id":"cmpl-2","model":"gpt-4o-mini","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"id":"cmpl-2","model":"gpt-4o-mini","choices":[{"delta":{"content":"lo!"},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"cmpl-2","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":10}}\n\n',
        'data: [DONE]\n\n',
      ]),
    );

    const chunks: ChatStreamChunk[] = [];
    for await (const c of executeChatStream({
      provider: 'openai',
      apiKey: 'sk-proj-testkey1234567890',
      model: 'gpt-4o-mini',
      request: { messages: [{ role: 'user', content: 'Hi' }], stream: true },
      clampedMaxOutputTokens: 512,
      fetchFn: streamFetch,
    })) {
      chunks.push(c);
    }

    const text = chunks
      .filter((c) => c.type === 'text_delta')
      .map((c) => c.text)
      .join('');
    expect(text).toBe('Hello!');
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish?.type === 'finish' && finish.usage.inputTokens).toBe(50);
    expect(finish?.type === 'finish' && finish.usage.outputTokens).toBe(10);
  });

  it('Anthropic: hoists system messages, maps tool_use, and parses SSE events', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":80}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude!"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );

    const chunks: ChatStreamChunk[] = [];
    for await (const c of executeChatStream({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-testkey1234567890',
      model: 'claude-sonnet-4-5',
      request: {
        messages: [
          { role: 'system', content: 'You are concise.' },
          { role: 'user', content: 'Say hi.' },
        ],
      },
      clampedMaxOutputTokens: 1024,
      fetchFn: mockFetch,
    })) {
      chunks.push(c);
    }

    const [, init] = mockFetch.mock.calls[0]!;
    const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(sentBody.system).toBe('You are concise.');
    expect((init?.headers as Record<string, string>)['anthropic-version']).toBe('2023-06-01');

    const text = chunks
      .filter((c) => c.type === 'text_delta')
      .map((c) => c.text)
      .join('');
    expect(text).toBe('Hi Claude!');
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish?.type === 'finish' && finish.usage.inputTokens).toBe(80);
    expect(finish?.type === 'finish' && finish.usage.outputTokens).toBe(25);
  });

  it('Gemini: maps systemInstruction, model role, and parses usageMetadata', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: 'Hello from Gemini!' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 16 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await executeChat({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeGeminiKey1234567890',
      model: 'gemini-2.5-flash',
      request: {
        messages: [
          { role: 'system', content: 'Be helpful.' },
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello!' },
          { role: 'user', content: 'How are you?' },
        ],
      },
      clampedMaxOutputTokens: 512,
      fetchFn: mockFetch,
    });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe(
      'AIzaSyFakeGeminiKey1234567890',
    );
    const body = JSON.parse(String(init?.body)) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ role: string }>;
    };
    expect(body.systemInstruction.parts[0]!.text).toBe('Be helpful.');
    expect(body.contents[1]!.role).toBe('model');
    expect(res.message.content).toBe('Hello from Gemini!');
    expect(res.usage.inputTokens).toBe(64);
    expect(res.usage.outputTokens).toBe(16);
  });

  it('OpenRouter: sends Minnow headers and preserves native provider-reported usage.cost', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'or-123',
          model: 'anthropic/claude-sonnet-4.5',
          choices: [
            {
              message: { role: 'assistant', content: 'Routed!' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 100,
            cost: 0.0042,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await executeChat({
      provider: 'openrouter',
      apiKey: 'sk-or-v1-testkey1234567890',
      model: 'anthropic/claude-sonnet-4.5',
      request: { messages: [{ role: 'user', content: 'Route this' }] },
      clampedMaxOutputTokens: 256,
      fetchFn: mockFetch,
    });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((init?.headers as Record<string, string>)['X-Title']).toBe('Minnow');
    expect((init?.headers as Record<string, string>)['HTTP-Referer']).toBe('https://kayleegeorge.github.io/blog/minnow-wallet/');
    expect(res.usage.costSource).toBe('provider_reported');
    expect(res.usage.estimatedCostUsd).toBe(0.0042);
  });

  it('Ollama: calls local endpoint and marks cost as local_free $0', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"id":"ol-1","model":"llama3.2","choices":[{"delta":{"content":"Local "}}]}\n\n',
        'data: {"id":"ol-1","model":"llama3.2","choices":[{"delta":{"content":"LLM"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );

    const chunks: ChatStreamChunk[] = [];
    for await (const c of executeChatStream({
      provider: 'ollama',
      apiKey: '',
      baseUrl: 'http://localhost:11434',
      model: 'llama3.2',
      request: { messages: [{ role: 'user', content: 'Local test' }] },
      clampedMaxOutputTokens: 256,
      fetchFn: mockFetch,
    })) {
      chunks.push(c);
    }

    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:11434/v1/chat/completions',
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
    );
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish?.type === 'finish' && finish.usage.costSource).toBe('local_free');
    expect(finish?.type === 'finish' && finish.usage.estimatedCostUsd).toBe(0);
  });

  it('strictly redacts API keys and vault secrets from upstream provider errors', async () => {
    const leakedSecret = 'custom-secret-token-xyz-9999';
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        `Invalid API key provided: sk-proj-supersecret1234567890 and also ${leakedSecret}`,
        { status: 401 },
      ),
    );

    await expect(
      executeChat({
        provider: 'openai',
        apiKey: 'sk-proj-supersecret1234567890',
        model: 'gpt-4o-mini',
        request: { messages: [{ role: 'user', content: 'Hi' }] },
        clampedMaxOutputTokens: 128,
        knownSecrets: [leakedSecret],
        fetchFn: mockFetch,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = err as { code?: string; message?: string };
      return (
        e.code === 'PROVIDER_ERROR' &&
        typeof e.message === 'string' &&
        !e.message.includes('sk-proj-supersecret1234567890') &&
        !e.message.includes(leakedSecret) &&
        e.message.includes('[REDACTED]')
      );
    });
  });

  it('Gemini: bills thinking tokens as output', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 900 },
        }),
      ),
    );
    const res = await executeChat({
      provider: 'gemini',
      apiKey: 'AIzaSy-test-00000000000',
      model: 'gemini-2.5-flash',
      request: { messages: [{ role: 'user', content: 'Think hard' }] },
      clampedMaxOutputTokens: 1024,
      fetchFn: mockFetch,
    });
    expect(res.usage.outputTokens).toBe(905);
  });

  it.each([
    ['openai', 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'],
    ['anthropic', 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"claude-sonnet-5-6"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n'],
    ['gemini', 'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n'],
  ] as const)('%s: a stream cut off before its end marker fails instead of finishing', async (provider, body) => {
    const chunks: ChatStreamChunk[] = [];
    const run = async () => {
      for await (const chunk of executeChatStream({
        provider,
        apiKey: 'sk-test-0000000000000000',
        model: 'test-model',
        request: { messages: [{ role: 'user', content: 'Hi' }] },
        clampedMaxOutputTokens: 64,
        fetchFn: vi.fn<typeof fetch>().mockResolvedValueOnce(makeSseResponse([body])),
      })) {
        chunks.push(chunk);
      }
    };
    await expect(run()).rejects.toThrow('stopped before it finished');
    expect(chunks.some((c) => c.type === 'text_delta')).toBe(true);
    expect(chunks.some((c) => c.type === 'finish')).toBe(false);
  });
});
