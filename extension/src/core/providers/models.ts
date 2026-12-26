import { PROVIDERS, type ProviderId } from '@minnow/protocol';
import { checkProviderResponse, providerFetch } from './transport.js';
import { resolveOllamaBaseUrl } from './ollama.js';
import { ANTHROPIC_VERSION } from './anthropic.js';

export interface ListedModel {
  id: string;
  label: string;
}

const MAX_MODELS = 400;

// Model ids that aren't for chat: speech, images-only, embeddings, moderation and the like.
const NON_CHAT = /(embed|tts|whisper|transcribe|audio|realtime|moderation|dall-e|davinci|babbage|search|aqa|imagen|veo|-image-generation|computer-use|codex-mini-latest)/i;

async function getJson(fetchFn: typeof fetch, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await providerFetch(fetchFn, url, { method: 'GET', headers });
  await checkProviderResponse(res);
  return res.json();
}

/** Ask the provider which models this key can use, newest first. */
export async function listModels(params: {
  provider: ProviderId;
  apiKey: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}): Promise<ListedModel[]> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const key = params.apiKey.trim();
  let out: Array<ListedModel & { sort: number }> = [];

  switch (params.provider) {
    case 'anthropic': {
      const body = (await getJson(fetchFn, 'https://api.anthropic.com/v1/models?limit=100', {
        'x-api-key': key,
        'anthropic-version': ANTHROPIC_VERSION,
      })) as { data?: Array<{ id: string; display_name?: string; created_at?: string }> };
      out = (body.data ?? []).map((m) => ({
        id: m.id,
        label: m.display_name || m.id,
        sort: m.created_at ? Date.parse(m.created_at) : 0,
      }));
      break;
    }
    case 'openai': {
      const body = (await getJson(fetchFn, 'https://api.openai.com/v1/models', {
        authorization: `Bearer ${key}`,
      })) as { data?: Array<{ id: string; created?: number }> };
      out = (body.data ?? [])
        .filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !NON_CHAT.test(m.id) && !/instruct/.test(m.id))
        .map((m) => ({ id: m.id, label: m.id, sort: m.created ?? 0 }));
      break;
    }
    case 'gemini': {
      const body = (await getJson(
        fetchFn,
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
        { 'x-goog-api-key': key },
      )) as {
        models?: Array<{ name: string; displayName?: string; supportedGenerationMethods?: string[] }>;
      };
      out = (body.models ?? [])
        .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m) => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name }))
        .filter((m) => /^gemini/.test(m.id) && !/(embed|aqa|tts|transcribe|live|native-audio|omni|robotics)/i.test(m.id))
        .map((m) => ({ ...m, sort: versionScore(m.id) }));
      break;
    }
    case 'openrouter': {
      const body = (await getJson(fetchFn, 'https://openrouter.ai/api/v1/models', {
        authorization: `Bearer ${key}`,
      })) as { data?: Array<{ id: string; name?: string; created?: number }> };
      out = (body.data ?? []).map((m) => ({ id: m.id, label: m.name || m.id, sort: m.created ?? 0 }));
      break;
    }
    case 'ollama': {
      const base = resolveOllamaBaseUrl(params.baseUrl).replace(/\/v1$/, '');
      const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
      const body = (await getJson(fetchFn, `${base}/api/tags`, headers)) as {
        models?: Array<{ name: string; modified_at?: string }>;
      };
      out = (body.models ?? []).map((m) => ({
        id: m.name,
        label: m.name,
        sort: m.modified_at ? Date.parse(m.modified_at) : 0,
      }));
      break;
    }
  }

  // The provider's current flagship models go first, in our order; the rest newest first.
  const popular = PROVIDERS[params.provider].popularModels.map((m) => m.id);
  const rank = (id: string) => {
    const i = popular.indexOf(id);
    return i < 0 ? popular.length : i;
  };
  const seen = new Set<string>();
  return out
    .filter((m) => typeof m.id === 'string' && m.id && !seen.has(m.id) && seen.add(m.id))
    .sort((a, b) => rank(a.id) - rank(b.id) || b.sort - a.sort || a.id.localeCompare(b.id))
    .slice(0, MAX_MODELS)
    .map(({ id, label }) => ({ id, label }));
}

/** Rough "newer is bigger" score from a model id's version number, e.g. gemini-4-neon beats gemini-3.8-flash. */
function versionScore(id: string): number {
  const v = /(\d+(?:\.\d+)?)/.exec(id);
  const num = v ? Number(v[1]) : 0;
  const preview = /(preview|exp)/.test(id) ? -0.01 : 0;
  return num + preview;
}
