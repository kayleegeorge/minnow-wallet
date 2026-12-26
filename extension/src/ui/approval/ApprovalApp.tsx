import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, Lock, Plus } from 'lucide-react';
import {
  PROVIDERS,
  type ApprovalDecision,
  type PendingApprovalRequest,
  type WalletStatus,
} from '@minnow/protocol';
import { validUsd } from '../../shared/limits.js';
import { sendUiRpc } from '../../shared/rpc.js';
import { useModelList } from '../lib/useModelList.js';
import { formatUsd } from '../lib/format.js';
import { MinnowMark, PersonalAntiSpoofBadge } from '../components/MinnowLogo.js';
import { OnboardingLock } from '../components/OnboardingLock.js';
import { AddKeySheet } from '../components/AddKeySheet.js';
import { ProviderIcon, SiteAvatar } from '../components/ProviderBadge.js';
import { SelectMenu } from '../components/SelectMenu.js';
import { ToggleSwitch } from '../components/ToggleSwitch.js';

const CUSTOM_COST_NOTE = 'Minnow counts this endpoint as $0. If it charges you, only the token limits apply.';
const BUDGET_PRESETS = [0.1, 0.25, 0.5, 1.0];

const DURATION_OPTIONS = [
  { value: 'session', label: '4 hours' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
];

const TOKEN_CAP_OPTIONS = [
  { value: '100000', label: '100,000 tokens' },
  { value: '250000', label: '250,000 tokens', badge: 'Default' },
  { value: '500000', label: '500,000 tokens' },
  { value: '1000000', label: '1,000,000 tokens' },
];

export function ApprovalApp(): React.ReactElement {
  const [approvalId] = useState(
    () => new URLSearchParams(window.location.search).get('approvalId') ?? '',
  );
  const [status, setStatus] = useState<WalletStatus | null>(null);
  const [request, setRequest] = useState<PendingApprovalRequest | null>(null);
  const [selectedKeyId, setSelectedKeyId] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [sessionLimit, setSessionLimit] = useState<number>(0.25);
  const [customLimitMode, setCustomLimitMode] = useState(false);
  const [customLimitInput, setCustomLimitInput] = useState('0.25');
  const [dayLimitInput, setDayLimitInput] = useState('');
  const [duration, setDuration] = useState<'session' | '24h' | '7d'>('session');
  const [showMoreLimits, setShowMoreLimits] = useState(false);
  const [tokenCap, setTokenCap] = useState<number>(250_000);
  const [askEveryPrompt, setAskEveryPrompt] = useState(false);
  const [addingKey, setAddingKey] = useState(false);
  const [confirmReady, setConfirmReady] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let timer: number | undefined;
    function resetDelay() {
      window.clearTimeout(timer);
      setConfirmReady(false);
      if (request && status?.unlocked && !addingKey && document.hasFocus()) {
        timer = window.setTimeout(() => setConfirmReady(document.hasFocus()), 400);
      }
    }
    resetDelay();
    window.addEventListener('focus', resetDelay);
    window.addEventListener('blur', resetDelay);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', resetDelay);
      window.removeEventListener('blur', resetDelay);
    };
  }, [request, status?.unlocked, addingKey]);

  const [failure, setFailure] = useState<string | null>(null);

  const loadAll = async () => {
    let nextStatus, pending;
    try {
      [nextStatus, pending] = await Promise.all([
        sendUiRpc({ type: 'GET_STATUS' }),
        approvalId ? sendUiRpc({ type: 'GET_PENDING_APPROVAL', approvalId }) : Promise.resolve(null),
      ]);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Minnow could not load this request.');
      return;
    }
    setStatus(nextStatus);
    setRequest(pending);

    if (pending) {
      const sug = pending.suggestedBudget.maxUsdPerSession;
      setSessionLimit(sug);
      setCustomLimitInput(sug.toFixed(2));
      setCustomLimitMode(!BUDGET_PRESETS.includes(sug));
      setDayLimitInput(pending.suggestedBudget.maxUsdPerDay.toFixed(2));

      if (pending.kind === 'connect' && nextStatus.keys.length > 0 && !selectedKeyId) {
        const recMatch = pending.recommendedProvider
          ? nextStatus.keys.find((k) => k.provider === pending.recommendedProvider)
          : undefined;
        const chosen = recMatch ?? nextStatus.keys[0]!;
        setSelectedKeyId(chosen.id);
        // Preselect the app's recommended model when it belongs to the chosen key's provider,
        // so apps that pin a model (e.g. an image model) get it approved instead of the default.
        setSelectedModel(
          recMatch && pending.recommendedModel ? pending.recommendedModel : chosen.defaultModel,
        );
      }
    }
  };

  useEffect(() => {
    void loadAll();
  }, [approvalId]);

  const { models: live, loading: loadingModels, failed: modelError, load, reset } = useModelList();

  const submitDecision = async (decision: ApprovalDecision) => {
    if (!approvalId || submitting) return;
    if (decision.approved && (!confirmReady || !document.hasFocus())) return;
    setSubmitting(true);
    try {
      await sendUiRpc({ type: 'RESOLVE_APPROVAL', approvalId, decision });
      window.close();
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Minnow could not save your choice.');
    } finally {
      setSubmitting(false);
    }
  };

  if (failure) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-bg p-6 text-center">
        <MinnowMark size={44} />
        <div>
          <p className="text-[14px] font-medium">Something went wrong</p>
          <p className="mt-1 text-[13px] text-fg-2">{failure}</p>
          <p className="mt-1 text-[13px] text-fg-2">Close this window and try again from the app.</p>
        </div>
        <button type="button" onClick={() => window.close()} className="btn-secondary h-10 px-5">
          Close
        </button>
      </div>
    );
  }

  if (!status) {
    return <div className="min-h-screen bg-bg" />;
  }

  if (!status.initialized || !status.unlocked) {
    return (
      <div className="flex h-screen flex-col">
        <OnboardingLock initialized={status.initialized} badgeColor={status.badgeColor} compact onUnlocked={() => void loadAll()} />
      </div>
    );
  }

  if (addingKey) {
    return (
      <div className="h-screen">
        <AddKeySheet
          initialProvider={request?.recommendedProvider}
          onCancel={() => setAddingKey(false)}
          onSaved={(saved) => {
            setAddingKey(false);
            reset();
            setSelectedKeyId(saved.id);
            setSelectedModel(saved.defaultModel);
            void loadAll();
          }}
        />
      </div>
    );
  }

  const current = status.allowances.find((site) => site.origin === request?.origin && site.status === 'active');
  if (
    !request ||
    (request.kind === 'update_budget' && !current) ||
    (request.kind === 'per_request' && !request.promptPreview)
  ) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-bg p-6 text-center">
        <MinnowMark size={44} />
        <p className="text-[14px] text-fg-2">This request has expired.</p>
        <button type="button" onClick={() => window.close()} className="btn-secondary h-10 px-5">
          Close
        </button>
      </div>
    );
  }

  const header = (
    <header className="flex h-14 shrink-0 items-center justify-between px-4">
      <div className="flex items-center gap-2.5">
        <MinnowMark size={26} />
        <span className="text-[15px] font-semibold tracking-[-0.01em]">Minnow</span>
      </div>
      <PersonalAntiSpoofBadge badgeColor={status.badgeColor} />
    </header>
  );

  const site = (
    <div className="flex items-center gap-3">
      <SiteAvatar origin={request.origin} size={40} />
      <div className="min-w-0">
        <div className="break-all text-[16px] font-semibold" dir="ltr">{request.origin}</div>
        <span className={`chip mt-1 ${request.isLocalhost ? 'bg-accent/10 text-accent' : 'bg-warning/15 text-warning'}`}>
          {!request.isLocalhost && <AlertTriangle size={11} />}
          {request.isLocalhost ? 'Local development' : 'Unverified app'} · Active tab only
        </span>
      </div>
    </div>
  );

  const footer = (primaryLabel: string, onPrimary: () => void, secondaryLabel: string, primaryDisabled = false) => (
    <footer className="flex shrink-0 gap-2.5 border-t border-line px-4 py-4">
      <button
        type="button"
        onClick={() => void submitDecision({ approved: false })}
        disabled={submitting}
        className="btn-secondary flex-1"
      >
        {secondaryLabel}
      </button>
      <button type="button" onClick={onPrimary} disabled={!confirmReady || submitting || primaryDisabled} className="btn-primary flex-1">
        {!confirmReady && <Lock size={13} />}
        {primaryLabel}
      </button>
    </footer>
  );

  if (request.kind === 'update_budget' && current) {
    const session = Number(customLimitInput);
    const day = Number(dayLimitInput);
    const problem = !validUsd(session, 50)
      ? 'Enter a session limit from $0.01 to $50.00 in whole cents.'
      : !validUsd(day, 100) || day < session
        ? 'Enter a daily limit at least as high as the session limit, up to $100.00 in whole cents.'
        : null;
    return (
      <div className="flex h-screen flex-col bg-bg">
        {header}
        <main className="flex-1 space-y-5 overflow-y-auto px-5 pb-5">
          {site}
          <h1 className="text-[18px] font-semibold">Change spending limits?</h1>
          <div className="grid grid-cols-3 items-center gap-3 text-[13px] tabular-nums">
            <span className="section-label">USD</span>
            <span className="section-label">Current</span>
            <span className="section-label">Proposed</span>
            <label htmlFor="session-limit">Session</label>
            <span>{formatUsd(current.budget.maxUsdPerSession)}</span>
            <input
              id="session-limit" type="number" min="0.01" max="50" step="0.01"
              value={customLimitInput} onChange={(e) => setCustomLimitInput(e.target.value)}
              className="input px-2 tabular-nums"
            />
            <label htmlFor="day-limit">Daily</label>
            <span>{formatUsd(current.budget.maxUsdPerDay)}</span>
            <input
              id="day-limit" type="number" min="0.01" max="100" step="0.01"
              value={dayLimitInput} onChange={(e) => setDayLimitInput(e.target.value)}
              className="input px-2 tabular-nums"
            />
          </div>
          {problem && <p role="alert" className="text-[13px] text-danger">{problem}</p>}
          <p className="text-[13px] leading-relaxed text-fg-2">
            Only spending limits change. Previous usage still counts.{' '}
            {current.selectedProvider === 'ollama'
              ? CUSTOM_COST_NOTE
              : 'Minnow estimates costs and your provider may bill a different amount.'}
          </p>
        </main>
        {footer('Update limits', () => void submitDecision({
          approved: true, maxUsdPerSession: session, maxUsdPerDay: day,
        }), 'Cancel', !!problem)}
      </div>
    );
  }

  if (request.kind === 'per_request' && request.promptPreview) {
    const preview = request.promptPreview;
    return (
      <div className="flex h-screen flex-col bg-bg">
        {header}
        <main className="flex-1 space-y-5 overflow-y-auto px-5 pb-5">
          {site}
          <h1 className="text-[18px] font-semibold">Approve this prompt?</h1>

          <div className="divide-y divide-line rounded-2xl bg-surface text-[13px]">
            {[
              ['Model', <span key="m" className="break-all font-mono text-[12.5px]">{preview.model}</span>],
              ['Messages', preview.messageCount],
              ['Estimated cost', <span key="c" className="font-semibold">~{formatUsd(preview.estimatedMaxCostUsd, true)}</span>],
            ].map(([label, value]) => (
              <div key={String(label)} className="flex items-center justify-between gap-3 px-4 py-3 tabular-nums">
                <span className="text-fg-2">{label}</span>
                <span>{value}</span>
              </div>
            ))}
          </div>

          <div>
            <div className="section-label px-1 pb-1">Last user message · up to 280 characters</div>
            <p className="mb-2 px-1 text-[12.5px] text-fg-2">
              You approve the entire request. This preview omits other messages, images and tool details.
            </p>
            <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-2xl bg-surface px-4 py-3 text-[13px] leading-relaxed">
              {preview.lastUserMessage}
            </div>
          </div>
        </main>
        {footer('Approve', () => void submitDecision({ approved: true }), 'Reject')}
      </div>
    );
  }

  const chosenKey = status.keys.find((k) => k.id === selectedKeyId) ?? status.keys[0];
  const hasRecommendedProvider =
    Boolean(request.recommendedProvider) && status.keys.some((k) => k.provider === request.recommendedProvider);
  const effectiveLimit = customLimitMode ? Number(customLimitInput) : sessionLimit;
  const limitValid = validUsd(effectiveLimit, 50);
  const dailyLimit = Math.max(effectiveLimit * 2, 0.5);
  const outputCap = Math.max(25_000, Math.round(tokenCap / 5));
  const chosenModelOptions = !chosenKey
    ? []
    : live
      ? [
          ...live.map((m) => ({ value: m.id, label: m.label, ...(m.label !== m.id ? { subtitle: m.id } : {}) })),
          ...[chosenKey.defaultModel, selectedModel]
            .filter((id, i, arr) => id && arr.indexOf(id) === i && !live.some((m) => m.id === id))
            .map((id) => ({ value: id, label: id })),
        ]
      : [
        ...PROVIDERS[chosenKey.provider].popularModels.map((m) => ({
          value: m.id,
          label: m.label.replace(/\s*\([^)]*\)\s*$/, ''),
          subtitle: m.id,
        })),
        ...(PROVIDERS[chosenKey.provider].popularModels.some((m) => m.id === chosenKey.defaultModel)
          ? []
          : [{ value: chosenKey.defaultModel, label: chosenKey.defaultModel }]),
        ...(selectedModel &&
        selectedModel !== chosenKey.defaultModel &&
        !PROVIDERS[chosenKey.provider].popularModels.some((m) => m.id === selectedModel)
          ? [{ value: selectedModel, label: selectedModel }]
          : []),
      ];

  return (
    <div className="flex h-screen flex-col bg-bg">
      {header}

      <main className="flex-1 space-y-4 overflow-y-auto px-4 pb-5">
        {site}
        <p className="px-1 text-[13px] leading-relaxed">
          This site can send its own prompts and receive responses billed to your AI account. Only connect sites you trust.
        </p>
        <div className="flex items-center justify-between gap-3 rounded-xl bg-surface px-3 py-2.5">
          <div>
            <div className="text-[13px] font-medium">Ask before every prompt</div>
            <div className="text-[12px] text-fg-2">
              {askEveryPrompt ? 'Check the message preview and estimated cost.' : 'Off · Requests within your limits run automatically.'}
            </div>
          </div>
          <ToggleSwitch checked={askEveryPrompt} onChange={setAskEveryPrompt} ariaLabel="Ask before every prompt" />
        </div>

        <section>
          <div className="flex items-center justify-between px-1 pb-1.5">
            <span className="section-label">Use key</span>
            {status.keys.length > 0 && (
              <button type="button" onClick={() => setAddingKey(true)} className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-accent hover:underline">
                <Plus size={13} /> Add
              </button>
            )}
          </div>

          {status.keys.length === 0 ? (
            <div className="rounded-2xl bg-surface px-5 py-6 text-center">
              <p className="text-[13px] text-fg-2">Add an API key to connect this app.</p>
              <button type="button" onClick={() => setAddingKey(true)} className="btn-primary btn-sm mt-3 px-4">
                Add a key
              </button>
            </div>
          ) : (
            <>
              {request.recommendedProvider && !hasRecommendedProvider && chosenKey && (
                <p className="px-1 pb-2 text-[12.5px] text-fg-2">
                  This app suggests {PROVIDERS[request.recommendedProvider].shortName}. Your{' '}
                  {PROVIDERS[chosenKey.provider].shortName} key works too.
                </p>
              )}
              <div className="space-y-1">
                {status.keys.map((key) => {
                  const selected = chosenKey?.id === key.id;
                  const isRecommended = key.provider === request.recommendedProvider;
                  return (
                    <button
                      key={key.id}
                      type="button"
                      onClick={() => {
                        reset();
                        setSelectedKeyId(key.id);
                        setSelectedModel(key.defaultModel);
                      }}
                      className={`row ring-1 ring-inset ${selected ? 'bg-surface ring-accent/60 hover:bg-surface' : 'ring-transparent'}`}
                    >
                      <ProviderIcon provider={key.provider} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[14px] font-medium">{key.label}</span>
                          {isRecommended && <span className="chip bg-accent/10 text-accent">Suggested</span>}
                          {key.provider === 'ollama' && <span className="chip bg-surface-2 text-fg-2">Local or custom</span>}
                        </div>
                        <div className="mt-0.5 truncate text-[12.5px] text-fg-2">{key.defaultModel}</div>
                      </div>
                      <span
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition ${
                          selected ? 'bg-accent text-accent-fg' : 'ring-[1.5px] ring-inset ring-fg-3/50'
                        }`}
                      >
                        {selected && <Check size={12} strokeWidth={3} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              {chosenKey && (
                <div className="mt-3 space-y-1.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="section-label">Model</span>
                    {!live && (
                      <button type="button" className="text-[12px] font-semibold text-accent"
                        disabled={loadingModels} onClick={() => void load({ type: 'LIST_MODELS', keyId: chosenKey.id })}>
                        Load from provider
                      </button>
                    )}
                  </div>
                  {modelError && <p className="text-[12px] text-fg-2">Couldn’t load models. Showing built-in suggestions.</p>}
                  <SelectMenu
                    value={selectedModel || chosenKey.defaultModel}
                    options={chosenModelOptions}
                    onChange={setSelectedModel}
                    placement="down"
                    loading={loadingModels && !live}
                  />
                  <p className="px-1 text-[12px] text-fg-3">Every request from this app uses this model.</p>
                </div>
              )}
            </>
          )}
        </section>

        <section className="space-y-3">
          <div className="section-label px-1">Session spending limit</div>
          <div className="grid grid-cols-5 gap-1 rounded-xl bg-surface p-1">
            {BUDGET_PRESETS.map((amount) => {
              const active = !customLimitMode && sessionLimit === amount;
              return (
                <button
                  key={amount}
                  type="button"
                  onClick={() => {
                    setCustomLimitMode(false);
                    setSessionLimit(amount);
                  }}
                  className={`h-9 rounded-lg text-[13px] font-semibold tabular-nums transition ${
                    active ? 'bg-bg text-fg shadow-[0_1px_2px_rgba(0,0,0,0.12)]' : 'text-fg-2 hover:text-fg'
                  }`}
                >
                  ${amount.toFixed(2)}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setCustomLimitMode(true)}
              className={`h-9 rounded-lg text-[13px] font-semibold transition ${
                customLimitMode ? 'bg-bg text-fg shadow-[0_1px_2px_rgba(0,0,0,0.12)]' : 'text-fg-2 hover:text-fg'
              }`}
            >
              Other
            </button>
          </div>

          {customLimitMode && (
            <div className="relative">
              <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[14px] text-fg-3">$</span>
              <input
                type="number"
                aria-label="Session spending limit in USD"
                step="0.01"
                min="0.01"
                max="50"
                value={customLimitInput}
                onChange={(e) => setCustomLimitInput(e.target.value)}
                className="input pl-7 tabular-nums"
              />
            </div>
          )}

          {limitValid ? (
            <p className="px-1 text-[12.5px] text-fg-2">
              {chosenKey?.provider === 'ollama'
                ? CUSTOM_COST_NOTE
                : `Daily limit ${formatUsd(dailyLimit)}. Minnow estimates costs and your provider may bill a different amount.`}
            </p>
          ) : (
            <p role="alert" className="px-1 text-[12.5px] text-danger">Enter $0.01 to $50.00 in whole cents.</p>
          )}

          <div className="flex items-center justify-between gap-3 px-1">
            <span className="text-[13px] text-fg-2">Expires</span>
            <div className="w-40">
              <SelectMenu
                value={duration}
                options={DURATION_OPTIONS}
                onChange={(v) => setDuration(v as 'session' | '24h' | '7d')}
                compact
                placement="up"
                align="right"
              />
            </div>
          </div>

          <div>
            <button
              type="button"
              onClick={() => setShowMoreLimits((v) => !v)}
              className="inline-flex items-center gap-1 px-1 text-[13px] font-medium text-fg-2 transition hover:text-fg"
            >
              Token limits
              <span className="text-fg-3">
                · {tokenCap / 1000}k input · {outputCap / 1000}k output
              </span>
              <ChevronDown size={14} className={`transition-transform ${showMoreLimits ? 'rotate-180' : ''}`} />
            </button>

            {showMoreLimits && (
              <div className="animate-sheet-in mt-2.5 space-y-4 rounded-2xl bg-surface p-4">
                <div className="space-y-1.5">
                  <label className="text-[12.5px] font-medium text-fg-2">Max input tokens</label>
                  <SelectMenu value={String(tokenCap)} options={TOKEN_CAP_OPTIONS} onChange={(v) => setTokenCap(Number(v))} compact placement="up" />
                </div>
              </div>
            )}
          </div>
        </section>
      </main>

      <p className="shrink-0 py-2 text-center text-[13px] font-medium tabular-nums">
        {chosenKey?.provider === 'ollama'
          ? 'Token limits only'
          : limitValid ? `${formatUsd(effectiveLimit)} estimated limit` : 'Choose a valid limit'}
        {' · '}{DURATION_OPTIONS.find((option) => option.value === duration)?.label}
      </p>
      {footer(
        'Connect',
        () =>
          void submitDecision({
            approved: true,
            selectedKeyId: chosenKey?.id,
            selectedModel: selectedModel || chosenKey?.defaultModel,
            maxUsdPerSession: effectiveLimit,
            maxUsdPerDay: dailyLimit,
            maxTotalInputTokens: tokenCap,
            maxTotalOutputTokens: outputCap,
            duration,
            approvalMode: askEveryPrompt ? 'per_request' : 'auto_within_budget',
          }),
        'Cancel',
        !chosenKey || !limitValid,
      )}
    </div>
  );
}
