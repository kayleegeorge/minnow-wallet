import {
  MINNOW_PORT_NAME,
  MinnowError,
  PROVIDERS,
  estimateInputTokens,
  estimateMaxCostUsd,
  validateCallerOrigin,
  validateChatRequest,
  validateConnectOptions,
  type AllowanceSummary,
  type ApprovalDecision,
  type BgToPageMessage,
  type Capability,
  type ChatRequest,
  type PageToBgMessage,
  type PendingApprovalRequest,
  type ProviderId,
  type ProviderKeyMetadata,
  type SiteAllowance,
  type UsageInfo,
  type WalletStatus,
} from '@minnow/protocol';
import { ChromeStorageBackend } from '../core/storage.js';
import { KeyVault } from '../core/vault.js';
import { BudgetEngine, createDefaultBudget, getUtcDayKey } from '../core/budget.js';
import { ActivityLog } from '../core/activity.js';
import { describeProviderError } from '../core/providerErrors.js';
import { executeChat, executeChatStream, listProviderModels, testProviderKey } from '../core/providers/router.js';
import { STREAM_CUT_OFF } from '../core/providers/transport.js';
import { validUsd } from '../shared/limits.js';
import type { UiBudgetPatch, UiRpcRequest, UiRpcResponse } from '../shared/rpc.js';
import { randomId } from '../shared/ids.js';

const AUTOLOCK_ALARM_NAME = 'minnow-autolock-check';
/** After each declined approval a site waits twice as long to ask again, up to 10 minutes. */
const REJECTION_COOLDOWN_MS = { first: 3_000, max: 10 * 60_000 };

const storage = new ChromeStorageBackend();
const vault = new KeyVault(storage, { onLock: handleLock });
const budget = new BudgetEngine(storage);
const activityLog = new ActivityLog(storage);

interface ConnectedPortInfo {
  port: chrome.runtime.Port;
  origin: string;
  isLocalhost: boolean;
  requests: Map<string, AbortController>;
}

interface PendingApprovalEntry {
  port: chrome.runtime.Port;
  request: PendingApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  windowId?: number;
}

const connectedPorts = new Map<chrome.runtime.Port, ConnectedPortInfo>();
const pendingApprovals = new Map<string, PendingApprovalEntry>();
/**
 * Declines per site, kept in session storage so a worker restart doesn't reset the backoff.
 * One key per origin, so two sites' declines never overwrite each other.
 */
const REJECTION_COOLDOWN_KEY_PREFIX = 'minnow_rejection_cooldown:';
type RejectionCooldown = { at: number; count: number };

async function getRejectionCooldown(origin: string): Promise<RejectionCooldown | undefined> {
  const key = REJECTION_COOLDOWN_KEY_PREFIX + origin;
  return (await storage.getSession<Record<string, RejectionCooldown | undefined>>([key]))[key];
}

async function recordApprovalDecision(origin: string, approved: boolean): Promise<void> {
  const key = REJECTION_COOLDOWN_KEY_PREFIX + origin;
  if (approved) {
    await storage.removeSession([key]);
    return;
  }
  const count = ((await getRejectionCooldown(origin))?.count ?? 0) + 1;
  await storage.setSession({ [key]: { at: Date.now(), count } });
}

function approvedLimits({ maxUsdPerSession, maxUsdPerDay }: ApprovalDecision) {
  if (!validUsd(maxUsdPerSession, 50) || !validUsd(maxUsdPerDay, 100) || maxUsdPerDay < maxUsdPerSession) {
    throw new MinnowError('INVALID_REQUEST', 'Choose valid session and daily limits.');
  }
  return { maxUsdPerSession, maxUsdPerDay };
}

const USD_LIMITS = { maxUsdPerSession: 50, maxUsdPerDay: 100 } as const;
const TOKEN_LIMITS = ['maxTotalInputTokens', 'maxTotalOutputTokens'] as const;

/** Limits edited in the wallet UI. A $0 limit is allowed; it stops spending without pausing the site. */
function validBudgetPatch(patch: UiBudgetPatch): UiBudgetPatch {
  for (const [field, max] of Object.entries(USD_LIMITS) as [keyof typeof USD_LIMITS, number][]) {
    const value = patch[field];
    if (value !== undefined && !(Number.isFinite(value) && value >= 0 && value <= max)) {
      throw new MinnowError('INVALID_REQUEST', `Choose a limit from $0 to $${max}.`);
    }
  }
  for (const field of TOKEN_LIMITS) {
    const value = patch[field];
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
      throw new MinnowError('INVALID_REQUEST', 'Token limits must be whole numbers above zero.');
    }
  }
  return patch;
}

function activeRequestCount(): number {
  let count = 0;
  for (const info of connectedPorts.values()) count += info.requests.size;
  return count;
}

function updateActionBadge(): void {
  const count = activeRequestCount();
  void chrome.action.setBadgeBackgroundColor({ color: '#0D9488' });
  void chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
}

function safePost(port: chrome.runtime.Port, msg: BgToPageMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    // Port already disconnected
  }
}

type WalletEvent = 'allowanceChanged' | 'disconnected' | 'locked';

/** Sends an event to every connected page, or only to pages from `origin`. */
function broadcastEvent(event: WalletEvent, payload: unknown, origin?: string): void {
  for (const info of connectedPorts.values()) {
    if (origin === undefined || info.origin === origin) {
      safePost(info.port, { type: 'EVENT', event, payload });
    }
  }
}

function costSourceFor(provider: ProviderId): UsageInfo['costSource'] {
  return provider === 'ollama' ? 'local_free' : 'estimated';
}

function abortPortRequests(info: ConnectedPortInfo): void {
  for (const controller of info.requests.values()) controller.abort();
  for (const [id, entry] of pendingApprovals) {
    if (entry.port === info.port) resolvePendingApproval(id, { approved: false });
  }
}

function abortRequests(origin?: string): number {
  let count = 0;
  for (const info of connectedPorts.values()) {
    if (origin !== undefined && info.origin !== origin) continue;
    count += info.requests.size;
    abortPortRequests(info);
  }
  return count;
}

async function handleLock(): Promise<void> {
  abortRequests();
  broadcastEvent('locked', {});
  await activityLog.clearReasons();
}

function serializeError(err: unknown): {
  code: MinnowError['code'];
  message: string;
  details?: Record<string, unknown>;
} {
  if (err instanceof MinnowError) {
    return err.toJSON();
  }
  return {
    code: 'PROVIDER_ERROR',
    message: 'Unexpected wallet error.',
  };
}

function pageError(err: unknown) {
  const error = serializeError(err);
  // Provider diagnostics belong in the wallet UI only.
  return error.code === 'PROVIDER_ERROR'
    ? { code: error.code, message: 'Provider request failed.' }
    : error;
}

async function openApprovalWindow(
  port: chrome.runtime.Port,
  request: Omit<PendingApprovalRequest, 'approvalId' | 'createdAt'>,
): Promise<ApprovalDecision> {
  await verifyActiveTab(port);
  if (!connectedPorts.has(port)) throw new MinnowError('ABORTED', 'Tab disconnected.');
  const cooldown = await getRejectionCooldown(request.origin);
  const waitMs = cooldown
    ? Math.min(REJECTION_COOLDOWN_MS.first * 2 ** (cooldown.count - 1), REJECTION_COOLDOWN_MS.max)
    : 0;
  if (cooldown && Date.now() - cooldown.at < waitMs) {
    throw new MinnowError('USER_REJECTED', 'Please wait a moment before requesting access again.');
  }
  if (Array.from(pendingApprovals.values()).some((entry) => entry.request.origin === request.origin)) {
    throw new MinnowError(
      'RATE_LIMITED',
      'An approval popup is already open for this site. Please respond to it first.',
    );
  }

  const approvalId = randomId('apr');
  const fullReq: PendingApprovalRequest = {
    ...request,
    approvalId,
    createdAt: Date.now(),
  };

  return new Promise<ApprovalDecision>((resolve) => {
    const entry: PendingApprovalEntry = {
      port,
      request: fullReq,
      resolve,
    };
    pendingApprovals.set(approvalId, entry);

    const url = chrome.runtime.getURL(`approval.html?approvalId=${encodeURIComponent(approvalId)}`);
    chrome.windows
      .create({
        type: 'popup',
        url,
        width: 396,
        height: 630,
        focused: true,
      })
      .then((win) => {
        if (win?.id === undefined) resolvePendingApproval(approvalId, { approved: false });
        else if (pendingApprovals.has(approvalId)) entry.windowId = win.id;
        else void chrome.windows.remove(win.id).catch(() => {});
      })
      .catch(() => resolvePendingApproval(approvalId, { approved: false }));
  });
}

function resolvePendingApproval(approvalId: string, decision: ApprovalDecision): boolean {
  const entry = pendingApprovals.get(approvalId);
  if (!entry) return false;
  pendingApprovals.delete(approvalId);
  const { origin } = entry.request;
  void recordApprovalDecision(origin, decision.approved).catch(() => {});

  if (entry.windowId !== undefined) {
    chrome.windows.remove(entry.windowId).catch(() => {});
  }
  entry.resolve(decision);
  return true;
}

chrome.windows.onRemoved.addListener((closedWindowId) => {
  for (const [approvalId, entry] of pendingApprovals.entries()) {
    if (entry.windowId === closedWindowId) {
      delete entry.windowId;
      resolvePendingApproval(approvalId, { approved: false });
    }
  }
});

async function verifyActiveTab(port: chrome.runtime.Port): Promise<void> {
  const tabId = port.sender?.tab?.id;
  if (tabId === undefined) {
    throw new MinnowError('BACKGROUND_TAB_BLOCKED', 'Inference requires an active browser tab.');
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || !(await chrome.windows.get(tab.windowId)).focused) {
      throw new MinnowError(
        'BACKGROUND_TAB_BLOCKED',
        'Minnow blocks AI requests from background tabs.',
      );
    }
  } catch (err) {
    if (err instanceof MinnowError) throw err;
    throw new MinnowError('BACKGROUND_TAB_BLOCKED', 'Unable to verify active foreground tab.');
  }
}

function computeExpiresAt(duration: ApprovalDecision['duration'], now = Date.now()): number | null {
  switch (duration) {
    case '24h':
      return now + 24 * 60 * 60_000;
    case '7d':
      return now + 7 * 24 * 60 * 60_000;
    case 'forever':
      return null;
    case 'session':
    default:
      return now + 4 * 60 * 60_000;
  }
}

function resolveModelForRequest(
  allowance: SiteAllowance,
  keyMeta: ProviderKeyMetadata,
  request: ChatRequest,
): { provider: ProviderId; model: string } {
  const provider = keyMeta.provider;

  if (request.model) {
    const rawModel = request.model.trim();
    // Accept canonical "provider/model" or bare model ID matching user's chosen provider/model
    let candidateModel = rawModel;
    if (rawModel.includes('/') && provider !== 'openrouter') {
      const [prefix, ...rest] = rawModel.split('/');
      if (prefix && prefix !== provider) {
        // App asked for a specific other provider's model; allow only if explicitly allowlisted
        const isAllowed =
          allowance.modelPolicy.allowedModels.includes(rawModel) ||
          allowance.modelPolicy.allowedModels.includes('*');
        if (!isAllowed) {
          throw new MinnowError(
            'MODEL_NOT_ALLOWED',
            `That model is not allowed for this site's ${PROVIDERS[provider].shortName} allowance.`,
          );
        }
      } else {
        candidateModel = rest.join('/');
      }
    }

    const allowed =
      candidateModel === allowance.selectedModel ||
      rawModel === allowance.selectedModel ||
      allowance.modelPolicy.allowedModels.includes(candidateModel) ||
      allowance.modelPolicy.allowedModels.includes(rawModel) ||
      allowance.modelPolicy.allowedModels.includes(`${provider}/*`) ||
      allowance.modelPolicy.allowedModels.includes('*');

    if (!allowed) {
      throw new MinnowError(
        'MODEL_NOT_ALLOWED',
        'That model is not approved in this site\'s allowance.',
      );
    }

    return { provider, model: candidateModel };
  }

  return { provider, model: allowance.selectedModel };
}

function extractLastUserPreview(request: ChatRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const msg = request.messages[i]!;
    if (msg.role === 'user') {
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join(' ');
      return text.slice(0, 280);
    }
  }
  return '(no user text message)';
}

async function handleConnect(
  info: ConnectedPortInfo,
  rawOptions: unknown,
): Promise<AllowanceSummary> {
  const options = validateConnectOptions(rawOptions);

  if (await budget.isSiteBlocked(info.origin)) {
    throw new MinnowError('USER_REJECTED', 'This site is blocked in Minnow.');
  }

  const requestedCaps: Capability[] =
    options.capabilities && options.capabilities.length > 0
      ? options.capabilities
      : ['chat', 'chat.stream', 'tools'];

  const existing = await budget.getAllowance(info.origin);
  if (
    existing &&
    existing.status === 'active' &&
    (existing.expiresAt === null || existing.expiresAt > Date.now()) &&
    requestedCaps.every((c) => existing.capabilities.includes(c))
  ) {
    const keyMeta = await vault.getKeyMetadata(existing.selectedKeyId);
    if (keyMeta) {
      return budget.toSummary(existing);
    }
  }

  const suggestedSession = options.suggestedBudget?.maxUsdPerSession ?? 0.25;
  const suggestedDay = Math.max(options.suggestedBudget?.maxUsdPerDay ?? 0.5, suggestedSession);

  const decision = await openApprovalWindow(info.port, {
    kind: 'connect',
    origin: info.origin,
    ...(options.appName ? { appName: options.appName } : {}),
    isLocalhost: info.isLocalhost,
    ...(options.recommendedProvider ? { recommendedProvider: options.recommendedProvider } : {}),
    ...(options.recommendedModel ? { recommendedModel: options.recommendedModel } : {}),
    capabilities: requestedCaps,
    suggestedBudget: {
      maxUsdPerSession: suggestedSession,
      maxUsdPerDay: suggestedDay,
    },
  });

  if (!decision.approved) {
    if (decision.blockSite) {
      await budget.blockSite(info.origin);
    }
    throw new MinnowError('USER_REJECTED', 'Connection request was declined by user.');
  }

  if (!decision.selectedKeyId) {
    throw new MinnowError('NO_PROVIDER_CONFIGURED', 'No provider key was selected.');
  }
  const keyMeta = await vault.getKeyMetadata(decision.selectedKeyId);
  if (!keyMeta) {
    throw new MinnowError('NO_PROVIDER_CONFIGURED', 'Selected API key was not found.');
  }

  const now = Date.now();
  const selectedModel = decision.selectedModel?.trim() || keyMeta.defaultModel;
  const { maxUsdPerSession, maxUsdPerDay } = approvedLimits(decision);

  const allowance: SiteAllowance = {
    id: randomId('alw'),
    origin: info.origin,
    ...(options.appName ? { appName: options.appName } : {}),
    createdAt: now,
    expiresAt: computeExpiresAt(decision.duration, now),
    status: 'active',
    approvalMode: decision.approvalMode ?? 'auto_within_budget',
    capabilities: requestedCaps,
    selectedKeyId: keyMeta.id,
    selectedProvider: keyMeta.provider,
    selectedModel,
    modelPolicy: {
      allowedModels: [selectedModel],
    },
    budget: createDefaultBudget({
      maxUsdPerSession,
      maxUsdPerDay,
      ...(decision.maxTotalInputTokens ? { maxTotalInputTokens: decision.maxTotalInputTokens } : {}),
      ...(decision.maxTotalOutputTokens ? { maxTotalOutputTokens: decision.maxTotalOutputTokens } : {}),
    }),
    usage: {
      dayKey: getUtcDayKey(now),
      spentUsdSession: 0,
      spentUsdToday: 0,
      spentUsdTotal: 0,
      reservedUsdInFlight: 0,
      usedInputTokens: 0,
      usedOutputTokens: 0,
      requestCountTotal: 0,
    },
    requireActiveTab: true,
    allowIframes: false,
  };

  await budget.grantAllowance(allowance, now);
  const summary = budget.toSummary(allowance);
  broadcastEvent('allowanceChanged', summary, info.origin);
  return summary;
}

async function handleAllowanceUpdate(
  info: ConnectedPortInfo,
  rawOptions: unknown,
): Promise<AllowanceSummary> {
  const existing = await budget.getAllowance(info.origin);
  if (!existing || existing.status === 'revoked') {
    return handleConnect(info, rawOptions);
  }

  if (existing.status !== 'active' || (existing.expiresAt !== null && existing.expiresAt <= Date.now())) {
    throw new MinnowError('NOT_CONNECTED', 'A spending limit change requires an active connection.');
  }

  const options = validateConnectOptions(rawOptions);
  // Clamp to the caps the approval window accepts, so it never opens already showing an error.
  const suggestedSession = Math.min(
    options.suggestedBudget?.maxUsdPerSession ?? Math.max(existing.budget.maxUsdPerSession * 2, 0.5),
    USD_LIMITS.maxUsdPerSession,
  );
  const suggestedDay = Math.min(
    Math.max(
      options.suggestedBudget?.maxUsdPerDay ?? Math.max(existing.budget.maxUsdPerDay, suggestedSession * 2),
      suggestedSession,
    ),
    USD_LIMITS.maxUsdPerDay,
  );

  const decision = await openApprovalWindow(info.port, {
    kind: 'update_budget',
    origin: info.origin,
    ...(existing.appName ? { appName: existing.appName } : {}),
    isLocalhost: info.isLocalhost,
    capabilities: existing.capabilities,
    suggestedBudget: {
      maxUsdPerSession: suggestedSession,
      maxUsdPerDay: suggestedDay,
    },
  });

  if (!decision.approved) {
    throw new MinnowError('USER_REJECTED', 'Budget update was declined.');
  }

  const { maxUsdPerSession, maxUsdPerDay } = approvedLimits(decision);
  // A top-up changes only the two displayed USD limits on the original grant.
  const updated = await budget.updateAllowance(info.origin, {
    expectedGrantId: existing.id,
    budget: { maxUsdPerSession, maxUsdPerDay },
  });

  if (!updated) {
    throw new MinnowError('NOT_CONNECTED', 'Site allowance no longer exists.');
  }

  const summary = budget.toSummary(updated);
  broadcastEvent('allowanceChanged', summary, info.origin);
  return summary;
}

async function prepareInference(
  info: ConnectedPortInfo,
  rawRequest: unknown,
  capability: 'chat' | 'chat.stream',
): Promise<{
  allowance: SiteAllowance;
  request: ChatRequest;
  keyMeta: ProviderKeyMetadata;
  apiKey: string;
  resolvedProvider: ProviderId;
  resolvedModel: string;
  leaseId: string;
  estimatedInputTokens: number;
  clampedMaxOutputTokens: number;
}> {
  await verifyActiveTab(info.port);

  if (!(await vault.isUnlocked())) {
    throw new MinnowError('WALLET_LOCKED', 'Unlock Minnow to continue.');
  }

  const request = validateChatRequest(rawRequest);
  const allowance = await budget.getAllowance(info.origin);
  if (!allowance || allowance.status === 'revoked') {
    throw new MinnowError('NOT_CONNECTED', 'Site is not connected to Minnow.');
  }
  if (allowance.status === 'paused') {
    throw new MinnowError('NOT_CONNECTED', 'Site access is paused in Minnow.');
  }

  const keyMeta = await vault.getKeyMetadata(allowance.selectedKeyId);
  if (!keyMeta) throw new MinnowError('NO_PROVIDER_CONFIGURED', 'Selected key is unavailable.');
  const { provider: resolvedProvider, model: resolvedModel } = resolveModelForRequest(
    allowance,
    keyMeta,
    request,
  );

  if (request.tools && request.tools.length > 0 && !allowance.capabilities.includes('tools')) {
    throw new MinnowError('CAPABILITY_NOT_ALLOWED', 'Tool calling is not enabled for this site.');
  }

  if (allowance.approvalMode === 'per_request') {
    const { maxTokens: estIn } = estimateInputTokens(request);
    const estOut = Math.min(
      request.maxTokens ?? allowance.budget.maxOutputTokensPerRequest,
      allowance.budget.maxOutputTokensPerRequest,
    );
    const decision = await openApprovalWindow(info.port, {
      kind: 'per_request',
      origin: info.origin,
      ...(allowance.appName ? { appName: allowance.appName } : {}),
      isLocalhost: info.isLocalhost,
      capabilities: [capability],
      suggestedBudget: {
        maxUsdPerSession: allowance.budget.maxUsdPerSession,
        maxUsdPerDay: allowance.budget.maxUsdPerDay,
      },
      promptPreview: {
        model: `${resolvedProvider}/${resolvedModel}`,
        messageCount: request.messages.length,
        lastUserMessage: extractLastUserPreview(request),
        estimatedMaxCostUsd: estimateMaxCostUsd(resolvedProvider, resolvedModel, estIn, estOut),
      },
    });
    if (!decision.approved) {
      throw new MinnowError('USER_REJECTED', 'Prompt request was declined by user.');
    }
  }

  const reservation = await budget.reserve({
    expectedGrant: allowance,
    origin: info.origin,
    request,
    capability,
    resolvedProvider,
    resolvedModel,
  });
  // Decrypt only once the budget allows the call: decrypting counts as wallet activity, and a
  // site whose requests are all refused must not be able to hold off the auto-lock.
  let apiKey: string;
  try {
    ({ apiKey } = await vault.getDecryptedSecret(allowance.selectedKeyId));
  } catch (err) {
    await budget.release(reservation.leaseId);
    throw err;
  }

  return {
    allowance,
    request,
    keyMeta,
    apiKey,
    resolvedProvider,
    resolvedModel,
    leaseId: reservation.leaseId,
    estimatedInputTokens: reservation.estimatedInputTokens,
    clampedMaxOutputTokens: reservation.clampedMaxOutputTokens,
  };
}

async function handleChat(
  info: ConnectedPortInfo,
  msg: Extract<PageToBgMessage, { type: 'CHAT' | 'CHAT_STREAM' }>,
): Promise<void> {
  const { requestId } = msg;
  if (info.requests.has(requestId)) return;
  const controller = new AbortController();
  info.requests.set(requestId, controller);
  updateActionBadge();

  const startedAt = Date.now();
  let prep: Awaited<ReturnType<typeof prepareInference>> | undefined;
  let usage: UsageInfo | undefined;
  let emittedChars = 0;
  let dispatched = false;
  let errorCode: MinnowError['code'] | undefined;
  let errorMessage: string | undefined;
  let model = '';

  try {
    prep = await prepareInference(info, msg.request, msg.type === 'CHAT' ? 'chat' : 'chat.stream');
    if (controller.signal.aborted) throw new MinnowError('ABORTED', 'Request was cancelled.');
    model = prep.resolvedModel;
    const params = {
      provider: prep.resolvedProvider,
      apiKey: prep.apiKey,
      baseUrl: prep.keyMeta.baseUrl,
      model,
      request: prep.request,
      clampedMaxOutputTokens: prep.clampedMaxOutputTokens,
      signal: controller.signal,
    };

    dispatched = true;
    if (msg.type === 'CHAT') {
      const response = await executeChat(params);
      model = response.model;
      usage = response.usage;
      await chargeUsage(info.origin, prep.leaseId, usage);
      safePost(info.port, { type: 'RESPONSE', requestId, ok: true, data: response });
      return;
    }

    for await (const chunk of executeChatStream(params)) {
      switch (chunk.type) {
        case 'start':
          model = chunk.model;
          break;
        case 'text_delta':
        case 'reasoning_delta':
          emittedChars += chunk.text.length;
          break;
        case 'tool_call_delta':
          emittedChars += chunk.argumentsDelta.length;
          break;
        case 'error':
          throw new MinnowError(chunk.code, chunk.message || 'Provider stream failed.');
        case 'finish':
          usage = chunk.usage;
          await chargeUsage(info.origin, prep.leaseId, usage);
          break;
      }
      safePost(info.port, { type: 'STREAM_CHUNK', requestId, chunk });
      if (chunk.type === 'finish') return;
    }
    throw new MinnowError('PROVIDER_ERROR', STREAM_CUT_OFF);
  } catch (err) {
    const error = pageError(err);
    errorCode = error.code;
    // The full reason stays in the wallet's Activity tab; the page only ever gets pageError's text.
    if (error.code !== 'ABORTED') {
      errorMessage = describeProviderError(serializeError(err).message, prep ? [prep.apiKey] : []);
    }
    safePost(info.port, { type: 'RESPONSE', requestId, ok: false, error });
    // Never refund a completed call if persisting its usage failed. Once the provider has the
    // request it bills the input even if the page cancels, so charge cancels and provider failures.
    // Refund what never went out: Minnow's own refusals, and HTTP errors with no output (unbilled).
    // A non-streamed reply keeps generating after a cancel and nothing shows how far it got, so
    // it is charged its full reservation; a stream is charged the output it delivered.
    if (prep && !usage) {
      const reachedProvider = error.code === 'ABORTED' || error.code === 'PROVIDER_ERROR';
      const refused = emittedChars === 0 && PROVIDER_HTTP_ERROR.test(serializeError(err).message);
      if (!dispatched || !reachedProvider || refused) {
        await budget.release(prep.leaseId);
      } else {
        const outputTokens = msg.type === 'CHAT' ? prep.clampedMaxOutputTokens : Math.ceil(emittedChars / 3.5);
        const { estimatedInputTokens: inputTokens, resolvedProvider: provider } = prep;
        usage = {
          inputTokens,
          outputTokens,
          estimatedCostUsd: estimateMaxCostUsd(provider, model, inputTokens, outputTokens),
          costSource: costSourceFor(provider),
        };
        await chargeUsage(info.origin, prep.leaseId, usage);
      }
    }
  } finally {
    info.requests.delete(requestId);
    updateActionBadge();
    let subject: { appName?: string; provider: ProviderId; model: string } | undefined;
    if (prep) {
      subject = { appName: prep.allowance.appName, provider: prep.resolvedProvider, model };
    } else if (errorCode && LOGGED_REFUSALS.has(errorCode) && shouldLogRefusal(info.origin, errorCode)) {
      // Minnow refused before calling the provider (limit hit, blocked model...). Log it so the
      // user can see why the app failed; these messages are Minnow's own, never provider text.
      const allowance = await budget.getAllowance(info.origin);
      if (allowance && allowance.status !== 'revoked') {
        subject = { appName: allowance.appName, provider: allowance.selectedProvider, model: allowance.selectedModel };
      }
    }
    if (subject) {
      await activityLog.record({
        timestamp: Date.now(),
        origin: info.origin,
        ...subject,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        estimatedCostUsd: usage?.estimatedCostUsd ?? 0,
        costSource: usage?.costSource ?? costSourceFor(subject.provider),
        latencyMs: Date.now() - startedAt,
        status: errorCode === 'ABORTED' ? 'aborted' : errorCode ? 'error' : 'ok',
        errorCode,
        ...(errorMessage && !controller.signal.aborted ? { errorMessage } : {}),
      });
    }
  }
}

/** A provider answered with an error status (see checkProviderResponse), so nothing was billed. */
const PROVIDER_HTTP_ERROR = /^HTTP \d{3}:/;

/** Refusals worth showing in Activity. Locked/not connected/declined are the user's own doing. */
const LOGGED_REFUSALS = new Set<MinnowError['code']>([
  'BUDGET_EXCEEDED',
  'TOKEN_LIMIT_EXCEEDED',
  'RATE_LIMITED',
  'LOOP_DETECTED',
  'MODEL_NOT_ALLOWED',
  'CAPABILITY_NOT_ALLOWED',
  'BACKGROUND_TAB_BLOCKED',
  'INVALID_REQUEST',
  'NO_PROVIDER_CONFIGURED',
]);

/**
 * Log each kind of refusal at most once per site every 30 seconds. Refusals cost a site nothing,
 * so without this one site could flood Activity's 200 entries and push out everyone else's.
 */
const REFUSAL_LOG_INTERVAL_MS = 30_000;
const lastRefusalLogged = new Map<string, number>();

function shouldLogRefusal(origin: string, code: MinnowError['code'], now = Date.now()): boolean {
  const key = `${origin} ${code}`;
  const last = lastRefusalLogged.get(key);
  if (last !== undefined && now - last < REFUSAL_LOG_INTERVAL_MS) return false;
  lastRefusalLogged.set(key, now);
  return true;
}

async function chargeUsage(origin: string, leaseId: string, usage: UsageInfo): Promise<void> {
  const updated = await budget.reconcile({ leaseId, origin }, usage);
  if (updated) broadcastEvent('allowanceChanged', budget.toSummary(updated), origin);
}

async function handlePageMessage(info: ConnectedPortInfo, msg: PageToBgMessage): Promise<void> {
  const { port, origin } = info;
  const { requestId } = msg;
  let data: AllowanceSummary | null | undefined;
  switch (msg.type) {
    case 'PING':
      safePost(port, { type: 'PONG', requestId });
      return;
    case 'ABORT':
      info.requests.get(requestId)?.abort();
      return;
    case 'CHAT':
    case 'CHAT_STREAM':
      await handleChat(info, msg);
      return;
    case 'GET_ALLOWANCE': {
      const allowance = await budget.getAllowance(origin);
      data = allowance && allowance.status !== 'revoked' ? budget.toSummary(allowance) : null;
      break;
    }
    case 'DISCONNECT':
      abortRequests(origin);
      await budget.setAllowanceStatus(origin, 'revoked');
      broadcastEvent('disconnected', { origin }, origin);
      break;
    case 'CONNECT':
      data = await handleConnect(info, msg.options);
      break;
    case 'REQUEST_ALLOWANCE_UPDATE':
      data = await handleAllowanceUpdate(info, msg.options);
      break;
    default:
      throw new MinnowError('INVALID_REQUEST', 'Unknown wallet request.');
  }
  safePost(port, { type: 'RESPONSE', requestId, ok: true, data });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== MINNOW_PORT_NAME) return;

  if (port.sender?.id !== chrome.runtime.id) {
    port.disconnect();
    return;
  }

  let validated: ReturnType<typeof validateCallerOrigin>;
  try {
    if (port.sender.frameId !== 0) {
      throw new MinnowError('IFRAME_BLOCKED', 'Minnow cannot be invoked from embedded iframes.');
    }
    validated = validateCallerOrigin(port.sender.origin);
  } catch (err) {
    const serialized = serializeError(err);
    port.onMessage.addListener((msg: PageToBgMessage) => {
      if (msg && typeof msg === 'object' && 'requestId' in msg && typeof msg.requestId === 'string') {
        safePost(port, { type: 'RESPONSE', requestId: msg.requestId, ok: false, error: serialized });
      }
    });
    return;
  }

  const info: ConnectedPortInfo = {
    port,
    origin: validated.origin,
    isLocalhost: validated.isLocalhost,
    requests: new Map(),
  };
  connectedPorts.set(port, info);

  port.onDisconnect.addListener(() => {
    connectedPorts.delete(port);
    abortPortRequests(info);
    updateActionBadge();
  });

  port.onMessage.addListener((msg: PageToBgMessage) => {
    if (!msg || typeof msg.requestId !== 'string') return;
    void handlePageMessage(info, msg).catch((err) => {
      if (msg.type === 'CHAT' || msg.type === 'CHAT_STREAM') {
        console.warn('Minnow could not persist request accounting.');
        return;
      }
      safePost(port, { type: 'RESPONSE', requestId: msg.requestId, ok: false, error: pageError(err) });
    });
  });
});

async function buildWalletStatus(): Promise<WalletStatus> {
  const settings = await vault.getSettings();
  const unlocked = await vault.isUnlocked();
  const keys = unlocked ? await vault.listKeyMetadata() : [];
  const allowances = unlocked ? await budget.listAllowances() : [];
  const recentActivity = unlocked ? await activityLog.list(60) : [];

  return {
    initialized: settings.initialized,
    unlocked,
    badgeColor: settings.badgeColor,
    autoLockMinutes: settings.autoLockMinutes,
    stayUnlocked: settings.stayUnlocked,
    activeRequestCount: activeRequestCount(),
    keys,
    allowances,
    recentActivity,
  };
}

async function handleUiRpc(msg: UiRpcRequest): Promise<unknown> {
  switch (msg.type) {
    case 'GET_STATUS':
      return buildWalletStatus();

    case 'INIT_VAULT':
      await vault.initialize(msg.passphrase, msg.badgeColor, msg.stayUnlocked);
      return buildWalletStatus();

    case 'UNLOCK_VAULT':
      await vault.unlock(msg.passphrase);
      return buildWalletStatus();

    case 'LOCK_VAULT':
      abortRequests();
      await vault.lock();
      return buildWalletStatus();

    case 'UPDATE_SETTINGS':
      await vault.updateSettings({
        ...(msg.badgeColor !== undefined ? { badgeColor: msg.badgeColor } : {}),
        ...(msg.autoLockMinutes !== undefined ? { autoLockMinutes: msg.autoLockMinutes } : {}),
        ...(msg.stayUnlocked !== undefined ? { stayUnlocked: msg.stayUnlocked } : {}),
      });
      return buildWalletStatus();

    case 'TEST_AND_ADD_KEY': {
      const knownSecrets = await vault.getAllSecretValuesForRedaction();
      if (!msg.skipTest) {
        await testProviderKey({
          provider: msg.provider,
          apiKey: msg.apiKey,
          ...(msg.baseUrl ? { baseUrl: msg.baseUrl } : {}),
          knownSecrets,
        });
      }
      return vault.addKey({
        provider: msg.provider,
        apiKey: msg.apiKey,
        ...(msg.label ? { label: msg.label } : {}),
        ...(msg.baseUrl ? { baseUrl: msg.baseUrl } : {}),
        ...(msg.defaultModel ? { defaultModel: msg.defaultModel } : {}),
        ...(!msg.skipTest ? { lastTestedAt: Date.now() } : {}),
      });
    }

    case 'LIST_MODELS': {
      const knownSecrets = await vault.getAllSecretValuesForRedaction();
      if (msg.keyId) {
        const { metadata, apiKey } = await vault.getDecryptedSecret(msg.keyId);
        return listProviderModels({
          provider: metadata.provider,
          apiKey,
          ...(metadata.baseUrl ? { baseUrl: metadata.baseUrl } : {}),
          knownSecrets,
        });
      }
      if (!msg.provider) throw new MinnowError('INVALID_REQUEST', 'Pick a provider first.');
      return listProviderModels({
        provider: msg.provider,
        apiKey: msg.apiKey ?? '',
        ...(msg.baseUrl ? { baseUrl: msg.baseUrl } : {}),
        knownSecrets,
      });
    }

    case 'TEST_EXISTING_KEY': {
      const { metadata, apiKey } = await vault.getDecryptedSecret(msg.keyId);
      const knownSecrets = await vault.getAllSecretValuesForRedaction();
      await testProviderKey({
        provider: metadata.provider,
        apiKey,
        ...(metadata.baseUrl ? { baseUrl: metadata.baseUrl } : {}),
        knownSecrets,
      });
      const testedAt = Date.now();
      await vault.updateKey(msg.keyId, { lastTestedAt: testedAt });
      return { testedAt };
    }

    case 'UPDATE_KEY':
      return vault.updateKey(msg.keyId, {
        ...(msg.label !== undefined ? { label: msg.label } : {}),
        ...(msg.defaultModel !== undefined ? { defaultModel: msg.defaultModel } : {}),
      });

    case 'REMOVE_KEY':
      await vault.removeKey(msg.keyId);
      for (const origin of await budget.revokeKey(msg.keyId)) {
        abortRequests(origin);
        broadcastEvent('disconnected', { origin }, origin);
      }
      return { removed: true };

    case 'SET_SITE_STATUS': {
      if (msg.status === 'paused' || msg.status === 'revoked') {
        abortRequests(msg.origin);
      }
      const updated = await budget.setAllowanceStatus(msg.origin, msg.status);
      if (msg.status === 'revoked') {
        broadcastEvent('disconnected', { origin: msg.origin }, msg.origin);
      } else if (updated) {
        broadcastEvent('allowanceChanged', budget.toSummary(updated), msg.origin);
      }
      return updated;
    }

    case 'UPDATE_SITE_ALLOWANCE': {
      const updated = await budget.updateAllowance(msg.origin, { budget: validBudgetPatch(msg.budget) });
      if (updated) {
        broadcastEvent('allowanceChanged', budget.toSummary(updated), msg.origin);
      }
      return updated;
    }

    case 'REMOVE_SITE_ALLOWANCE':
      abortRequests(msg.origin);
      await budget.removeAllowance(msg.origin);
      broadcastEvent('disconnected', { origin: msg.origin }, msg.origin);
      return { removed: true };

    case 'GET_PENDING_APPROVAL':
      return pendingApprovals.get(msg.approvalId)?.request ?? null;

    case 'RESOLVE_APPROVAL':
      if (!resolvePendingApproval(msg.approvalId, msg.decision)) {
        throw new MinnowError('ABORTED', 'Approval request expired.');
      }
      return { resolved: true };

    case 'CLEAR_ACTIVITY':
      await activityLog.clear();
      return { cleared: true };

    case 'ABORT_ORIGIN_REQUESTS':
      return { aborted: abortRequests(msg.origin) };
  }
}

chrome.runtime.onMessage.addListener((message: UiRpcRequest, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  const url = new URL(sender.url);
  const page = url.pathname.slice(1);
  if (!['popup.html', 'approval.html', 'options.html'].includes(page) ||
      !sender.url.startsWith(chrome.runtime.getURL(''))) return false;
  if (message.type === 'GET_PENDING_APPROVAL' || message.type === 'RESOLVE_APPROVAL') {
    if (page !== 'approval.html' || url.searchParams.get('approvalId') !== message.approvalId) return false;
  }

  handleUiRpc(message)
    .then((data) => {
      sendResponse({ ok: true, data } satisfies UiRpcResponse);
    })
    .catch((err) => {
      const serialized = serializeError(err);
      sendResponse({
        ok: false,
        error: { code: serialized.code, message: describeProviderError(serialized.message) },
      } satisfies UiRpcResponse);
    });

  return true; // keep async response channel open
});

chrome.alarms.create(AUTOLOCK_ALARM_NAME, { periodInMinutes: 1 });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== AUTOLOCK_ALARM_NAME) return;
  void vault.checkAutoLock().catch(() => console.warn('Minnow could not complete the idle lock check.'));
});
