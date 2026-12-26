import { describe, expect, it, vi } from 'vitest';
import { MinnowError, validateChatRequest, type ChatRequest } from '@minnow/protocol';
import { executeChat, executeChatStream } from './providers/router.js';

const imageRequest: ChatRequest = {
  model: 'gemini-3.1-flash-image',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Knit a coat in the masked area.' },
        { type: 'image_url', imageUrl: 'data:image/png;base64,AAAA' },
      ],
    },
  ],
  responseModalities: ['image'],
  imageAspectRatio: '4:3',
  seed: 42,
};

describe('image output (Gemini)', () => {
  it('validation keeps responseModalities and a known aspect ratio, drops unknown ones', () => {
    const clean = validateChatRequest({ ...imageRequest, imageAspectRatio: '7:5', responseModalities: ['image', 'video'] });
    expect(clean.responseModalities).toEqual(['image']);
    expect(clean.imageAspectRatio).toBeUndefined();
    expect(validateChatRequest(imageRequest).imageAspectRatio).toBe('4:3');
  });

  it('asks Gemini for IMAGE output on the pinned model and returns the images', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Here you go' },
                  { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
                  { inlineData: { mimeType: 'text/html', data: 'PGh0bWw+' } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 1120 },
        }),
      ),
    );
    const res = await executeChat({
      provider: 'gemini',
      apiKey: 'test-key',
      model: 'gemini-3.1-flash-image',
      request: imageRequest,
      clampedMaxOutputTokens: 4096,
      fetchFn,
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url)).toContain('/models/gemini-3.1-flash-image:generateContent');
    const body = JSON.parse(String(init?.body));
    expect(body.generationConfig.responseModalities).toEqual(['IMAGE']);
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '4:3' });
    expect(body.generationConfig.seed).toBe(42);
    expect(res.model).toBe('gemini-3.1-flash-image');
    expect(res.message.images).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
    expect(res.usage.estimatedCostUsd).toBeGreaterThan(0.06);
  });

  it('rejects image output on providers that cannot return images instead of answering with text', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      executeChat({
        provider: 'anthropic',
        apiKey: 'k',
        model: 'claude-sonnet-5-6',
        request: imageRequest,
        clampedMaxOutputTokens: 100,
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(MinnowError);
    expect(fetchFn).not.toHaveBeenCalled();

    const gen = executeChatStream({
      provider: 'gemini',
      apiKey: 'k',
      model: 'gemini-3.1-flash-image',
      request: imageRequest,
      clampedMaxOutputTokens: 100,
      fetchFn,
    });
    await expect(gen.next()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
