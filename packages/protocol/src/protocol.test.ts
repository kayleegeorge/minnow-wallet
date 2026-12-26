import { describe, expect, it } from 'vitest';
import {
  calculateUsageCost,
  estimateInputTokens,
  estimateMaxCostUsd,
  lookupModelPricing,
  PRICING_REGISTRY,
  maskApiKey,
  redactSecrets,
  validateCallerOrigin,
  validateChatRequest,
  validateCustomEndpointUrl,
} from './index.js';

describe('@minnow/protocol', () => {
  it('redacts known API key patterns and explicit secrets', () => {
    const raw =
      'Auth failed for sk-ant-api03-secretvalue12345 and AIzaSyD1234567890abcdef and Bearer mytoken123456789';
    const clean = redactSecrets(raw, ['custom-secret-999']);
    expect(clean).not.toContain('secretvalue12345');
    expect(clean).not.toContain('AIzaSyD1234567890abcdef');
    expect(clean).not.toContain('mytoken123456789');
    expect(redactSecrets('leaked custom-secret-999 here', ['custom-secret-999'])).toBe(
      'leaked [REDACTED] here',
    );
  });

  it('masks keys without leaking middle characters', () => {
    expect(maskApiKey('sk-ant-api03-abcdef1234567890')).toBe('sk-ant-••••7890');
    expect(maskApiKey('AIzaSyAbCdEfGhIjKlMnOpQr1234')).toBe('AIza••••1234');
  });

  it('validates and strips disallowed parameters from chat requests', () => {
    const clean = validateChatRequest({
      tier: 'balanced',
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 500,
      n: 10,
      baseUrl: 'https://evil.example.com',
      headers: { Authorization: 'steal' },
    });
    expect(clean.messages).toHaveLength(1);
    expect(clean.maxTokens).toBe(500);
    expect('n' in clean).toBe(false);
    expect('baseUrl' in clean).toBe(false);
    expect('headers' in clean).toBe(false);
    // Model tiers were removed; older apps that still send one get it dropped.
    expect('tier' in clean).toBe(false);
  });

  it('rejects image parts that could carry unpriced text', () => {
    const withImage = (imageUrl: string) => ({
      messages: [{ role: 'user', content: [{ type: 'image_url', imageUrl }] }],
    });
    expect(() => validateChatRequest(withImage('data:image/png;base64,iVBORw0KGgo='))).not.toThrow();
    expect(() => validateChatRequest(withImage('https://example.com/a.png'))).not.toThrow();
    expect(() => validateChatRequest(withImage(`https://example.com/${'a'.repeat(3000)}`))).toThrow(/imageUrl/);
    expect(() => validateChatRequest(withImage('data:image/png,not base64 at all'))).toThrow(/imageUrl/);
  });

  it('keeps only the named tool choice and strips unrecognized request fields', () => {
    const messages = [{ role: 'user', content: 'Hello' }];
    const clean = validateChatRequest({ messages, toolChoice: { name: 'draw', extra: 1 }, extra: 2 });
    expect(clean).toEqual({ messages, toolChoice: { name: 'draw' } });
  });

  it('accepts only an origin and path as the endpoint base', () => {
    expect(() => validateCustomEndpointUrl('https://example.org/v1?name=test')).toThrow();
    expect(() => validateCustomEndpointUrl('https://user@example.org/v1')).toThrow();
  });

  it('blocks cloud metadata SSRF and non-localhost plain http', () => {
    expect(() => validateCustomEndpointUrl('http://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => validateCustomEndpointUrl('http://evil.com/v1')).toThrow();
    expect(validateCustomEndpointUrl('http://localhost:11434').hostname).toBe('localhost');
    expect(validateCustomEndpointUrl('https://my-vllm.example.com/v1').protocol).toBe('https:');
  });

  it('validates caller origins strictly', () => {
    expect(validateCallerOrigin('https://cool-game.vercel.app')).toEqual({
      origin: 'https://cool-game.vercel.app',
      isLocalhost: false,
    });
    expect(validateCallerOrigin('http://localhost:5173')).toEqual({
      origin: 'http://localhost:5173',
      isLocalhost: true,
    });
    expect(() => validateCallerOrigin('http://insecure.example.com')).toThrow();
    expect(() => validateCallerOrigin('null')).toThrow();
  });

  it('prices an unknown model at the most expensive known rates', () => {
    const highest = Math.max(...Object.values(PRICING_REGISTRY).map((p) => p.outputPerMillion));
    expect(lookupModelPricing('openrouter', 'someone/brand-new-model').outputPerMillion).toBe(highest);
    expect(lookupModelPricing('openrouter', 'anthropic/claude-opus-5.6-preview')).toEqual(PRICING_REGISTRY['claude-opus-5.6']);
  });

  it('bounds input tokens by UTF-8 bytes so dense text cannot overrun a reservation', () => {
    const cjk = '漢'.repeat(1000); // about one token per character, 3 bytes each
    const est = estimateInputTokens({ messages: [{ role: 'user', content: cjk }] });
    expect(est.tokens).toBeLessThan(1000);
    expect(est.maxTokens).toBe(3000 + 16);
    const emoji = estimateInputTokens({ messages: [{ role: 'user', content: '🐟' }] });
    expect(emoji.maxTokens).toBe(4 + 16);
  });

  it('estimates tokens and calculates costs including local free and OpenRouter reported cost', () => {
    const est = estimateInputTokens({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this diagram' },
            { type: 'image_url', imageUrl: 'https://example.com/a.png' },
          ],
        },
      ],
    });
    expect(est.imageCount).toBe(1);
    expect(est.tokens).toBeGreaterThan(1200);

    expect(estimateMaxCostUsd('ollama', 'llama3.2', 1000, 1000)).toBe(0);
    expect(calculateUsageCost('ollama', 'llama3.2', 500, 500).costSource).toBe('local_free');
    expect(calculateUsageCost('openrouter', 'openai/gpt-4o-mini', 1000, 500, 0.00123)).toEqual({
      inputTokens: 1000,
      outputTokens: 500,
      estimatedCostUsd: 0.00123,
      costSource: 'provider_reported',
    });
  });
});
