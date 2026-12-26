import { detectMinnow, MinnowClient, MinnowError, normalizeMinnowError } from '@minnow/sdk';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ConnectOptions,
  ContentPart,
  MinnowErrorCode,
  ResponseFormat,
  ToolCall,
  ToolDefinition,
} from '@minnow/sdk';

export interface MinnowFetchOptions {
  client?: MinnowClient;
  autoConnect?: ConnectOptions;
}

// These names mean "the model the user picked in Minnow". `default` is the one to use; the tier
// names are from older apps. (The OpenAI SDK requires a model, so apps need some placeholder.)
const LEGACY_TIER_NAMES = new Set(['default', 'fast', 'balanced', 'reasoning']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mapMinnowErrorToStatus(code: MinnowErrorCode): number {
  switch (code) {
    case 'WALLET_NOT_INSTALLED':
    case 'WALLET_DISCONNECTED':
    case 'NO_PROVIDER_CONFIGURED':
      return 503;
    case 'WALLET_LOCKED':
    case 'NOT_CONNECTED':
    case 'USER_REJECTED':
      return 401;
    case 'BUDGET_EXCEEDED':
    case 'TOKEN_LIMIT_EXCEEDED':
      return 402;
    case 'RATE_LIMITED':
    case 'LOOP_DETECTED':
      return 429;
    case 'INVALID_REQUEST':
      return 400;
    case 'MODEL_NOT_ALLOWED':
    case 'CAPABILITY_NOT_ALLOWED':
    case 'BACKGROUND_TAB_BLOCKED':
    case 'IFRAME_BLOCKED':
      return 403;
    case 'ABORTED':
      return 499;
    case 'PROVIDER_ERROR':
    default:
      return 502;
  }
}

function createOpenAiErrorResponse(error: MinnowError): Response {
  const status = mapMinnowErrorToStatus(error.code);
  return new Response(JSON.stringify(openAiErrorBody(error)), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function translateContent(rawContent: unknown): string | ContentPart[] {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (rawContent === null || rawContent === undefined) {
    return '';
  }
  if (!Array.isArray(rawContent)) {
    throw new MinnowError('INVALID_REQUEST', 'Message content must be a string, array, or null.');
  }

  return rawContent.map((part): ContentPart => {
    if (!isRecord(part)) {
      throw new MinnowError('INVALID_REQUEST', 'Content part must be an object.');
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image_url') {
      if (typeof part.imageUrl === 'string') {
        return { type: 'image_url', imageUrl: part.imageUrl };
      }
      if (typeof part.image_url === 'string') {
        return { type: 'image_url', imageUrl: part.image_url };
      }
      if (isRecord(part.image_url) && typeof part.image_url.url === 'string') {
        return { type: 'image_url', imageUrl: part.image_url.url };
      }
    }
    throw new MinnowError('INVALID_REQUEST', 'Unsupported content part in message.');
  });
}

function translateToolCalls(rawToolCalls: unknown): ToolCall[] {
  if (!Array.isArray(rawToolCalls)) {
    throw new MinnowError('INVALID_REQUEST', 'tool_calls must be an array.');
  }

  return rawToolCalls.map((tc): ToolCall => {
    if (!isRecord(tc) || typeof tc.id !== 'string') {
      throw new MinnowError('INVALID_REQUEST', 'Invalid tool call object.');
    }

    if (isRecord(tc.function) && typeof tc.function.name === 'string') {
      const args =
        typeof tc.function.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc.function.arguments ?? {});
      return {
        id: tc.id,
        name: tc.function.name,
        arguments: args,
      };
    }

    if (typeof tc.name === 'string' && typeof tc.arguments === 'string') {
      return {
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      };
    }

    throw new MinnowError('INVALID_REQUEST', 'Invalid tool call function payload.');
  });
}

function translateMessages(rawMessages: unknown): ChatMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new MinnowError('INVALID_REQUEST', 'messages must be a non-empty array.');
  }

  return rawMessages.map((raw, idx): ChatMessage => {
    if (!isRecord(raw)) {
      throw new MinnowError('INVALID_REQUEST', `Message at index ${idx} must be an object.`);
    }

    const rawRole = raw.role === 'developer' ? 'system' : raw.role;
    if (
      rawRole !== 'system' &&
      rawRole !== 'user' &&
      rawRole !== 'assistant' &&
      rawRole !== 'tool'
    ) {
      throw new MinnowError('INVALID_REQUEST', `Invalid role at message index ${idx}.`);
    }

    const msg: ChatMessage = {
      role: rawRole,
      content: translateContent(raw.content),
    };

    if (typeof raw.name === 'string') {
      msg.name = raw.name;
    }

    const toolCallId =
      typeof raw.tool_call_id === 'string'
        ? raw.tool_call_id
        : typeof raw.toolCallId === 'string'
          ? raw.toolCallId
          : undefined;
    if (toolCallId !== undefined) {
      msg.toolCallId = toolCallId;
    }

    const rawToolCalls = raw.tool_calls ?? raw.toolCalls;
    if (rawToolCalls !== undefined) {
      msg.toolCalls = translateToolCalls(rawToolCalls);
    }

    return msg;
  });
}

function translateTools(rawTools: unknown): ToolDefinition[] {
  if (!Array.isArray(rawTools)) {
    throw new MinnowError('INVALID_REQUEST', 'tools must be an array.');
  }

  return rawTools.map((tool): ToolDefinition => {
    if (!isRecord(tool)) {
      throw new MinnowError('INVALID_REQUEST', 'Each tool must be an object.');
    }

    if (tool.type === 'function' && isRecord(tool.function) && typeof tool.function.name === 'string') {
      return {
        name: tool.function.name,
        ...(typeof tool.function.description === 'string'
          ? { description: tool.function.description }
          : {}),
        parameters: isRecord(tool.function.parameters)
          ? tool.function.parameters
          : { type: 'object', properties: {} },
      };
    }

    if (typeof tool.name === 'string' && isRecord(tool.parameters)) {
      return {
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        parameters: tool.parameters,
      };
    }

    throw new MinnowError('INVALID_REQUEST', 'Unsupported tool definition format.');
  });
}

function translateToolChoice(rawChoice: unknown): ChatRequest['toolChoice'] {
  if (rawChoice === 'auto' || rawChoice === 'none' || rawChoice === 'required') {
    return rawChoice;
  }
  if (isRecord(rawChoice)) {
    if (
      rawChoice.type === 'function' &&
      isRecord(rawChoice.function) &&
      typeof rawChoice.function.name === 'string'
    ) {
      return { name: rawChoice.function.name };
    }
    if (typeof rawChoice.name === 'string') {
      return { name: rawChoice.name };
    }
  }
  throw new MinnowError('INVALID_REQUEST', 'Unsupported tool_choice value.');
}

function translateResponseFormat(rawFormat: unknown): ResponseFormat {
  if (!isRecord(rawFormat)) {
    throw new MinnowError('INVALID_REQUEST', 'response_format must be an object.');
  }

  if (rawFormat.type === 'text') {
    return { type: 'text' };
  }
  if (rawFormat.type === 'json_object') {
    return { type: 'json_object' };
  }
  if (rawFormat.type === 'json_schema') {
    if (isRecord(rawFormat.json_schema) && isRecord(rawFormat.json_schema.schema)) {
      return {
        type: 'json_schema',
        ...(typeof rawFormat.json_schema.name === 'string'
          ? { name: rawFormat.json_schema.name }
          : {}),
        schema: rawFormat.json_schema.schema,
      };
    }
    if (isRecord(rawFormat.schema)) {
      return {
        type: 'json_schema',
        ...(typeof rawFormat.name === 'string' ? { name: rawFormat.name } : {}),
        schema: rawFormat.schema,
      };
    }
  }

  throw new MinnowError('INVALID_REQUEST', 'Unsupported response_format value.');
}

function translateOpenAiRequest(body: Record<string, unknown>): ChatRequest {
  const req: ChatRequest = {
    messages: translateMessages(body.messages),
  };

  if (typeof body.model === 'string' && body.model.trim().length > 0) {
    const trimmedModel = body.model.trim();
    if (!LEGACY_TIER_NAMES.has(trimmedModel)) req.model = trimmedModel;
  }

  if (body.tools !== undefined) {
    req.tools = translateTools(body.tools);
  }

  if (body.tool_choice !== undefined) {
    req.toolChoice = translateToolChoice(body.tool_choice);
  }

  if (body.response_format !== undefined) {
    req.responseFormat = translateResponseFormat(body.response_format);
  }

  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    req.temperature = body.temperature;
  }

  const maxTokens =
    typeof body.max_tokens === 'number'
      ? body.max_tokens
      : typeof body.max_completion_tokens === 'number'
        ? body.max_completion_tokens
        : undefined;
  if (maxTokens !== undefined && Number.isFinite(maxTokens)) {
    req.maxTokens = maxTokens;
  }

  if (typeof body.stop === 'string') {
    req.stop = [body.stop];
  } else if (Array.isArray(body.stop)) {
    req.stop = body.stop.filter((s): s is string => typeof s === 'string');
  }

  if (typeof body.stream === 'boolean') {
    req.stream = body.stream;
  }

  return req;
}

function translateChatResponseToOpenAi(response: ChatResponse): Record<string, unknown> {
  const hasToolCalls =
    Array.isArray(response.message.toolCalls) && response.message.toolCalls.length > 0;

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: hasToolCalls && response.message.content === '' ? null : response.message.content,
  };

  if (hasToolCalls && response.message.toolCalls) {
    message.tool_calls = response.message.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: {
        name: tc.name,
        arguments: tc.arguments,
      },
    }));
  }

  return {
    id: response.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: response.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: response.finishReason,
      },
    ],
    usage: openAiUsage(response.usage),
  };
}

function extractRequestMeta(
  input: RequestInfo | URL,
  init?: RequestInit,
): { url: string; method: string; signal?: AbortSignal } {
  let url: string;
  let defaultMethod = 'GET';
  let defaultSignal: AbortSignal | undefined;

  if (typeof input === 'string') {
    url = input;
  } else if (input instanceof URL) {
    url = input.toString();
  } else {
    url = input.url;
    defaultMethod = input.method;
    defaultSignal = input.signal;
  }

  const method = (init?.method ?? defaultMethod).toUpperCase();
  const signal = init?.signal ?? defaultSignal;

  return { url, method, signal: signal ?? undefined };
}

async function readBodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      return init.body;
    }
    if (init.body instanceof Uint8Array) {
      return new TextDecoder().decode(init.body);
    }
    if (init.body instanceof ArrayBuffer) {
      return new TextDecoder().decode(new Uint8Array(init.body));
    }
    return await new Response(init.body).text();
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    return await input.clone().text();
  }

  return '';
}

function isChatCompletionsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return normalizedPath.endsWith('/chat/completions');
  } catch {
    return false;
  }
}

interface StreamRunState {
  id: string;
  model: string;
  created: number;
  sentRole: boolean;
}

function formatSseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function openAiErrorBody(error: { code: MinnowErrorCode; message: string }) {
  return { error: { message: error.message, type: error.code, code: error.code } };
}

function openAiUsage(usage: { inputTokens: number; outputTokens: number }) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

function translateStreamChunkToSse(chunk: ChatStreamChunk, state: StreamRunState): string | null {
  const event = (delta: Record<string, unknown>, finishReason: string | null = null, extra = {}) =>
    formatSseLine({
      id: state.id,
      object: 'chat.completion.chunk',
      created: state.created,
      model: state.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    });
  // The first delta of a stream carries the assistant role.
  const withRole = (delta: Record<string, unknown>) => {
    if (state.sentRole) return delta;
    state.sentRole = true;
    return { role: 'assistant', ...delta };
  };

  switch (chunk.type) {
    case 'start':
      state.id = chunk.id;
      state.model = chunk.model;
      return state.sentRole ? null : event(withRole({ content: '' }));
    case 'text_delta':
      return event(withRole({ content: chunk.text }));
    case 'reasoning_delta':
      return event(withRole({ reasoning_content: chunk.text }));
    case 'tool_call_delta':
      return event(
        withRole({
          tool_calls: [
            {
              index: chunk.index,
              ...(chunk.id ? { id: chunk.id, type: 'function' } : {}),
              function: { ...(chunk.name ? { name: chunk.name } : {}), arguments: chunk.argumentsDelta },
            },
          ],
        }),
      );
    case 'finish':
      return event({}, chunk.finishReason, { usage: openAiUsage(chunk.usage) });
    case 'error':
      return formatSseLine(openAiErrorBody(chunk));
  }
}

async function openStreamWithFirstChunk(
  client: MinnowClient,
  chatRequest: ChatRequest,
  signal?: AbortSignal,
): Promise<{
  firstResult: IteratorResult<ChatStreamChunk>;
  iterator: AsyncIterator<ChatStreamChunk>;
}> {
  const iterable = client.stream(chatRequest, signal ? { signal } : undefined);
  const iterator = iterable[Symbol.asyncIterator]();
  const firstResult = await iterator.next();
  if (!firstResult.done && firstResult.value.type === 'error') {
    throw new MinnowError(
      firstResult.value.code,
      firstResult.value.message,
      firstResult.value.details,
    );
  }
  return { firstResult, iterator };
}

/**
 * Creates a `fetch`-compatible function that intercepts OpenAI `/chat/completions`
 * POST requests and routes them through a `MinnowClient`.
 */
export function createMinnowFetch(options?: MinnowFetchOptions): typeof fetch {
  return async function minnowFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const { url, method, signal } = extractRequestMeta(input, init);

    if (method !== 'POST' || !isChatCompletionsUrl(url)) {
      return globalThis.fetch(input, init);
    }

    let parsedBody: unknown;
    try {
      const rawText = await readBodyText(input, init);
      parsedBody = JSON.parse(rawText);
    } catch {
      return createOpenAiErrorResponse(
        new MinnowError('INVALID_REQUEST', 'Request body must be valid JSON.'),
      );
    }

    if (!isRecord(parsedBody)) {
      return createOpenAiErrorResponse(
        new MinnowError('INVALID_REQUEST', 'Request body must be a JSON object.'),
      );
    }

    let chatRequest: ChatRequest;
    try {
      chatRequest = translateOpenAiRequest(parsedBody);
    } catch (err) {
      return createOpenAiErrorResponse(normalizeMinnowError(err));
    }

    const client = options?.client ?? (await detectMinnow());
    if (!client) {
      return createOpenAiErrorResponse(
        new MinnowError(
          'WALLET_NOT_INSTALLED',
          'Minnow wallet extension is not installed or unavailable.',
        ),
      );
    }

    const runWithAutoConnect = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (err) {
        const minnowErr = normalizeMinnowError(err);
        if (minnowErr.code === 'NOT_CONNECTED' && options?.autoConnect) {
          await client.connect(options.autoConnect);
          return await operation();
        }
        throw minnowErr;
      }
    };

    if (chatRequest.stream) {
      let opened: {
        firstResult: IteratorResult<ChatStreamChunk>;
        iterator: AsyncIterator<ChatStreamChunk>;
      };

      try {
        opened = await runWithAutoConnect(() =>
          openStreamWithFirstChunk(client, chatRequest, signal),
        );
      } catch (err) {
        return createOpenAiErrorResponse(normalizeMinnowError(err));
      }

      const encoder = new TextEncoder();
      const state: StreamRunState = {
        id: 'chatcmpl-minnow',
        model: chatRequest.model ?? 'minnow',
        created: Math.floor(Date.now() / 1000),
        sentRole: false,
      };

      const { firstResult, iterator } = opened;
      let cancelled = false;
      const readableStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            let current = firstResult;
            while (!current.done) {
              if (cancelled) return;
              const sseLine = translateStreamChunkToSse(current.value, state);
              if (sseLine !== null) {
                controller.enqueue(encoder.encode(sseLine));
              }
              if (current.value.type === 'error') break;
              current = await iterator.next();
            }

            if (!cancelled) {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            }
          } catch (err) {
            if (cancelled) return;
            controller.enqueue(encoder.encode(formatSseLine(openAiErrorBody(normalizeMinnowError(err)))));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          }
        },
        async cancel() {
          cancelled = true;
          if (typeof iterator.return === 'function') {
            try {
              await iterator.return();
            } catch {
              // Ignore iterator cancellation errors.
            }
          }
        },
      });

      return new Response(readableStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      });
    }

    try {
      const response = await runWithAutoConnect(() =>
        client.chat(chatRequest, signal ? { signal } : undefined),
      );
      return new Response(JSON.stringify(translateChatResponseToOpenAi(response)), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      });
    } catch (err) {
      return createOpenAiErrorResponse(normalizeMinnowError(err));
    }
  };
}
