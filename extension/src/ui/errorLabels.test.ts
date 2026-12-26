import { describe, expect, it } from 'vitest';
import { activityFailureText } from './errorLabels.js';

const entry = { id: 'a', timestamp: 1, origin: 'https://x.dev', provider: 'openrouter', model: 'm', inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, costSource: 'estimated', latencyMs: 1, status: 'error' } as const;

describe('activityFailureText', () => {
  it('prefers the saved reason', () => {
    expect(activityFailureText({ ...entry, errorCode: 'PROVIDER_ERROR', errorMessage: 'Out of credit (402)' })).toBe('Out of credit (402)');
  });
  it('falls back to a plain label once the reason is gone', () => {
    expect(activityFailureText({ ...entry, errorCode: 'BUDGET_EXCEEDED' })).toBe('Spending limit reached');
    expect(activityFailureText({ ...entry })).toBe('Request failed');
  });
});
