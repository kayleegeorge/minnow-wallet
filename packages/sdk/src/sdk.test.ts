import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MINNOW_ANNOUNCE_EVENT,
  MINNOW_REQUEST_EVENT,
  MinnowClient,
  MinnowError,
  detectMinnow,
  discoverMinnowProviders,
  normalizeMinnowError,
} from './index.js';
import type {
  AllowanceSummary,
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  MinnowProviderInfo,
  MinnowWindowProvider,
} from './index.js';

function createMockAllowance(): AllowanceSummary {
  return {
    connected: true,
    status: 'active',
    origin: 'https://example.com',
    provider: 'openai',
    model: 'gpt-4o-mini',
    capabilities: ['chat', 'chat.stream', 'tools'],
    budget: {
      maxUsdPerSession: 1,
      maxUsdPerDay: 5,
      spentUsdSession: 0.05,
      spentUsdToday: 0.1,
      remainingUsdSession: 0.95,
      maxTotalInputTokens: 100_000,
      maxTotalOutputTokens: 50_000,
      usedInputTokens: 500,
      usedOutputTokens: 200,
    },
    expiresAt: null,
  };
}

function createMockChatResponse(): ChatResponse {
  return {
    id: 'chatcmpl-test-1',
    provider: 'openai',
    model: 'gpt-4o-mini',
    message: {
      role: 'assistant',
      content: 'Hello from Minnow!',
    },
    finishReason: 'stop',
    usage: {
      inputTokens: 12,
      outputTokens: 6,
      estimatedCostUsd: 0.0001,
      costSource: 'estimated',
    },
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
    chat: vi.fn(async () => createMockChatResponse()),
    stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
      yield { type: 'start', id: 'stream-1', provider: 'openai', model: 'gpt-4o-mini' };
      yield { type: 'text_delta', text: 'Hello ' };
      yield { type: 'text_delta', text: 'world' };
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          estimatedCostUsd: 0.00005,
          costSource: 'estimated',
        },
      };
    }),
    on: vi.fn(() => vi.fn()),
    ...overrides,
  };
}

function installMockWindow(extra: Record<string, unknown> = {}) {
  const target = new EventTarget();
  const mockWin = Object.assign(
    {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    },
    extra,
  );
  vi.stubGlobal('window', mockWin);
  return mockWin;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('discoverMinnowProviders & detectMinnow', () => {
  it('returns empty array / null safely when window is undefined', async () => {
    vi.stubGlobal('window', undefined);
    expect(await discoverMinnowProviders(10)).toEqual([]);
    expect(await detectMinnow({ timeoutMs: 10 })).toBeNull();
  });

  it('discovers providers via EIP-6963 events and deduplicates by rdns and reference', async () => {
    const win = installMockWindow();
    const providerA = createMockProvider();
    const providerB = createMockProvider();
    const infoA: MinnowProviderInfo = {
      rdns: 'app.minnow.extension',
      name: 'Minnow Wallet',
      version: '0.1.0',
      icon: 'data:image/svg+xml,...',
    };
    const infoB: MinnowProviderInfo = {
      rdns: 'io.other.minnow',
      name: 'Other Minnow',
      version: '0.2.0',
      icon: 'data:image/svg+xml,...',
    };

    win.addEventListener(MINNOW_REQUEST_EVENT, () => {
      // Valid first provider
      win.dispatchEvent(
        new CustomEvent(MINNOW_ANNOUNCE_EVENT, { detail: { info: infoA, provider: providerA } }),
      );
      // Duplicate by rdns (different provider object)
      win.dispatchEvent(
        new CustomEvent(MINNOW_ANNOUNCE_EVENT, {
          detail: { info: infoA, provider: createMockProvider() },
        }),
      );
      // Duplicate by provider reference (different rdns)
      win.dispatchEvent(
        new CustomEvent(MINNOW_ANNOUNCE_EVENT, {
          detail: { info: { ...infoB, rdns: 'app.minnow.dup' }, provider: providerA },
        }),
      );
      // Invalid announcement (isMinnow !== true)
      win.dispatchEvent(
        new CustomEvent(MINNOW_ANNOUNCE_EVENT, {
          detail: { info: { ...infoB, rdns: 'bad.provider' }, provider: { isMinnow: false } },
        }),
      );
      // Second valid provider announced shortly after
      setTimeout(() => {
        win.dispatchEvent(
          new CustomEvent(MINNOW_ANNOUNCE_EVENT, { detail: { info: infoB, provider: providerB } }),
        );
      }, 10);
    });

    const providers = await discoverMinnowProviders(120);
    expect(providers).toHaveLength(2);
    expect(providers[0]?.info).toEqual(infoA);
    expect(providers[0]?.provider).toBe(providerA);
    expect(providers[1]?.info).toEqual(infoB);
    expect(providers[1]?.provider).toBe(providerB);
  });

  it('falls back to window.minnow when no EIP-6963 announcement occurs', async () => {
    const fallbackProvider = createMockProvider({ version: '0.3.0' });
    installMockWindow({ minnow: fallbackProvider });

    const providers = await discoverMinnowProviders(20);
    expect(providers).toHaveLength(1);
    expect(providers[0]?.provider).toBe(fallbackProvider);
    expect(providers[0]?.info.version).toBe('0.3.0');
  });

  it('does not duplicate window.minnow if the same provider announced via EIP-6963', async () => {
    const provider = createMockProvider();
    const info: MinnowProviderInfo = {
      rdns: 'app.minnow.extension',
      name: 'Minnow',
      version: '0.1.0',
      icon: '',
    };
    const win = installMockWindow({ minnow: provider });
    win.addEventListener(MINNOW_REQUEST_EVENT, () => {
      win.dispatchEvent(
        new CustomEvent(MINNOW_ANNOUNCE_EVENT, { detail: { info, provider } }),
      );
    });

    const client = await detectMinnow({ timeoutMs: 30 });
    expect(client).toBeInstanceOf(MinnowClient);
    expect(client?.info).toEqual(info);

    const list = await discoverMinnowProviders(30);
    expect(list).toHaveLength(1);
  });
});

describe('MinnowClient', () => {
  it('delegates connect, disconnect, getAllowance, requestAllowanceUpdate, chat, and on', async () => {
    const unsubscribe = vi.fn();
    const provider = createMockProvider({
      on: vi.fn(() => unsubscribe),
    });
    const info: MinnowProviderInfo = {
      rdns: 'app.minnow.extension',
      name: 'Minnow',
      version: '0.1.0',
      icon: '',
    };
    const client = new MinnowClient(provider, info);

    expect(client.info).toEqual(info);

    const allowance = await client.connect({ appName: 'Demo' });
    expect(allowance.connected).toBe(true);
    expect(provider.connect).toHaveBeenCalledWith({ appName: 'Demo' });

    expect(await client.getAllowance()).toEqual(allowance);

    await client.requestAllowanceUpdate({ suggestedBudget: { maxUsdPerSession: 2 } });
    expect(provider.requestAllowanceUpdate).toHaveBeenCalledWith({
      suggestedBudget: { maxUsdPerSession: 2 },
    });

    const request: ChatRequest = {
      messages: [{ role: 'user', content: 'Hi' }],
    };
    const res = await client.chat(request);
    expect(res.message.content).toBe('Hello from Minnow!');
    expect(provider.chat).toHaveBeenCalledWith(request, undefined);

    const listener = vi.fn();
    const off = client.on('allowanceChanged', listener);
    expect(provider.on).toHaveBeenCalledWith('allowanceChanged', listener);
    off();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await client.disconnect();
    expect(provider.disconnect).toHaveBeenCalledTimes(1);
  });

  it('streams chunks cleanly', async () => {
    const provider = createMockProvider();
    const client = new MinnowClient(provider);

    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of client.stream({
      messages: [{ role: 'user', content: 'Stream please' }],
      stream: true,
    })) {
      chunks.push(chunk);
    }

    expect(chunks.map((c) => c.type)).toEqual(['start', 'text_delta', 'text_delta', 'finish']);
  });

  it('supports AbortSignal for chat (pre-aborted and in-flight)', async () => {
    const provider = createMockProvider({
      chat: vi.fn(
        () =>
          new Promise<ChatResponse>(() => {
            // Never resolves unless aborted
          }),
      ),
    });
    const client = new MinnowClient(provider);

    const preAborted = new AbortController();
    preAborted.abort('cancelled upfront');
    await expect(
      client.chat({ messages: [{ role: 'user', content: 'test' }] }, { signal: preAborted.signal }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MinnowError);
      expect((err as MinnowError).code).toBe('ABORTED');
      return true;
    });
    expect(provider.chat).not.toHaveBeenCalled();

    const inFlight = new AbortController();
    const pending = client.chat(
      { messages: [{ role: 'user', content: 'test' }] },
      { signal: inFlight.signal },
    );
    setTimeout(() => inFlight.abort(), 15);
    await expect(pending).rejects.toMatchObject({
      name: 'MinnowError',
      code: 'ABORTED',
    });
  });

  it('supports AbortSignal for stream and cleans up iterator', async () => {
    const cleanupSpy = vi.fn();
    const provider = createMockProvider({
      stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
        try {
          yield { type: 'start', id: 's1', provider: 'openai', model: 'gpt-4o-mini' };
          yield { type: 'text_delta', text: 'first' };
          await new Promise((resolve) => setTimeout(resolve, 200));
          yield { type: 'text_delta', text: 'never' };
        } finally {
          cleanupSpy();
        }
      }),
    });
    const client = new MinnowClient(provider);
    const controller = new AbortController();

    const received: ChatStreamChunk[] = [];
    let caught: unknown;
    try {
      for await (const chunk of client.stream(
        { messages: [{ role: 'user', content: 'hi' }], stream: true },
        { signal: controller.signal },
      )) {
        received.push(chunk);
        if (chunk.type === 'text_delta') {
          controller.abort();
        }
      }
    } catch (err) {
      caught = err;
    }

    expect(received).toHaveLength(2);
    expect(caught).toBeInstanceOf(MinnowError);
    expect((caught as MinnowError).code).toBe('ABORTED');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it('cleans up underlying provider iterator when consumer breaks out of stream early', async () => {
    const cleanupSpy = vi.fn();
    const provider = createMockProvider({
      stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
        try {
          yield { type: 'start', id: 's2', provider: 'openai', model: 'gpt-4o-mini' };
          yield { type: 'text_delta', text: 'first' };
          yield { type: 'text_delta', text: 'second' };
        } finally {
          cleanupSpy();
        }
      }),
    });
    const client = new MinnowClient(provider);

    for await (const chunk of client.stream({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })) {
      if (chunk.type === 'text_delta') break;
    }

    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it('normalizes plain { code, message, details } provider errors into MinnowError instances', async () => {
    const plainError = {
      code: 'BUDGET_EXCEEDED',
      message: 'Session budget of $1.00 reached.',
      details: { remainingUsd: 0 },
    };

    const provider = createMockProvider({
      chat: vi.fn(async () => {
        throw plainError;
      }),
      stream: vi.fn(async function* (): AsyncIterable<ChatStreamChunk> {
        yield { type: 'start', id: 's1', provider: 'openai', model: 'gpt-4o-mini' };
        throw {
          code: 'RATE_LIMITED',
          message: 'Too many requests',
          details: { retryAfterMs: 3000 },
        };
      }),
    });
    const client = new MinnowClient(provider);

    let chatErr: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err) {
      chatErr = err;
    }

    expect(chatErr).toBeInstanceOf(MinnowError);
    expect((chatErr as MinnowError).code).toBe('BUDGET_EXCEEDED');
    expect((chatErr as MinnowError).message).toBe('Session budget of $1.00 reached.');
    expect((chatErr as MinnowError).details).toEqual({ remainingUsd: 0 });

    let streamErr: unknown;
    try {
      for await (const _chunk of client.stream({
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })) {
        // consume
      }
    } catch (err) {
      streamErr = err;
    }

    expect(streamErr).toBeInstanceOf(MinnowError);
    expect((streamErr as MinnowError).code).toBe('RATE_LIMITED');
    expect((streamErr as MinnowError).details).toEqual({ retryAfterMs: 3000 });

    const fallbackErr = normalizeMinnowError(new Error('boom'));
    expect(fallbackErr).toBeInstanceOf(MinnowError);
    expect(fallbackErr.code).toBe('PROVIDER_ERROR');
    expect(fallbackErr.message).toBe('boom');
  });
});
