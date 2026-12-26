import { describe, expect, it } from 'vitest';
import { describeProviderError } from './providerErrors.js';

describe('describeProviderError', () => {
  it('pulls the provider message out of a JSON error body', () => {
    expect(
      describeProviderError('HTTP 404: {"error":{"message":"google/gemini-2.5-flash is not a valid model ID","code":404}}'),
    ).toBe('Model not found (404): google/gemini-2.5-flash is not a valid model ID');
  });

  it('labels the status when the body is not usable', () => {
    expect(describeProviderError('HTTP 402: {"error":{"code":402')).toBe('Out of credit (402)');
    expect(describeProviderError('HTTP 401: ')).toBe('Key was rejected (401)');
  });

  it('scrubs keys and caps the length', () => {
    const key = 'sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789';
    const out = describeProviderError(`HTTP 401: {"error":{"message":"bad key ${key} ${'x'.repeat(400)}"}}`, [key]);
    expect(out).not.toContain(key);
    expect(out.length).toBeLessThanOrEqual(240);
  });

  it('passes through non-HTTP messages', () => {
    expect(describeProviderError('Session budget exceeded.')).toBe('Session budget exceeded.');
  });
});
