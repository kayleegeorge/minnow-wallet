import { describe, expect, it } from 'vitest';
import { listModels } from './providers/models.js';

const fakeFetch = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

describe('listModels', () => {
  it('keeps only OpenAI chat models, newest first', async () => {
    const models = await listModels({
      provider: 'openai',
      apiKey: 'sk-test-0000000000000000',
      fetchFn: fakeFetch({
        data: [
          { id: 'gpt-4o-mini', created: 1 },
          { id: 'text-embedding-3-small', created: 9 },
          { id: 'gpt-5.5', created: 5 },
          { id: 'gpt-4o-realtime-preview', created: 6 },
          { id: 'whisper-1', created: 7 },
        ],
      }),
    });
    expect(models.map((m) => m.id)).toEqual(['gpt-5.5', 'gpt-4o-mini']);
  });

  it('lists Gemini generateContent models with newer versions first', async () => {
    const models = await listModels({
      provider: 'gemini',
      apiKey: 'AIzaSy-test-00000000000',
      fetchFn: fakeFetch({
        models: [
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
        ],
      }),
    });
    expect(models).toEqual([
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    ]);
  });

  it('puts current flagships first even when their ids carry no version number', async () => {
    const gm = (id: string) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] });
    const gemini = await listModels({
      provider: 'gemini',
      apiKey: 'AIzaSy-test-00000000000',
      fetchFn: fakeFetch({
        models: ['gemini-3.8-flash', 'gemini-live-1', 'gemini-transcribe-1', 'gemini-4-neon', 'gemini-helium'].map(gm),
      }),
    });
    expect(gemini.map((m) => m.id)).toEqual(['gemini-helium', 'gemini-4-neon', 'gemini-3.8-flash']);

    const openai = await listModels({
      provider: 'openai',
      apiKey: 'sk-test-0000000000000000',
      fetchFn: fakeFetch({
        data: [
          { id: 'gpt-5.5', created: 9 },
          { id: 'gpt-6-luna', created: 3 },
          { id: 'gpt-6.3-astra', created: 8 },
        ],
      }),
    });
    expect(openai.map((m) => m.id)).toEqual(['gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.5']);
  });
});

import { executeChat } from './providers/router.js';

describe('temperature fallback', () => {
  it('retries once without temperature when the provider rejects it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if ('temperature' in body) {
        return new Response('{"error":{"message":"temperature is not supported with this model"}}', { status: 400 });
      }
      return Response.json({ id: 'x', model: 'm', choices: [{ message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const res = await executeChat({
      provider: 'openrouter',
      apiKey: 'sk-or-test',
      model: 'some/model',
      request: { messages: [{ role: 'user', content: 'hi' }], temperature: 0.5 },
      clampedMaxOutputTokens: 50,
      fetchFn,
    } as never);
    expect(res.message.content).toBe('Hi');
    expect(bodies).toHaveLength(2);
    expect('temperature' in bodies[1]!).toBe(false);
  });
});
