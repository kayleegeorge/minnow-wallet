import { STREAM_CUT_OFF, checkProviderResponse, providerFetch, type ChatParams } from './transport.js';
import { inlineProviderError } from './inlineError.js';
import {
  calculateUsageCost,
  estimateInputTokens,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamChunk,
  type GeneratedImage,
  type ToolCall,
} from '@minnow/protocol';
import { parseSSEStream } from './sse.js';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

function mapMessageToParts(msg: ChatMessage): GeminiPart[] {
  if (msg.role === 'tool') {
    const raw =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n');
    let parsedResp: Record<string, unknown>;
    try {
      const json = JSON.parse(raw);
      parsedResp = json && typeof json === 'object' ? (json as Record<string, unknown>) : { result: raw };
    } catch {
      parsedResp = { result: raw };
    }
    return [
      {
        functionResponse: {
          name: msg.name ?? msg.toolCallId ?? 'tool',
          response: parsedResp,
        },
      },
    ];
  }

  const parts: GeminiPart[] = [];
  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) parts.push({ text: msg.content });
  } else {
    for (const part of msg.content) {
      if (part.type === 'text') {
        parts.push({ text: part.text });
      } else if (part.type === 'image_url') {
        const match = part.imageUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (match) {
          parts.push({
            inlineData: {
              mimeType: match[1]!,
              data: match[2]!,
            },
          });
        } else {
          parts.push({ text: `[Image URL: ${part.imageUrl}]` });
        }
      }
    }
  }

  if (msg.role === 'assistant' && msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(tc.arguments);
        if (parsed && typeof parsed === 'object') {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = { raw: tc.arguments };
      }
      parts.push({
        functionCall: {
          name: tc.name,
          args,
        },
      });
    }
  }

  return parts.length > 0 ? parts : [{ text: '' }];
}

function buildGeminiBody(
  request: ChatRequest,
  clampedMaxOutputTokens: number,
): Record<string, unknown> {
  const systemParts: Array<{ text: string }> = [];
  const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = [];

  for (const msg of request.messages) {
    if (msg.role === 'system') {
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n');
      if (text.trim()) systemParts.push({ text });
      continue;
    }

    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const parts = mapMessageToParts(msg);
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: clampedMaxOutputTokens,
  };
  if (request.temperature !== undefined) {
    generationConfig.temperature = request.temperature;
  }
  if (request.stop && request.stop.length > 0) {
    generationConfig.stopSequences = request.stop;
  }
  if (request.seed !== undefined) {
    generationConfig.seed = request.seed;
  }
  if (request.responseModalities?.includes('image')) {
    generationConfig.responseModalities = request.responseModalities.map((m) => m.toUpperCase());
    if (request.imageAspectRatio) {
      generationConfig.imageConfig = { aspectRatio: request.imageAspectRatio };
    }
  }
  if (request.responseFormat?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  } else if (request.responseFormat?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = request.responseFormat.schema;
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig,
  };

  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }

  if (request.tools && request.tools.length > 0 && request.toolChoice !== 'none') {
    body.tools = [
      {
        functionDeclarations: request.tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.parameters,
        })),
      },
    ];
  }

  return body;
}

/** Gemini answers a blocked prompt with no candidates; say so instead of returning nothing. */
function throwIfPromptBlocked(payload: GeminiResponsePayload): void {
  const reason = payload.promptFeedback?.blockReason;
  if (reason && !payload.candidates?.length) {
    throw new Error(`Gemini's safety filter blocked this prompt (${reason}).`);
  }
}

function mapGeminiFinishReason(reason: string | undefined, hasToolCalls: boolean): ChatResponse['finishReason'] {
  if (hasToolCalls) return 'tool_calls';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'SAFETY' || reason === 'RECITATION') return 'content_filter';
  return 'stop';
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
        inlineData?: { mimeType?: string; data?: string };
        functionCall?: { name?: string; args?: Record<string, unknown> };
      }>;
    };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    /** Thinking tokens, billed at the output rate but not included in candidatesTokenCount. */
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

function outputTokenCount(usage: GeminiResponsePayload['usageMetadata']): number | undefined {
  if (usage?.candidatesTokenCount === undefined && usage?.thoughtsTokenCount === undefined) return undefined;
  return (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
}

async function sendChat(params: ChatParams, stream: boolean) {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const cleanModel = params.model.replace(/^models\//, '');
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const url = `${GEMINI_BASE_URL}/v1beta/models/${encodeURIComponent(cleanModel)}:${method}`;
  const body = buildGeminiBody(params.request, params.clampedMaxOutputTokens);

  const res = await providerFetch(fetchFn, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': params.apiKey.trim(),
    },
    body: JSON.stringify(body),
    signal: params.signal,
  });

  await checkProviderResponse(res);
  return { res, cleanModel };
}

export async function geminiChat(params: ChatParams): Promise<ChatResponse> {
  const { res, cleanModel } = await sendChat(params, false);

  const json = (await res.json()) as GeminiResponsePayload;
  throwIfPromptBlocked(json);
  const candidate = json.candidates?.[0];
  let content = '';
  const toolCalls: ToolCall[] = [];
  const images: GeneratedImage[] = [];
  const wantsImages = params.request.responseModalities?.includes('image') ?? false;

  for (const part of candidate?.content?.parts ?? []) {
    if (part.text && !part.thought) {
      content += part.text;
    } else if (
      wantsImages &&
      !part.thought &&
      part.inlineData?.data &&
      /^image\/(png|jpeg|webp)$/.test(part.inlineData.mimeType ?? '')
    ) {
      images.push({ mimeType: part.inlineData.mimeType!, data: part.inlineData.data });
    } else if (part.functionCall) {
      toolCalls.push({
        id: `call_${toolCalls.length}`,
        name: part.functionCall.name ?? '',
        arguments: JSON.stringify(part.functionCall.args ?? {}),
      });
    }
  }

  const inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens = outputTokenCount(json.usageMetadata) ?? 0;
  const usage = calculateUsageCost('gemini', cleanModel, inputTokens, outputTokens);
  if (json.usageMetadata?.cachedContentTokenCount !== undefined) {
    usage.cachedInputTokens = json.usageMetadata.cachedContentTokenCount;
  }

  return {
    id: `gem_${Date.now()}`,
    provider: 'gemini',
    model: cleanModel,
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(images.length > 0 ? { images } : {}),
    },
    finishReason: mapGeminiFinishReason(candidate?.finishReason, toolCalls.length > 0),
    usage,
  };
}

export async function* geminiChatStream(params: ChatParams): AsyncGenerator<ChatStreamChunk> {
  const { res, cleanModel } = await sendChat(params, true);
  if (!res.body) {
    throw new Error('Gemini returned an empty response stream.');
  }

  yield {
    type: 'start',
    id: `gem_${Date.now()}`,
    provider: 'gemini',
    model: cleanModel,
  };

  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason: ChatResponse['finishReason'] = 'stop';
  let toolIndex = 0;
  let hasToolCalls = false;
  let completed = false;

  for await (const evt of parseSSEStream(res.body, params.signal)) {
    const raw = evt.data.trim();
    if (!raw || raw === '[DONE]') continue;

    let parsed: GeminiResponsePayload;
    try {
      parsed = JSON.parse(raw) as GeminiResponsePayload;
    } catch {
      continue;
    }
    const inline = inlineProviderError(parsed);
    if (inline) throw inline;
    throwIfPromptBlocked(parsed);

    if (parsed.usageMetadata) {
      if (typeof parsed.usageMetadata.promptTokenCount === 'number') {
        inputTokens = parsed.usageMetadata.promptTokenCount;
      }
      outputTokens = outputTokenCount(parsed.usageMetadata) ?? outputTokens;
    }

    const candidate = parsed.candidates?.[0];
    for (const part of candidate?.content?.parts ?? []) {
      if (part.text) {
        if (part.thought) {
          yield { type: 'reasoning_delta', text: part.text };
        } else {
          yield { type: 'text_delta', text: part.text };
        }
      } else if (part.functionCall) {
        hasToolCalls = true;
        yield {
          type: 'tool_call_delta',
          index: toolIndex,
          id: `call_${toolIndex}`,
          name: part.functionCall.name ?? '',
          argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
        };
        toolIndex += 1;
      }
    }

    if (candidate?.finishReason) {
      finishReason = mapGeminiFinishReason(candidate.finishReason, hasToolCalls);
      completed = true;
    }
  }
  if (!completed) throw new Error(STREAM_CUT_OFF);

  if (inputTokens === 0 && outputTokens > 0) {
    inputTokens = estimateInputTokens(params.request).tokens;
  }

  yield {
    type: 'finish',
    finishReason,
    usage: calculateUsageCost('gemini', cleanModel, inputTokens, outputTokens),
  };
}

export async function geminiTestKey(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const res = await providerFetch(fetchFn, `${GEMINI_BASE_URL}/v1beta/models?pageSize=1`, {
    method: 'GET',
    headers: {
      'x-goog-api-key': apiKey.trim(),
    },
  });
  await checkProviderResponse(res);
}
