import { afterEach, describe, expect, it } from 'vitest';
import { executeChat, executeChatStream, PROVIDER_TIMEOUTS } from './providers/router.js';
import { describeProviderError } from './providerErrors.js';

const base = { apiKey: 'sk-test-key-123456', clampedMaxOutputTokens: 50, request: { messages: [{ role: 'user' as const, content: 'hi' }] } };
const saved = { ...PROVIDER_TIMEOUTS };
afterEach(() => Object.assign(PROVIDER_TIMEOUTS, saved));

async function drain(gen: AsyncGenerator<unknown>) {
  const out: unknown[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

const hang = ((_: string, init: RequestInit) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as unknown as typeof fetch;

describe('provider failure handling', () => {
  it('times out a provider that never answers, as a provider error rather than a cancel', async () => {
    PROVIDER_TIMEOUTS.firstResponseMs = 20;
    await expect(executeChat({ ...base, provider: 'openai', model: 'gpt-5.5', fetchFn: hang } as never)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: expect.stringContaining('stopped responding'),
    });
  });

  it('times out a stream that goes silent', async () => {
    PROVIDER_TIMEOUTS.streamSilenceMs = 30;
    const fetchFn = (async (_: string, init: RequestInit) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hi' } }] }) + '\n\n'));
        init.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      },
    }))) as unknown as typeof fetch;
    await expect(drain(executeChatStream({ ...base, provider: 'openrouter', model: 'm', fetchFn } as never))).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: expect.stringContaining('no data for'),
    });
  });

  it('ends a stream that keeps talking past the total time limit', async () => {
    PROVIDER_TIMEOUTS.totalMs = 60;
    const fetchFn = (async (_: string, init: RequestInit) => new Response(new ReadableStream({
      start(c) {
        const chunk = new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hi' } }] }) + '\n\n');
        const timer = setInterval(() => c.enqueue(chunk), 10);
        init.signal?.addEventListener('abort', () => {
          clearInterval(timer);
          c.error(new DOMException('aborted', 'AbortError'));
        });
      },
    }))) as unknown as typeof fetch;
    await expect(drain(executeChatStream({ ...base, provider: 'openrouter', model: 'm', fetchFn } as never))).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: expect.stringContaining('still running after'),
    });
  });

  it('a real cancel still reads as a cancel', async () => {
    const ctl = new AbortController();
    const p = executeChat({ ...base, provider: 'openai', model: 'gpt-5.5', fetchFn: hang, signal: ctl.signal } as never);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('surfaces an error event sent mid-stream', async () => {
    const body = 'data: ' + JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } }) + '\n\n';
    const fetchFn = (async () => new Response(body)) as unknown as typeof fetch;
    const err = await drain(executeChatStream({ ...base, provider: 'openrouter', model: 'm', fetchFn } as never)).catch((e) => e);
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(describeProviderError(err.message)).toBe('Out of credit (402): Insufficient credits');
  });

  it("explains a prompt blocked by Gemini's safety filter", async () => {
    const fetchFn = (async () => Response.json({ promptFeedback: { blockReason: 'SAFETY' } })) as unknown as typeof fetch;
    await expect(executeChat({ ...base, provider: 'gemini', model: 'gemini-3.8-flash', fetchFn } as never)).rejects.toMatchObject({
      message: expect.stringContaining('safety filter blocked this prompt (SAFETY)'),
    });
  });

  it('words network failures and unreadable replies plainly', () => {
    expect(describeProviderError('Failed to fetch')).toBe("Couldn't reach the provider (offline, blocked, or wrong address)");
    expect(describeProviderError('Unexpected token < in JSON at position 0')).toBe("The provider sent a reply Minnow couldn't read");
  });
});
