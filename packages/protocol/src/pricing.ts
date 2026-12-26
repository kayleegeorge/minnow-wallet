import type { ChatRequest, ProviderId, UsageInfo } from './types.js';

export interface ModelPricing {
  /** USD per 1,000,000 input tokens */
  inputPerMillion: number;
  /** USD per 1,000,000 output tokens */
  outputPerMillion: number;
}

/** Conservative fallback when a model ID is unrecognized (protects budget caps). */
export const FALLBACK_MODEL_PRICING: ModelPricing = {
  inputPerMillion: 3.0,
  outputPerMillion: 15.0,
};

// Standard paid-tier list prices, USD per 1M tokens, checked against each provider's own
// pricing page on 2026-12-24. Keys are matched exactly, then by prefix in this order, so a
// longer id must come before any shorter id it starts with.
// Models already shut down by their provider are left out: a request to one fails anyway.
export const PRICING_REGISTRY: Record<string, ModelPricing> = {
  // Anthropic (platform.claude.com/docs/en/about-claude/pricing)
  'claude-fable-5-2': { inputPerMillion: 8.0, outputPerMillion: 40.0 },
  'claude-fable-5-1': { inputPerMillion: 10.0, outputPerMillion: 50.0 },
  'claude-fable-5': { inputPerMillion: 10.0, outputPerMillion: 50.0 },
  'claude-opus-5-6': { inputPerMillion: 4.0, outputPerMillion: 20.0 },
  'claude-opus-5-5': { inputPerMillion: 4.0, outputPerMillion: 20.0 },
  'claude-opus-5': { inputPerMillion: 5.0, outputPerMillion: 25.0 },
  'claude-opus-4': { inputPerMillion: 5.0, outputPerMillion: 25.0 },
  'claude-sonnet-5-6': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'claude-sonnet-5-5': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'claude-sonnet-5': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'claude-sonnet-4-6': { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  // Haiku 5.5 is $0.10 / $0.50 up to a 100K-token prompt and $0.50 / $2.50 above it.
  'claude-haiku-5-5': { inputPerMillion: 0.1, outputPerMillion: 0.5 },
  'claude-haiku-4-5': { inputPerMillion: 1.0, outputPerMillion: 5.0 },

  // OpenAI (developers.openai.com/api/docs/pricing)
  'gpt-6.3-astra': { inputPerMillion: 8.0, outputPerMillion: 40.0 },
  'gpt-6.2-astra': { inputPerMillion: 8.0, outputPerMillion: 40.0 },
  'gpt-6-astra': { inputPerMillion: 10.0, outputPerMillion: 50.0 },
  'gpt-6.2-sol': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'gpt-6.1-sol': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'gpt-6-sol': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'gpt-6.1-terra': { inputPerMillion: 1.0, outputPerMillion: 5.0 },
  'gpt-6-luna': { inputPerMillion: 0.1, outputPerMillion: 0.5 },
  'gpt-5.6-sol': { inputPerMillion: 5.0, outputPerMillion: 30.0 },
  'gpt-5.6-terra': { inputPerMillion: 2.0, outputPerMillion: 12.0 },
  'gpt-5.6-luna': { inputPerMillion: 0.2, outputPerMillion: 1.2 },
  'gpt-5.5-pro': { inputPerMillion: 30.0, outputPerMillion: 180.0 },
  'gpt-5.5': { inputPerMillion: 5.0, outputPerMillion: 30.0 },
  'gpt-5.4-pro': { inputPerMillion: 30.0, outputPerMillion: 180.0 },
  'gpt-5.4-mini': { inputPerMillion: 0.75, outputPerMillion: 4.5 },
  'gpt-5.4': { inputPerMillion: 2.5, outputPerMillion: 15.0 },
  'gpt-5.2-pro': { inputPerMillion: 21.0, outputPerMillion: 168.0 },
  'gpt-5.2': { inputPerMillion: 1.75, outputPerMillion: 14.0 },
  // Deprecated, shut down January 14, 2027.
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10.0 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4.1': { inputPerMillion: 2.0, outputPerMillion: 8.0 },

  // Google Gemini (aistudio.google.com/docs/pricing). Image models bill image output
  // tokens at the image rate, which is what "output" holds for them.
  'gemini-nano-banana-3': { inputPerMillion: 1.5, outputPerMillion: 30.0 },
  'gemini-nano-banana-2.1': { inputPerMillion: 1.5, outputPerMillion: 30.0 },
  'gemini-3.1-flash-lite-image': { inputPerMillion: 0.25, outputPerMillion: 30.0 },
  'gemini-3.1-flash-image': { inputPerMillion: 0.5, outputPerMillion: 60.0 },
  'gemini-3-pro-image': { inputPerMillion: 2.0, outputPerMillion: 120.0 },
  'gemini-2.5-flash-image': { inputPerMillion: 0.3, outputPerMillion: 30.0 },
  'gemini-helium': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  'gemini-4-carbon': { inputPerMillion: 4.0, outputPerMillion: 20.0 },
  'gemini-4-neon': { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  'gemini-4-hydrogen': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  // 3.8 and 3.6 Flash are $0.75 / $3.75 until December 31, 2026, then this.
  'gemini-3.8-flash': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  'gemini-3.6-flash': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  'gemini-3.5-flash-lite': { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  'gemini-3.1-flash-lite': { inputPerMillion: 0.25, outputPerMillion: 1.5 },
  // Long prompts (over 200K) cost $4 / $18.
  'gemini-3.1-pro': { inputPerMillion: 2.0, outputPerMillion: 12.0 },
  'gemini-3-flash': { inputPerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-2.5-flash-lite': { inputPerMillion: 0.1, outputPerMillion: 0.4 },

  // OpenRouter ids that differ from the provider's own (dots instead of dashes).
  'claude-fable-5.2': { inputPerMillion: 8.0, outputPerMillion: 40.0 },
  'claude-opus-5.6': { inputPerMillion: 4.0, outputPerMillion: 20.0 },
  'claude-sonnet-5.6': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
  'claude-haiku-5.5': { inputPerMillion: 0.1, outputPerMillion: 0.5 },
};

export function lookupModelPricing(provider: ProviderId, model: string): ModelPricing {
  if (provider === 'ollama') {
    return { inputPerMillion: 0, outputPerMillion: 0 };
  }
  const normalized = model.trim().toLowerCase();
  if (PRICING_REGISTRY[normalized]) {
    return PRICING_REGISTRY[normalized];
  }
  // Strip a provider prefix like "openai/gpt-6.3-astra", then match a dated or suffixed id by prefix
  const withoutPrefix = normalized.includes('/') ? normalized.split('/').slice(1).join('/') : normalized;
  if (PRICING_REGISTRY[withoutPrefix]) {
    return PRICING_REGISTRY[withoutPrefix];
  }
  for (const [key, pricing] of Object.entries(PRICING_REGISTRY)) {
    if (withoutPrefix.startsWith(key)) {
      return pricing;
    }
  }
  return FALLBACK_MODEL_PRICING;
}

const TOKENS_PER_IMAGE_ESTIMATE = 1200;

export function estimateInputTokens(request: ChatRequest): { tokens: number; imageCount: number } {
  let chars = 0;
  let imageCount = 0;

  for (const msg of request.messages) {
    chars += 16; // role + framing overhead
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          chars += part.text.length;
        } else if (part.type === 'image_url') {
          imageCount += 1;
        }
      }
    }
    if (msg.toolCalls) {
      chars += JSON.stringify(msg.toolCalls).length;
    }
  }

  if (request.tools && request.tools.length > 0) {
    chars += JSON.stringify(request.tools).length;
  }

  if (request.responseFormat && request.responseFormat.type === 'json_schema') {
    chars += JSON.stringify(request.responseFormat.schema).length;
  }

  const textTokens = Math.ceil(chars / 3.5);
  return {
    tokens: textTokens + imageCount * TOKENS_PER_IMAGE_ESTIMATE,
    imageCount,
  };
}

export function estimateMaxCostUsd(
  provider: ProviderId,
  model: string,
  estimatedInputTokenCount: number,
  clampedMaxOutputTokens: number,
): number {
  return priceTokens(lookupModelPricing(provider, model), estimatedInputTokenCount, clampedMaxOutputTokens);
}

function priceTokens(pricing: ModelPricing, inputTokens: number, outputTokens: number): number {
  return roundUsd(
    (Math.max(0, inputTokens) / 1_000_000) * pricing.inputPerMillion +
      (Math.max(0, outputTokens) / 1_000_000) * pricing.outputPerMillion,
  );
}

export function calculateUsageCost(
  provider: ProviderId,
  model: string,
  inputTokens: number,
  outputTokens: number,
  providerReportedUsd?: number,
): UsageInfo {
  if (provider === 'ollama') {
    return {
      inputTokens,
      outputTokens,
      estimatedCostUsd: 0,
      costSource: 'local_free',
    };
  }
  if (typeof providerReportedUsd === 'number' && Number.isFinite(providerReportedUsd) && providerReportedUsd >= 0) {
    return {
      inputTokens,
      outputTokens,
      estimatedCostUsd: roundUsd(providerReportedUsd),
      costSource: 'provider_reported',
    };
  }
  return {
    inputTokens,
    outputTokens,
    estimatedCostUsd: priceTokens(lookupModelPricing(provider, model), inputTokens, outputTokens),
    costSource: 'estimated',
  };
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
