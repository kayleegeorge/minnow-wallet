import { afterEach, describe, expect, it, vi } from 'vitest';
import { MinnowClient, MinnowError } from '@minnow/sdk';
import type {
  AllowanceSummary,
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  MinnowErrorCode,
  MinnowWindowProvider,
} from '@minnow/sdk';
import { createMinnowFetch } from './index.js';

function createMockAllowance(): AllowanceSummary {
  return {
    connected: true,
    status: 'active',
    origin: 'https://app.example',
    provider: 'openai',
    model: 'gpt-4o-mini',
    capabilities: ['chat', 'chat.stream', 'tools'],
    budget: {
      maxUsdPerSession: 2,
      maxUsdPerDay: 10,
      spentUsdSession: 0,
      spentUsdToday: 0,
      remainingUsdSession: 2,
      maxTotalInputTokens: 100_000,
      maxTotalOutputTokens: 50_000,
      usedInputTokens: 0,
      usedOutputTokens: 0,
    },
    expiresAt: null,
  };
}

function createMockProvider(
  overrides: Partial<MinnowWindowProvider> = {},
): MinnowWindowProvider {
  return {
    isMinnow: true,
    version: '0.1.0',
    connect: vi.fn(async () => createMockAllowance()),
    disconnect: vi.fn(async () => undefined),
    getAllowance: vi.fn(async () => createMockAllowance()),
    requestAllowanceUpdate: vi.fn(async () => createMockAllowance()),
    chat: vi.fn(
      async (): Promise<ChatResponse> => ({
        id: 'chatcmpl-123',
        provider: 'openai',
        model: 'gpt-4o-mini',
        message: {
          role: 'assistant',
          content: 'Hello from OpenAI adapter!',
        },
        finishReason: 'stop',
        usage: {
          inputTokens: 15,
          outputTokens: 7,
          estimatedCostUsd: 0.0001,
          costSource: 'provider_reported',
        },
      }),
    ),
    stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
      yield { type: 'start', id: 'chatcmpl-stream-1', provider: 'openai', model: 'gpt-4o-mini' };
      yield { type: 'text_delta', text: 'Hello ' };
      yield { type: 'text_delta', text: 'world!' };
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 3,
          estimatedCostUsd: 0.00005,
          costSource: 'estimated',
        },
      };
    }),
    on: vi.fn(() => vi.fn()),
    ...overrides,
  };
}

function parseSseEvents(rawText: string): Array<unknown | '[DONE]'> {
  return rawText
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const payload = block.replace(/^data:\s*/, '');
      return payload === '[DONE]' ? '[DONE]' : JSON.parse(payload);
    });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('createMinnowFetch', () => {
  it('translates non-streaming OpenAI chat completion requests and responses', async () => {
    const captured: ChatRequest[] = [];
    const provider = createMockProvider({
      chat: vi.fn(async (req: ChatRequest): Promise<ChatResponse> => {
        captured.push(req);
        return {
          id: 'chatcmpl-abc',
          provider: 'openai',
          model: 'gpt-4o',
          message: { role: 'assistant', content: '{"ok":true}' },
          finishReason: 'stop',
          usage: {
            inputTokens: 25,
            outputTokens: 10,
            estimatedCostUsd: 0.0002,
            costSource: 'provider_reported',
          },
        };
      }),
    });

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(provider) });
    const response = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'Be concise.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this image' },
              { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_tokens: 256,
        stop: 'END',
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');

    expect(captured[0]).toEqual({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'Be concise.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image' },
            { type: 'image_url', imageUrl: 'https://example.com/cat.png' },
          ],
        },
      ],
      responseFormat: { type: 'json_object' },
      temperature: 0.2,
      maxTokens: 256,
      stop: ['END'],
    });

    const json = (await response.json()) as Record<string, unknown>;
    expect(json).toMatchObject({
      id: 'chatcmpl-abc',
      object: 'chat.completion',
      model: 'gpt-4o',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"ok":true}' },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 25,
        completion_tokens: 10,
        total_tokens: 35,
      },
    });
  });

  it('treats old tier names and a missing model as the user\'s own model', async () => {
    const captured: ChatRequest[] = [];
    const provider = createMockProvider({
      chat: vi.fn(async (req: ChatRequest): Promise<ChatResponse> => {
        captured.push(req);
        return {
          id: 'chatcmpl-tier',
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          message: { role: 'assistant', content: 'ok' },
          finishReason: 'stop',
          usage: {
            inputTokens: 5,
            outputTokens: 2,
            estimatedCostUsd: 0.00001,
            costSource: 'estimated',
          },
        };
      }),
    });

    const minnowFetch = createMinnowFetch({
      client: new MinnowClient(provider),
    });

    for (const tier of ['default', 'fast', 'balanced', 'reasoning'] as const) {
      await minnowFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: tier,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
    }

    await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'no model specified' }],
      }),
    });

    expect(captured).toHaveLength(5);
    for (const req of captured) {
      expect(req.model).toBeUndefined();
      expect('tier' in req).toBe(false);
    }
  });

  it('translates tool definitions, tool_choice, and non-streaming tool call responses', async () => {
    const captured: ChatRequest[] = [];
    const provider = createMockProvider({
      chat: vi.fn(async (req: ChatRequest): Promise<ChatResponse> => {
        captured.push(req);
        return {
          id: 'chatcmpl-tool-1',
          provider: 'openai',
          model: 'gpt-4o-mini',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'call_1',
                name: 'get_weather',
                arguments: '{"city":"Paris"}',
              },
            ],
          },
          finishReason: 'tool_calls',
          usage: {
            inputTokens: 30,
            outputTokens: 12,
            estimatedCostUsd: 0.0001,
            costSource: 'estimated',
          },
        };
      }),
    });

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(provider) });
    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'balanced',
        messages: [
          { role: 'user', content: 'Weather in Paris?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_prev',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Lyon"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_prev', content: '{"temp":20}' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get current weather',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          },
        ],
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
      }),
    });

    expect(captured[0]?.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Get current weather',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ]);
    expect(captured[0]?.toolChoice).toEqual({ name: 'get_weather' });
    expect(captured[0]?.messages[1]).toEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_prev', name: 'get_weather', arguments: '{"city":"Lyon"}' }],
    });
    expect(captured[0]?.messages[2]).toEqual({
      role: 'tool',
      toolCallId: 'call_prev',
      content: '{"temp":20}',
    });

    const json = (await res.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          role: string;
          content: string | null;
          tool_calls: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    expect(json.choices[0]?.finish_reason).toBe('tool_calls');
    expect(json.choices[0]?.message.content).toBeNull();
    expect(json.choices[0]?.message.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
      },
    ]);
  });

  it('streams OpenAI-compatible SSE chunks including text and tool call deltas', async () => {
    const provider = createMockProvider({
      stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
        yield { type: 'start', id: 'chatcmpl-s2', provider: 'openai', model: 'gpt-4o-mini' };
        yield { type: 'text_delta', text: 'Checking ' };
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 'call_99',
          name: 'search',
          argumentsDelta: '{"q":',
        };
        yield {
          type: 'tool_call_delta',
          index: 0,
          argumentsDelta: '"minnow"}',
        };
        yield {
          type: 'finish',
          finishReason: 'tool_calls',
          usage: {
            inputTokens: 12,
            outputTokens: 8,
            estimatedCostUsd: 0.0001,
            costSource: 'estimated',
          },
        };
      }),
    });

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(provider) });
    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'fast',
        stream: true,
        messages: [{ role: 'user', content: 'Search for minnow' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const text = await res.text();
    const events = parseSseEvents(text);

    expect(events[0]).toMatchObject({
      id: 'chatcmpl-s2',
      object: 'chat.completion.chunk',
      model: 'gpt-4o-mini',
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
    expect(events[1]).toMatchObject({
      id: 'chatcmpl-s2',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'Checking ' }, finish_reason: null }],
    });
    expect(events[2]).toMatchObject({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_99',
                type: 'function',
                function: { name: 'search', arguments: '{"q":' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    expect(events[3]).toMatchObject({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"minnow"}' } }],
          },
          finish_reason: null,
        },
      ],
    });
    expect(events[4]).toMatchObject({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    });
    expect(events[5]).toBe('[DONE]');
  });

  it('auto-connects and retries when NOT_CONNECTED is thrown and autoConnect is set', async () => {
    let attempts = 0;
    const provider = createMockProvider({
      chat: vi.fn(async (): Promise<ChatResponse> => {
        attempts += 1;
        if (attempts === 1) {
          throw { code: 'NOT_CONNECTED', message: 'Site not connected' };
        }
        return {
          id: 'chatcmpl-retried',
          provider: 'openai',
          model: 'gpt-4o-mini',
          message: { role: 'assistant', content: 'Connected and answered!' },
          finishReason: 'stop',
          usage: {
            inputTokens: 5,
            outputTokens: 4,
            estimatedCostUsd: 0.00001,
            costSource: 'estimated',
          },
        };
      }),
    });

    const minnowFetch = createMinnowFetch({
      client: new MinnowClient(provider),
      autoConnect: { appName: 'AutoConnect App' },
    });

    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(provider.connect).toHaveBeenCalledWith({ appName: 'AutoConnect App' });
    expect(attempts).toBe(2);
  });

  it('returns 503 OpenAI error JSON when wallet is not installed', async () => {
    vi.stubGlobal('window', undefined);
    const minnowFetch = createMinnowFetch();

    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: {
        message: 'Minnow wallet extension is not installed or unavailable.',
        type: 'WALLET_NOT_INSTALLED',
        code: 'WALLET_NOT_INSTALLED',
      },
    });
  });

  it.each<[MinnowErrorCode, number]>([
    ['NOT_CONNECTED', 401],
    ['WALLET_LOCKED', 401],
    ['USER_REJECTED', 401],
    ['BUDGET_EXCEEDED', 402],
    ['TOKEN_LIMIT_EXCEEDED', 402],
    ['RATE_LIMITED', 429],
    ['LOOP_DETECTED', 429],
    ['INVALID_REQUEST', 400],
    ['MODEL_NOT_ALLOWED', 403],
    ['PROVIDER_ERROR', 502],
  ])('maps MinnowError %s to HTTP %i in OpenAI error JSON format', async (code, expectedStatus) => {
    const provider = createMockProvider({
      chat: vi.fn(async () => {
        throw new MinnowError(code, `Failure: ${code}`);
      }),
    });

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(provider) });
    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(expectedStatus);
    expect(await res.json()).toEqual({
      error: {
        message: `Failure: ${code}`,
        type: code,
        code,
      },
    });
  });

  it('maps immediate streaming errors to HTTP error JSON before starting SSE', async () => {
    const provider = createMockProvider({
      stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
        yield { type: 'error', code: 'BUDGET_EXCEEDED', message: 'Daily cap hit' };
      }),
    });

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(provider) });
    const res = await minnowFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'fast',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: {
        message: 'Daily cap hit',
        type: 'BUDGET_EXCEEDED',
        code: 'BUDGET_EXCEEDED',
      },
    });
  });

  it('passes non-chat-completions requests through to global fetch', async () => {
    const passthroughResponse = new Response(JSON.stringify({ data: [] }), { status: 200 });
    const fetchSpy = vi.fn(async () => passthroughResponse);
    vi.stubGlobal('fetch', fetchSpy);

    const minnowFetch = createMinnowFetch({ client: new MinnowClient(createMockProvider()) });
    const res = await minnowFetch('https://api.openai.com/v1/models', { method: 'GET' });

    expect(res).toBe(passthroughResponse);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
