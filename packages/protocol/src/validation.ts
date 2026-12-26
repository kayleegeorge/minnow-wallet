import { PROVIDERS } from './providers.js';
import { IMAGE_ASPECT_RATIOS, MinnowError } from './types.js';
import type { ChatMessage, ChatRequest, ConnectOptions, ContentPart, ImageAspectRatio, ProviderId } from './types.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_MESSAGES = 200;
const MAX_TEXT_LENGTH = 400_000;
const MAX_IMAGE_URL_LENGTH = 2048;
const BASE64_IMAGE_DATA_URI = /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_STOP_SEQUENCES = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
  }
  return true;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function assertSafeTree(value: unknown, depth = 0): void {
  if (depth > 20) {
    throw new MinnowError('INVALID_REQUEST', 'Request payload exceeds maximum nesting depth.');
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeTree(item, depth + 1);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, val] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new MinnowError('INVALID_REQUEST', `Disallowed key in payload: ${key}`);
      }
      assertSafeTree(val, depth + 1);
    }
  }
}

/**
 * Validates untrusted page input and rebuilds a ChatRequest from the known fields only.
 * Anything else (e.g. `n`, `baseUrl`, `headers`) is dropped, so raw page JSON never reaches a provider.
 */
export function validateChatRequest(raw: unknown): ChatRequest {
  if (!isPlainObject(raw)) {
    throw new MinnowError('INVALID_REQUEST', 'Chat request must be a JSON object.');
  }
  assertSafeTree(raw);

  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw new MinnowError('INVALID_REQUEST', 'Chat request must include at least one message.');
  }
  if (raw.messages.length > MAX_MESSAGES) {
    throw new MinnowError('INVALID_REQUEST', `Too many messages (max ${MAX_MESSAGES}).`);
  }

  const messages: ChatMessage[] = raw.messages.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new MinnowError('INVALID_REQUEST', `Message at index ${idx} must be an object.`);
    }
    const role = item.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
      throw new MinnowError('INVALID_REQUEST', `Invalid message role at index ${idx}.`);
    }

    let content: string | ContentPart[];
    if (typeof item.content === 'string') {
      if (item.content.length > MAX_TEXT_LENGTH) {
        throw new MinnowError('INVALID_REQUEST', 'Message content exceeds maximum character limit.');
      }
      content = item.content;
    } else if (Array.isArray(item.content)) {
      content = item.content.map((part): ContentPart => {
        if (!isPlainObject(part)) {
          throw new MinnowError('INVALID_REQUEST', 'Content part must be an object.');
        }
        if (part.type === 'text' && typeof part.text === 'string') {
          if (part.text.length > MAX_TEXT_LENGTH) {
            throw new MinnowError('INVALID_REQUEST', 'Text part exceeds maximum character limit.');
          }
          return { type: 'text', text: part.text };
        }
        if (part.type === 'image_url' && typeof part.imageUrl === 'string') {
          // Images are priced as a fixed token count, so anything else must not be able to carry text:
          // a URL is short, and inline data must be a real base64 image.
          const isUrl = part.imageUrl.startsWith('https://') && part.imageUrl.length <= MAX_IMAGE_URL_LENGTH;
          if (!isUrl && !BASE64_IMAGE_DATA_URI.test(part.imageUrl)) {
            throw new MinnowError(
              'INVALID_REQUEST',
              `imageUrl must be an https:// URL of at most ${MAX_IMAGE_URL_LENGTH} characters or a base64 data:image/ URI.`,
            );
          }
          return { type: 'image_url', imageUrl: part.imageUrl };
        }
        throw new MinnowError('INVALID_REQUEST', 'Unsupported content part.');
      });
    } else {
      throw new MinnowError('INVALID_REQUEST', `Message at index ${idx} has invalid content.`);
    }

    const cleanMsg: ChatMessage = { role, content };
    if (typeof item.name === 'string') cleanMsg.name = item.name.slice(0, 128);
    if (typeof item.toolCallId === 'string') cleanMsg.toolCallId = item.toolCallId.slice(0, 128);
    if (Array.isArray(item.toolCalls)) {
      cleanMsg.toolCalls = item.toolCalls.map((tc) => {
        if (
          !isPlainObject(tc) ||
          typeof tc.id !== 'string' ||
          typeof tc.name !== 'string' ||
          typeof tc.arguments !== 'string'
        ) {
          throw new MinnowError('INVALID_REQUEST', 'Invalid toolCall object.');
        }
        return { id: tc.id, name: tc.name, arguments: tc.arguments };
      });
    }
    return cleanMsg;
  });

  const clean: ChatRequest = { messages };

  if (typeof raw.model === 'string' && raw.model.trim()) {
    clean.model = raw.model.trim().slice(0, 128);
  }
  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    clean.temperature = Math.max(0, Math.min(2, raw.temperature));
  }
  if (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0) {
    clean.maxTokens = Math.floor(raw.maxTokens);
  }
  if (typeof raw.stream === 'boolean') {
    clean.stream = raw.stream;
  }
  if (typeof raw.seed === 'number' && Number.isInteger(raw.seed) && raw.seed >= 0 && raw.seed <= 2_147_483_647) {
    clean.seed = raw.seed;
  }
  if (Array.isArray(raw.responseModalities)) {
    const modalities = [
      ...new Set(
        raw.responseModalities.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image'),
      ),
    ];
    if (modalities.length > 0) clean.responseModalities = modalities;
  }
  if (
    typeof raw.imageAspectRatio === 'string' &&
    (IMAGE_ASPECT_RATIOS as readonly string[]).includes(raw.imageAspectRatio)
  ) {
    clean.imageAspectRatio = raw.imageAspectRatio as ImageAspectRatio;
  }
  if (Array.isArray(raw.stop)) {
    clean.stop = raw.stop
      .filter((s): s is string => typeof s === 'string')
      .slice(0, MAX_STOP_SEQUENCES);
  }
  if (Array.isArray(raw.tools)) {
    clean.tools = raw.tools.map((t) => {
      if (!isPlainObject(t) || typeof t.name !== 'string' || !isPlainObject(t.parameters)) {
        throw new MinnowError('INVALID_REQUEST', 'Invalid tool definition.');
      }
      return {
        name: t.name.slice(0, 128),
        ...(typeof t.description === 'string' ? { description: t.description.slice(0, 2048) } : {}),
        parameters: t.parameters,
      };
    });
  }
  if (
    raw.toolChoice === 'auto' ||
    raw.toolChoice === 'none' ||
    raw.toolChoice === 'required'
  ) {
    clean.toolChoice = raw.toolChoice;
  } else if (isPlainObject(raw.toolChoice) && typeof raw.toolChoice.name === 'string') {
    clean.toolChoice = { name: raw.toolChoice.name.slice(0, 128) };
  }
  if (isPlainObject(raw.responseFormat)) {
    if (raw.responseFormat.type === 'text') {
      clean.responseFormat = { type: 'text' };
    } else if (raw.responseFormat.type === 'json_object') {
      clean.responseFormat = { type: 'json_object' };
    } else if (
      raw.responseFormat.type === 'json_schema' &&
      isPlainObject(raw.responseFormat.schema)
    ) {
      clean.responseFormat = {
        type: 'json_schema',
        ...(typeof raw.responseFormat.name === 'string'
          ? { name: raw.responseFormat.name.slice(0, 64) }
          : {}),
        schema: raw.responseFormat.schema,
      };
    }
  }

  return clean;
}

export function validateConnectOptions(raw: unknown): ConnectOptions {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new MinnowError('INVALID_REQUEST', 'Connect options must be an object.');
  }
  assertSafeTree(raw);

  const opts: ConnectOptions = {};
  if (typeof raw.appName === 'string') opts.appName = raw.appName.trim().slice(0, 80);
  if (typeof raw.appIcon === 'string' && raw.appIcon.startsWith('https://')) {
    opts.appIcon = raw.appIcon.slice(0, 512);
  }
  if (Array.isArray(raw.capabilities)) {
    opts.capabilities = raw.capabilities.filter(
      (c): c is NonNullable<ConnectOptions['capabilities']>[number] =>
        c === 'chat' || c === 'chat.stream' || c === 'tools' || c === 'embeddings',
    );
  }
  if (typeof raw.recommendedProvider === 'string' && Object.hasOwn(PROVIDERS, raw.recommendedProvider)) {
    opts.recommendedProvider = raw.recommendedProvider as ProviderId;
  }
  if (typeof raw.recommendedModel === 'string' && raw.recommendedModel.trim()) {
    opts.recommendedModel = raw.recommendedModel.trim().slice(0, 128);
  }
  if (isPlainObject(raw.suggestedBudget)) {
    const { maxUsdPerSession, maxUsdPerDay } = raw.suggestedBudget;
    opts.suggestedBudget = {};
    if (isPositiveNumber(maxUsdPerSession)) opts.suggestedBudget.maxUsdPerSession = Math.min(50, maxUsdPerSession);
    if (isPositiveNumber(maxUsdPerDay)) opts.suggestedBudget.maxUsdPerDay = Math.min(100, maxUsdPerDay);
  }
  return opts;
}

/**
 * Validates a user-entered custom endpoint URL (e.g. Ollama).
 * Blocks cloud metadata IPs and plain HTTP to non-localhost destinations.
 */
export function validateCustomEndpointUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MinnowError('INVALID_REQUEST', 'Invalid endpoint URL.');
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new MinnowError('INVALID_REQUEST', 'Endpoint URLs may contain only an origin and path.');
  }
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

  // Block cloud metadata / link-local ranges
  if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') {
    throw new MinnowError('INVALID_REQUEST', 'Link-local and cloud metadata hosts are blocked.');
  }

  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (parsed.protocol === 'http:' && isLocal) {
    return parsed;
  }

  throw new MinnowError(
    'INVALID_REQUEST',
    'Custom endpoints must use https:// (or http://localhost / http://127.0.0.1).',
  );
}

/**
 * Verifies a web caller origin from Chrome's port.sender.
 * Only https:// origins and local dev http://localhost / http://127.0.0.1 are permitted.
 */
export function validateCallerOrigin(rawOrigin: string | undefined): {
  origin: string;
  isLocalhost: boolean;
} {
  if (!rawOrigin || rawOrigin === 'null') {
    throw new MinnowError('INVALID_REQUEST', 'Opaque or missing caller origin is not allowed.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new MinnowError('INVALID_REQUEST', 'Malformed caller origin.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalhost = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol === 'https:') {
    return { origin: parsed.origin, isLocalhost };
  }
  if (parsed.protocol === 'http:' && isLocalhost) {
    return { origin: parsed.origin, isLocalhost: true };
  }
  throw new MinnowError(
    'INVALID_REQUEST',
    'Minnow only supports HTTPS sites and http://localhost for local development.',
  );
}
