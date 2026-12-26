import { checkProviderResponse, providerFetch, type ChatParams } from './transport.js';
import {
  calculateUsageCost,
  estimateInputTokens,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamChunk,
  type ToolCall,
} from '@minnow/protocol';
import { parseSSEStream } from './sse.js';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

interface AnthropicContentBlock {
  type: string;
  [key: string]: unknown;
}

function contentToBlocks(msg: ChatMessage): AnthropicContentBlock[] {
  if (msg.role === 'tool') {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n');
    return [
      {
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        content: text,
      },
    ];
  }

  const blocks: AnthropicContentBlock[] = [];
  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) {
      blocks.push({ type: 'text', text: msg.content });
    }
  } else {
    for (const part of msg.content) {
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url') {
        const dataUriMatch = part.imageUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (dataUriMatch) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: dataUriMatch[1],
              data: dataUriMatch[2],
            },
          });
        } else {
          blocks.push({
            type: 'image',
            source: {
              type: 'url',
              url: part.imageUrl,
            },
          });
        }
      }
    }
  }

  if (msg.role === 'assistant' && msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      let parsedInput: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(tc.arguments);
        if (parsed && typeof parsed === 'object') {
          parsedInput = parsed as Record<string, unknown>;
        }
      } catch {
        parsedInput = { raw: tc.arguments };
      }
      blocks.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: parsedInput,
      });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

function buildAnthropicBody(
  model: string,
  request: ChatRequest,
  clampedMaxOutputTokens: number,
  stream: boolean,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const messages: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }> = [];

  for (const msg of request.messages) {
    if (msg.role === 'system') {
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n');
      if (text.trim()) systemParts.push(text);
      continue;
    }

    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = contentToBlocks(msg);
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  if (request.responseFormat?.type === 'json_object') {
    systemParts.push('Respond strictly with a valid JSON object.');
  } else if (request.responseFormat?.type === 'json_schema') {
    systemParts.push(
      `Respond strictly with valid JSON conforming to this JSON Schema:\n${JSON.stringify(request.responseFormat.schema)}`,
    );
  }

  const body: Record<string, unknown> = {
    model,
    max_tokens: clampedMaxOutputTokens,
    messages,
    stream,
  };

  if (systemParts.length > 0) {
    body.system = systemParts.join('\n\n');
  }
  if (request.temperature !== undefined) {
    body.temperature = Math.min(1, request.temperature);
  }
  if (request.stop && request.stop.length > 0) {
    body.stop_sequences = request.stop;
  }
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: t.parameters,
    }));
    if (request.toolChoice) {
      if (request.toolChoice === 'auto') {
        body.tool_choice = { type: 'auto' };
      } else if (request.toolChoice === 'required') {
        body.tool_choice = { type: 'any' };
      } else if (request.toolChoice === 'none') {
        delete body.tools;
      } else {
        body.tool_choice = { type: 'tool', name: request.toolChoice.name };
      }
    }
  }

  return body;
}

function mapStopReason(reason: string | null | undefined): ChatResponse['finishReason'] {
  if (reason === 'max_tokens') return 'length';
  if (reason === 'tool_use') return 'tool_calls';
  return 'stop';
}

async function sendChat(params: ChatParams, stream: boolean): Promise<Response> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const body = buildAnthropicBody(params.model, params.request, params.clampedMaxOutputTokens, stream);

  const res = await providerFetch(fetchFn, `${ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': params.apiKey.trim(),
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify(body),
    signal: params.signal,
  });

  await checkProviderResponse(res);
  return res;
}

export async function anthropicChat(params: ChatParams): Promise<ChatResponse> {
  const res = await sendChat(params, false);

  const json = (await res.json()) as {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    content?: Array<{
      type: string;
      text?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };

  let textContent = '';
  const toolCalls: ToolCall[] = [];
  for (const block of json.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      textContent += block.text;
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `tool_${toolCalls.length}`,
        name: block.name ?? '',
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
  }

  const inputTokens = json.usage?.input_tokens ?? 0;
  const outputTokens = json.usage?.output_tokens ?? 0;
  const resolvedModel = json.model ?? params.model;
  const usage = calculateUsageCost('anthropic', resolvedModel, inputTokens, outputTokens);
  if (json.usage?.cache_read_input_tokens !== undefined) {
    usage.cachedInputTokens = json.usage.cache_read_input_tokens;
  }

  return {
    id: json.id ?? `msg_${Date.now()}`,
    provider: 'anthropic',
    model: resolvedModel,
    message: {
      role: 'assistant',
      content: textContent,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    },
    finishReason: mapStopReason(json.stop_reason),
    usage,
  };
}

export async function* anthropicChatStream(params: ChatParams): AsyncGenerator<ChatStreamChunk> {
  const res = await sendChat(params, true);
  if (!res.body) {
    throw new Error('Anthropic returned an empty response stream.');
  }

  let started = false;
  let resolvedModel = params.model;
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason: ChatResponse['finishReason'] = 'stop';
  let toolIndex = -1;
  const blockIndexToToolIndex = new Map<number, number>();

  for await (const evt of parseSSEStream(res.body, params.signal)) {
    const raw = evt.data.trim();
    if (!raw) continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = (parsed.type as string | undefined) ?? evt.event;

    if (type === 'message_start') {
      const msg = parsed.message as
        | { id?: string; model?: string; usage?: { input_tokens?: number } }
        | undefined;
      resolvedModel = msg?.model ?? params.model;
      inputTokens = msg?.usage?.input_tokens ?? 0;
      started = true;
      yield {
        type: 'start',
        id: msg?.id ?? `msg_${Date.now()}`,
        provider: 'anthropic',
        model: resolvedModel,
      };
    } else if (type === 'content_block_start') {
      const idx = typeof parsed.index === 'number' ? parsed.index : 0;
      const block = parsed.content_block as
        | { type?: string; id?: string; name?: string }
        | undefined;
      if (block?.type === 'tool_use') {
        toolIndex += 1;
        blockIndexToToolIndex.set(idx, toolIndex);
        yield {
          type: 'tool_call_delta',
          index: toolIndex,
          ...(block.id ? { id: block.id } : {}),
          ...(block.name ? { name: block.name } : {}),
          argumentsDelta: '',
        };
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof parsed.index === 'number' ? parsed.index : 0;
      const delta = parsed.delta as
        | { type?: string; text?: string; thinking?: string; partial_json?: string }
        | undefined;
      if (delta?.type === 'text_delta' && delta.text) {
        yield { type: 'text_delta', text: delta.text };
      } else if (delta?.type === 'thinking_delta' && delta.thinking) {
        yield { type: 'reasoning_delta', text: delta.thinking };
      } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
        const mappedIdx = blockIndexToToolIndex.get(idx) ?? Math.max(0, toolIndex);
        yield {
          type: 'tool_call_delta',
          index: mappedIdx,
          argumentsDelta: delta.partial_json,
        };
      }
    } else if (type === 'message_delta') {
      const delta = parsed.delta as { stop_reason?: string | null } | undefined;
      const usage = parsed.usage as { output_tokens?: number } | undefined;
      if (delta?.stop_reason) {
        finishReason = mapStopReason(delta.stop_reason);
      }
      if (typeof usage?.output_tokens === 'number') {
        outputTokens = usage.output_tokens;
      }
    } else if (type === 'error') {
      const err = parsed.error as { message?: string } | undefined;
      throw new Error(err?.message ?? 'Anthropic stream error.');
    }
  }

  if (!started) {
    yield {
      type: 'start',
      id: `msg_${Date.now()}`,
      provider: 'anthropic',
      model: resolvedModel,
    };
  }

  if (inputTokens === 0 && outputTokens > 0) {
    inputTokens = estimateInputTokens(params.request).tokens;
  }

  yield {
    type: 'finish',
    finishReason,
    usage: calculateUsageCost('anthropic', resolvedModel, inputTokens, outputTokens),
  };
}

export async function anthropicTestKey(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const res = await providerFetch(fetchFn, `${ANTHROPIC_BASE_URL}/v1/models`, {
    method: 'GET',
    headers: {
      'x-api-key': apiKey.trim(),
      'anthropic-version': ANTHROPIC_VERSION,
    },
  });
  await checkProviderResponse(res);
}
