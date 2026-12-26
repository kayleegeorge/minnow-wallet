export type ProviderId = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'ollama';


export type Capability = 'chat' | 'chat.stream' | 'tools' | 'embeddings';

export type MinnowBadgeColor = 'teal' | 'coral' | 'gold' | 'indigo' | 'emerald';

export const MINNOW_ERROR_CODES = [
  'WALLET_NOT_INSTALLED',
  'WALLET_LOCKED',
  'USER_REJECTED',
  'NOT_CONNECTED',
  'BUDGET_EXCEEDED',
  'TOKEN_LIMIT_EXCEEDED',
  'RATE_LIMITED',
  'LOOP_DETECTED',
  'BACKGROUND_TAB_BLOCKED',
  'IFRAME_BLOCKED',
  'MODEL_NOT_ALLOWED',
  'CAPABILITY_NOT_ALLOWED',
  'NO_PROVIDER_CONFIGURED',
  'INVALID_REQUEST',
  'PROVIDER_ERROR',
  /** The page lost its link to the extension (it was reloaded, updated, or stopped). */
  'WALLET_DISCONNECTED',
  'ABORTED',
] as const;

export type MinnowErrorCode = (typeof MINNOW_ERROR_CODES)[number];

export class MinnowError extends Error {
  readonly code: MinnowErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MinnowErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MinnowError';
    this.code = code;
    this.details = details;
  }

  toJSON(): { code: MinnowErrorCode; message: string; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; imageUrl: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export type ResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; name?: string; schema: Record<string, unknown> };

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  responseFormat?: ResponseFormat;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  stream?: boolean;
  /**
   * Output modalities. Include 'image' to ask an image-capable model (e.g. Gemini image models)
   * to return images. Only supported on non-streaming `chat`; providers that cannot return
   * images reject the request with INVALID_REQUEST instead of silently returning text.
   */
  responseModalities?: Array<'text' | 'image'>;
  /** Sampling seed, forwarded to providers that support one (Gemini). Ignored elsewhere. */
  seed?: number;
  /** Requested aspect ratio for generated images, e.g. "1:1", "4:3", "3:4". */
  imageAspectRatio?: ImageAspectRatio;
}

export type ImageAspectRatio = '1:1' | '2:3' | '3:2' | '3:4' | '4:3' | '4:5' | '5:4' | '9:16' | '16:9' | '21:9';

export const IMAGE_ASPECT_RATIOS: readonly ImageAspectRatio[] = [
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
];

/** A generated image returned by the provider (base64, no data: prefix). */
export interface GeneratedImage {
  mimeType: string;
  data: string;
}

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  estimatedCostUsd: number;
  costSource: 'provider_reported' | 'estimated' | 'local_free';
}

export interface ChatResponse {
  id: string;
  provider: ProviderId;
  model: string;
  message: {
    role: 'assistant';
    content: string;
    toolCalls?: ToolCall[];
    /** Present when the request asked for `responseModalities: ['image']` and the model returned images. */
    images?: GeneratedImage[];
  };
  finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';
  usage: UsageInfo;
}

export type ChatStreamChunk =
  | { type: 'start'; id: string; provider: ProviderId; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id?: string;
      name?: string;
      argumentsDelta: string;
    }
  | { type: 'finish'; finishReason: ChatResponse['finishReason']; usage: UsageInfo }
  | { type: 'error'; code: MinnowErrorCode; message: string; details?: Record<string, unknown> };

export interface BudgetLimits {
  maxUsdPerSession: number;
  maxUsdPerDay: number;
  maxUsdTotal: number | null;
  maxTotalInputTokens: number;
  maxTotalOutputTokens: number;
  maxInputTokensPerRequest: number;
  maxOutputTokensPerRequest: number;
  maxImagesPerRequest: number;
  maxRequestsPerMinute: number;
  maxConcurrentRequests: number;
}

export interface BudgetUsage {
  dayKey: string;
  spentUsdSession: number;
  spentUsdToday: number;
  spentUsdTotal: number;
  reservedUsdInFlight: number;
  usedInputTokens: number;
  usedOutputTokens: number;
  requestCountTotal: number;
}

export interface SiteAllowance {
  id: string;
  origin: string;
  appName?: string;
  appIcon?: string;
  createdAt: number;
  expiresAt: number | null;
  status: 'active' | 'paused' | 'revoked';
  approvalMode: 'auto_within_budget' | 'per_request';
  capabilities: Capability[];
  selectedKeyId: string;
  selectedProvider: ProviderId;
  selectedModel: string;
  modelPolicy: {
    allowedModels: string[];
  };
  budget: BudgetLimits;
  usage: BudgetUsage;
  requireActiveTab: true;
  allowIframes: boolean;
}

/** Safe public view returned to the calling web origin (never exposes vault secrets or other sites). */
export interface AllowanceSummary {
  connected: boolean;
  status: 'active' | 'paused' | 'revoked';
  origin: string;
  provider: ProviderId;
  model: string;
  capabilities: Capability[];
  budget: {
    maxUsdPerSession: number;
    maxUsdPerDay: number;
    spentUsdSession: number;
    spentUsdToday: number;
    remainingUsdSession: number;
    maxTotalInputTokens: number;
    maxTotalOutputTokens: number;
    usedInputTokens: number;
    usedOutputTokens: number;
  };
  expiresAt: number | null;
}

export interface ConnectOptions {
  appName?: string;
  appIcon?: string;
  capabilities?: Capability[];
  recommendedProvider?: ProviderId;
  recommendedModel?: string;
  suggestedBudget?: {
    maxUsdPerSession?: number;
    maxUsdPerDay?: number;
  };
}

export interface AllowanceUpdateOptions {
  suggestedBudget?: {
    maxUsdPerSession?: number;
    maxUsdPerDay?: number;
  };
  recommendedProvider?: ProviderId;
  recommendedModel?: string;
}

export interface ProviderKeyMetadata {
  id: string;
  provider: ProviderId;
  label: string;
  maskedKey: string;
  baseUrl?: string;
  defaultModel: string;
  createdAt: number;
  lastTestedAt?: number;
}

export interface ActivityEntry {
  id: string;
  timestamp: number;
  origin: string;
  appName?: string;
  provider: ProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  costSource: UsageInfo['costSource'];
  latencyMs: number;
  status: 'ok' | 'aborted' | 'error';
  errorCode?: MinnowErrorCode;
  /** Why it failed, in plain words, with keys scrubbed. Shown only inside the wallet, never to sites. */
  errorMessage?: string;
}

export interface MinnowProviderInfo {
  rdns: string;
  name: string;
  version: string;
  icon: string;
}

export interface MinnowWindowProvider {
  readonly isMinnow: true;
  readonly version: string;
  connect(options?: ConnectOptions): Promise<AllowanceSummary>;
  disconnect(): Promise<void>;
  getAllowance(): Promise<AllowanceSummary | null>;
  requestAllowanceUpdate(options?: AllowanceUpdateOptions): Promise<AllowanceSummary>;
  chat(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatResponse>;
  stream(request: ChatRequest, options?: { signal?: AbortSignal }): AsyncIterable<ChatStreamChunk>;
  on(
    event: 'allowanceChanged' | 'disconnected' | 'locked',
    listener: (payload: unknown) => void,
  ): () => void;
}

// --- Cross-context message envelopes (Page <-> Content <-> Background) ---

export const MINNOW_WINDOW_CHANNEL = 'minnow:v1';
export const MINNOW_PORT_NAME = 'minnow-page-bridge';
export const MINNOW_ANNOUNCE_EVENT = 'minnow:announceProvider';
export const MINNOW_REQUEST_EVENT = 'minnow:requestProvider';

export type PageToBgMessage =
  | { type: 'CONNECT'; requestId: string; options?: ConnectOptions }
  | { type: 'DISCONNECT'; requestId: string }
  | { type: 'GET_ALLOWANCE'; requestId: string }
  | { type: 'REQUEST_ALLOWANCE_UPDATE'; requestId: string; options?: AllowanceUpdateOptions }
  | { type: 'CHAT'; requestId: string; request: ChatRequest }
  | { type: 'CHAT_STREAM'; requestId: string; request: ChatRequest }
  | { type: 'ABORT'; requestId: string }
  | { type: 'PING'; requestId: string };

export type BgToPageMessage =
  | { type: 'RESPONSE'; requestId: string; ok: true; data: unknown }
  | {
      type: 'RESPONSE';
      requestId: string;
      ok: false;
      error: { code: MinnowErrorCode; message: string; details?: Record<string, unknown> };
    }
  | { type: 'STREAM_CHUNK'; requestId: string; chunk: ChatStreamChunk }
  | { type: 'EVENT'; event: 'allowanceChanged' | 'disconnected' | 'locked'; payload: unknown }
  | { type: 'PONG'; requestId: string };

export interface WindowEnvelope {
  channel: typeof MINNOW_WINDOW_CHANNEL;
  direction: 'page-to-ext' | 'ext-to-page';
  payload: PageToBgMessage | BgToPageMessage;
}

// --- Extension UI <-> Background RPC ---

export interface PendingApprovalRequest {
  approvalId: string;
  kind: 'connect' | 'update_budget' | 'per_request';
  origin: string;
  appName?: string;
  appIcon?: string;
  isLocalhost: boolean;
  recommendedProvider?: ProviderId;
  recommendedModel?: string;
  capabilities: Capability[];
  suggestedBudget: {
    maxUsdPerSession: number;
    maxUsdPerDay: number;
  };
  promptPreview?: {
    model: string;
    messageCount: number;
    lastUserMessage: string;
    estimatedMaxCostUsd: number;
  };
  createdAt: number;
}

export interface ApprovalDecision {
  approved: boolean;
  selectedKeyId?: string;
  selectedModel?: string;
  maxUsdPerSession?: number;
  maxUsdPerDay?: number;
  maxTotalInputTokens?: number;
  maxTotalOutputTokens?: number;
  duration?: 'session' | '24h' | '7d' | 'forever';
  approvalMode?: 'auto_within_budget' | 'per_request';
  blockSite?: boolean;
}

export interface WalletStatus {
  initialized: boolean;
  unlocked: boolean;
  badgeColor: MinnowBadgeColor;
  autoLockMinutes: number;
  stayUnlocked: boolean;
  activeRequestCount: number;
  keys: ProviderKeyMetadata[];
  allowances: SiteAllowance[];
  recentActivity: ActivityEntry[];
}
