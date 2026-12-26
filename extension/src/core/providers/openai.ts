import { STREAM_CUT_OFF, checkProviderResponse, providerFetch, type ChatParams } from './transport.js';
import { inlineProviderError } from './inlineError.js';
import {
  calculateUsageCost,
  estimateInputTokens,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamChunk,
  type ProviderId,
  type ToolCall,
} from '@minnow/protocol';
import { parseSSEStream } from './sse.js';

const OPENAI_BASE_URL = 'https://api.openai.com';

interface OpenAICompatibleParams extends ChatParams {
  provider: ProviderId;
  endpointUrl: string;
  extraHeaders?: Record<string, string>;
}

function mapMessageToOpenAI(msg: ChatMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: msg.toolCallId ?? '',
      content:
        typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n'),
    };
  }

  const content =
    typeof msg.content === 'string'
      ? msg.content
      : msg.content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : { type: 'image_url', image_url: { url: part.imageUrl } },
        );

  const mapped: Record<string, unknown> = {
    role: msg.role,
    content,
  };
  if (msg.name) mapped.name = msg.name;
  if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
    mapped.tool_calls = msg.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  return mapped;
}

function buildOpenAIChatBody(
  model: string,
  request: ChatRequest,
  clampedMaxOutputTokens: number,
  stream: boolean,
  isOpenAIReasoningModel: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: request.messages.map(mapMessageToOpenAI),
    stream,
  };

  if (isOpenAIReasoningModel) {
    body.max_completion_tokens = clampedMaxOutputTokens;
  } else {
    body.max_tokens = clampedMaxOutputTokens;
    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
  }

  if (request.stop && request.stop.length > 0) {
    body.stop = request.stop;
  }

  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.parameters,
      },
    }));
    if (request.toolChoice) {
      if (typeof request.toolChoice === 'string') {
        body.tool_choice = request.toolChoice;
      } else {
        body.tool_choice = { type: 'function', function: { name: request.toolChoice.name } };
      }
    }
  }

  if (request.responseFormat) {
    if (request.responseFormat.type === 'text') {
      body.response_format = { type: 'text' };
    } else if (request.responseFormat.type === 'json_object') {
      body.response_format = { type: 'json_object' };
    } else if (request.responseFormat.type === 'json_schema') {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: request.responseFormat.name ?? 'response',
          strict: true,
          schema: request.responseFormat.schema,
        },
      };
    }
  }

  if (stream) {
    body.stream_options = { include_usage: true };
  }

  return body;
}

function mapFinishReason(raw: string | null | undefined): ChatResponse['finishReason'] {
  if (raw === 'length') return 'length';
  if (raw === 'tool_calls' || raw === 'function_call') return 'tool_calls';
  if (raw === 'content_filter') return 'content_filter';
  return 'stop';
}

async function sendChat(params: OpenAICompatibleParams, stream: boolean): Promise<Response> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const isReasoning =
    params.provider === 'openai' && /^(o1|o3|o4)/i.test(params.model);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...params.extraHeaders,
  };
  if (params.apiKey.trim()) {
    headers.authorization = `Bearer ${params.apiKey.trim()}`;
  }

  const body = buildOpenAIChatBody(
    params.model,
    params.request,
    params.clampedMaxOutputTokens,
    stream,
    isReasoning,
  );

  const res = await providerFetch(fetchFn, params.endpointUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: params.signal,
  });

  await checkProviderResponse(res);
  return res;
}

export async function executeOpenAICompatibleChat(
  params: OpenAICompatibleParams,
): Promise<ChatResponse> {
  const res = await sendChat(params, false);

  const json = (await res.json()) as {
    id?: string;
    model?: string;
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      finish_reason?: string | null;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };

  const choice = json.choices?.[0];
  const toolCalls: ToolCall[] | undefined = choice?.message?.tool_calls?.map((tc, idx) => ({
    id: tc.id ?? `call_${idx}`,
    name: tc.function?.name ?? '',
    arguments: tc.function?.arguments ?? '{}',
  }));

  const inputTokens = json.usage?.prompt_tokens ?? 0;
  const outputTokens = json.usage?.completion_tokens ?? 0;
  const providerCost = typeof json.usage?.cost === 'number' ? json.usage.cost : undefined;
  const usage = calculateUsageCost(
    params.provider,
    json.model ?? params.model,
    inputTokens,
    outputTokens,
    providerCost,
  );
  if (json.usage?.prompt_tokens_details?.cached_tokens !== undefined) {
    usage.cachedInputTokens = json.usage.prompt_tokens_details.cached_tokens;
  }

  return {
    id: json.id ?? `minnow_${Date.now()}`,
    provider: params.provider,
    model: json.model ?? params.model,
    message: {
      role: 'assistant',
      content: choice?.message?.content ?? '',
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    },
    finishReason: mapFinishReason(choice?.finish_reason),
    usage,
  };
}

export async function* executeOpenAICompatibleStream(
  params: OpenAICompatibleParams,
): AsyncGenerator<ChatStreamChunk> {
  const res = await sendChat(params, true);
  if (!res.body) {
    throw new Error('Upstream provider returned an empty response stream.');
  }

  let started = false;
  let resolvedModel = params.model;
  let finishReason: ChatResponse['finishReason'] = 'stop';
  let inputTokens = 0;
  let outputTokens = 0;
  let providerCost: number | undefined;
  let emittedChars = 0;
  let completed = false;

  for await (const evt of parseSSEStream(res.body, params.signal)) {
    const raw = evt.data.trim();
    if (raw === '[DONE]') completed = true;
    if (!raw || raw === '[DONE]') continue;

    let parsed: {
      id?: string;
      model?: string;
      choices?: Array<{
        delta?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        cost?: number;
      };
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const inline = inlineProviderError(parsed);
    if (inline) throw inline;

    if (parsed.model) resolvedModel = parsed.model;
    if (!started) {
      started = true;
      yield {
        type: 'start',
        id: parsed.id ?? `minnow_${Date.now()}`,
        provider: params.provider,
        model: resolvedModel,
      };
    }

    if (parsed.usage) {
      if (typeof parsed.usage.prompt_tokens === 'number') {
        inputTokens = parsed.usage.prompt_tokens;
      }
      if (typeof parsed.usage.completion_tokens === 'number') {
        outputTokens = parsed.usage.completion_tokens;
      }
      if (typeof parsed.usage.cost === 'number') {
        providerCost = parsed.usage.cost;
      }
    }

    const choice = parsed.choices?.[0];
    if (choice?.delta?.reasoning || choice?.delta?.reasoning_content) {
      const text = (choice.delta.reasoning ?? choice.delta.reasoning_content) ?? '';
      if (text) {
        emittedChars += text.length;
        yield { type: 'reasoning_delta', text };
      }
    }
    if (choice?.delta?.content) {
      emittedChars += choice.delta.content.length;
      yield { type: 'text_delta', text: choice.delta.content };
    }
    if (choice?.delta?.tool_calls) {
      for (const tc of choice.delta.tool_calls) {
        const argsDelta = tc.function?.arguments ?? '';
        emittedChars += argsDelta.length;
        yield {
          type: 'tool_call_delta',
          index: tc.index ?? 0,
          ...(tc.id ? { id: tc.id } : {}),
          ...(tc.function?.name ? { name: tc.function.name } : {}),
          argumentsDelta: argsDelta,
        };
      }
    }
    if (choice?.finish_reason) {
      finishReason = mapFinishReason(choice.finish_reason);
      completed = true;
    }
  }
  if (!completed) throw new Error(STREAM_CUT_OFF);

  if (!started) {
    yield {
      type: 'start',
      id: `minnow_${Date.now()}`,
      provider: params.provider,
      model: resolvedModel,
    };
  }

  // Fallback token estimates if upstream omitted usage in stream
  if (outputTokens === 0 && emittedChars > 0) {
    outputTokens = Math.max(1, Math.ceil(emittedChars / 3.5));
  }
  if (inputTokens === 0 && outputTokens > 0) {
    inputTokens = estimateInputTokens(params.request).tokens;
  }

  yield {
    type: 'finish',
    finishReason,
    usage: calculateUsageCost(
      params.provider,
      resolvedModel,
      inputTokens,
      outputTokens,
      providerCost,
    ),
  };
}

export async function openaiChat(params: ChatParams): Promise<ChatResponse> {
  return executeOpenAICompatibleChat({
    ...params,
    provider: 'openai',
    endpointUrl: `${OPENAI_BASE_URL}/v1/chat/completions`,
  });
}

export function openaiChatStream(params: ChatParams): AsyncGenerator<ChatStreamChunk> {
  return executeOpenAICompatibleStream({
    ...params,
    provider: 'openai',
    endpointUrl: `${OPENAI_BASE_URL}/v1/chat/completions`,
  });
}

export async function openaiTestKey(apiKey: string, fetchFn: typeof fetch = globalThis.fetch): Promise<void> {
  const res = await providerFetch(fetchFn, `${OPENAI_BASE_URL}/v1/models`, {
    method: 'GET',
    headers: { authorization: `Bearer ${apiKey.trim()}` },
  });
  await checkProviderResponse(res);
}
