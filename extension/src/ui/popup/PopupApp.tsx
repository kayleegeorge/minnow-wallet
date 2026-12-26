import React, { useCallback, useEffect, useState } from 'react';
import { activityFailureText } from '../errorLabels.js';
import {
  Activity,
  Check,
  Globe,
  KeyRound,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import { PROVIDERS, type SiteAllowance, type WalletStatus } from '@minnow/protocol';
import { validUsd } from '../../shared/limits.js';
import { sendUiRpc } from '../../shared/rpc.js';
import {
  confirmKeyRemoval,
  displayHost,
  formatActivityCost,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  isExpired,
  keyRemovedMessage,
  sessionSpentPct,
} from '../lib/format.js';
import { MinnowMark } from '../components/MinnowLogo.js';
import { OnboardingLock } from '../components/OnboardingLock.js';
import { KeyEditForm } from '../components/KeyEditForm.js';
import { AddKeySheet } from '../components/AddKeySheet.js';
import { ProviderIcon, SiteAvatar } from '../components/ProviderBadge.js';

type TabId = 'keys' | 'sites' | 'activity';

const TABS = [
  { id: 'keys', label: 'Keys', icon: KeyRound },
  { id: 'sites', label: 'Apps', icon: Globe },
  { id: 'activity', label: 'Activity', icon: Activity },
] as const;

function ProgressBar({ pct, paused }: { pct: number; paused?: boolean }): React.ReactElement {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-surface-2">
      <div
        className={`h-full rounded-full transition-all duration-300 ${paused ? 'bg-warning' : pct > 85 ? 'bg-danger' : 'bg-accent'}`}
        style={{ width: `${Math.max(pct, pct > 0 ? 3 : 0)}%` }}
      />
    </div>
  );
}

export function PopupApp(): React.ReactElement {
  const [status, setStatus] = useState<WalletStatus | null>(null);
  const [activeOrigin, setActiveOrigin] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('keys');
  const pickTab = (id: TabId) => {
    setTab(id);
    setExpandedId(null);
  };
  const [addingKey, setAddingKey] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingOrigin, setEditingOrigin] = useState<string | null>(null);
  const [editLimitVal, setEditLimitVal] = useState('0.25');
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2200);
  };

  const refresh = useCallback(async () => {
    try {
      setStatus(await sendUiRpc({ type: 'GET_STATUS' }));
    } catch {
      // ignore transient wakeup errors
    }
  }, []);

  useEffect(() => {
    void refresh();
    chrome.tabs
      .query({ active: true, currentWindow: true })
      .then((tabs) => {
        const url = tabs[0]?.url;
        if (url && (url.startsWith('https://') || url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1'))) {
          try {
            setActiveOrigin(new URL(url).origin);
          } catch {
            setActiveOrigin(null);
          }
        }
      })
      .catch(() => {});
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [refresh]);

  if (!status) {
    return <div className="h-full w-full bg-bg" />;
  }

  if (!status.initialized || !status.unlocked) {
    return <OnboardingLock initialized={status.initialized} badgeColor={status.badgeColor} onUnlocked={setStatus} />;
  }

  if (addingKey) {
    return (
      <AddKeySheet
        onCancel={() => setAddingKey(false)}
        onSaved={() => {
          setAddingKey(false);
          void refresh();
          showToast('Key saved');
        }}
      />
    );
  }

  const activeSite = activeOrigin ? status.allowances.find((a) => a.origin === activeOrigin && a.status !== 'revoked') : undefined;
  const connectedSites = status.allowances.filter((a) => a.status !== 'revoked');
  // The same per-site daily counters the limits use (Activity only keeps recent entries).
  const spentToday = connectedSites.reduce((sum, a) => sum + a.usage.spentUsdToday, 0);

  // Any button that talks to the wallet shows a toast if it fails, instead of doing nothing.
  const guard =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    async (...args: A) => {
      try {
        await fn(...args);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Something went wrong');
        void refresh();
      }
    };

  const handleLock = guard(async () => setStatus(await sendUiRpc({ type: 'LOCK_VAULT' })));

  const handleTogglePause = guard(async (alw: SiteAllowance) => {
    const next = alw.status === 'paused' ? 'active' : 'paused';
    await sendUiRpc({ type: 'SET_SITE_STATUS', origin: alw.origin, status: next });
    await refresh();
    showToast(next === 'paused' ? 'Paused' : 'Resumed');
  });

  const handleRevoke = guard(async (origin: string) => {
    await sendUiRpc({ type: 'SET_SITE_STATUS', origin, status: 'revoked' });
    setExpandedId(null);
    await refresh();
    showToast('Disconnected');
  });

  const startEditLimit = (alw: SiteAllowance) => {
    setEditingOrigin(alw.origin);
    setEditLimitVal(alw.budget.maxUsdPerSession.toFixed(2));
  };

  const handleSaveLimit = guard(async (origin: string) => {
    const val = Number(editLimitVal);
    if (!validUsd(val, 50)) {
      showToast('Enter $0.01 to $50.00 in whole cents');
      return;
    }
    // Same default as the approval window (twice the session limit, at least $0.50), but never
    // lower a daily limit the user set higher in the update-limits window.
    const currentDay = status.allowances.find((a) => a.origin === origin)?.budget.maxUsdPerDay ?? 0;
    await sendUiRpc({
      type: 'UPDATE_SITE_ALLOWANCE',
      origin,
      budget: { maxUsdPerSession: val, maxUsdPerDay: Math.min(Math.max(val * 2, 0.5, currentDay), 100) },
    });
    setEditingOrigin(null);
    await refresh();
    showToast(`Limit set to ${formatUsd(val)}`);
  });

  const handleTestKey = async (keyId: string) => {
    setTestingKeyId(keyId);
    try {
      await sendUiRpc({ type: 'TEST_EXISTING_KEY', keyId });
      await refresh();
      showToast('Key works');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setTestingKeyId(null);
    }
  };

  const handleRemoveKey = guard(async (keyId: string) => {
    const disconnected = confirmKeyRemoval(keyId, status.allowances);
    if (disconnected === null) return;
    await sendUiRpc({ type: 'REMOVE_KEY', keyId });
    setExpandedId(null);
    await refresh();
    showToast(keyRemovedMessage(disconnected));
  });

  const limitEditor = (origin: string) => (
    <div className="flex items-center gap-2">
      <div className="relative flex-1">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[13px] text-fg-3">$</span>
        <input
          type="number"
          step="0.01"
          min="0.01"
          max="50"
          autoFocus
          value={editLimitVal}
          onChange={(e) => setEditLimitVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSaveLimit(origin);
            if (e.key === 'Escape') setEditingOrigin(null);
          }}
          className="input h-9 rounded-lg pl-6 text-[13px] tabular-nums"
        />
      </div>
      <button type="button" onClick={() => void handleSaveLimit(origin)} className="btn-primary btn-sm">
        Save
      </button>
      <button type="button" onClick={() => setEditingOrigin(null)} className="icon-btn" aria-label="Cancel">
        <X size={15} />
      </button>
    </div>
  );

  return (
    <div className="relative flex h-full w-full flex-col bg-bg">
      <header className="flex h-14 shrink-0 items-center justify-between px-4">
        <div className="flex items-center gap-2.5">
          <MinnowMark size={28} />
          <span className="text-[15px] font-semibold tracking-[-0.01em]">Minnow</span>
          {status.activeRequestCount > 0 && (
            <span className="chip bg-accent/10 text-accent">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              Live
            </span>
          )}
        </div>
        <div className="flex items-center">
          <button type="button" onClick={() => void handleLock()} title="Lock" aria-label="Lock" className="icon-btn">
            <Lock size={16} />
          </button>
          <button type="button" onClick={() => chrome.runtime.openOptionsPage()} title="Settings" aria-label="Settings" className="icon-btn">
            <Settings size={16} />
          </button>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col">
        {/* Header, spend and section buttons stay put; only the list below scrolls. */}
        <section className="flex shrink-0 flex-col items-center px-4 pb-3 pt-1 text-center">
          <div className="inline-flex max-w-full items-center gap-2 rounded-full bg-surface py-1 pl-1 pr-3">
            {activeOrigin ? <SiteAvatar origin={activeOrigin} name={activeSite?.appName} size={20} /> : <span className="h-5 w-5 rounded-full bg-surface-2" />}
            <span className="truncate text-[12.5px] font-medium text-fg-2">
              {activeOrigin ? displayHost(activeOrigin) : 'No site open'}
            </span>
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                activeSite ? (activeSite.status === 'active' ? 'bg-success' : 'bg-warning') : 'bg-fg-3/50'
              }`}
            />
          </div>

          <div className="mt-4 text-[40px] font-semibold leading-none tracking-[-0.03em] tabular-nums">
            {formatUsd(activeSite ? activeSite.usage.spentUsdSession : spentToday, true)}
          </div>
          <div className="mt-2 text-[13px] text-fg-2">
            {activeSite
              ? isExpired(activeSite)
                ? 'Expired · reconnect from the site'
                : activeSite.status === 'paused'
                ? `Paused · ${formatUsd(activeSite.budget.maxUsdPerSession)} limit`
                : `of ${formatUsd(activeSite.budget.maxUsdPerSession)} · ${PROVIDERS[activeSite.selectedProvider].shortName}`
              : connectedSites.length
                ? `spent today across ${connectedSites.length} ${connectedSites.length === 1 ? 'app' : 'apps'}`
                : 'spent today'}
          </div>
          {activeSite && (
            <div className="mt-3 w-40">
              <ProgressBar pct={sessionSpentPct(activeSite)} paused={activeSite.status === 'paused'} />
            </div>
          )}

          {activeSite && (
            <div className="mt-3 flex items-center justify-center gap-1.5">
              {!isExpired(activeSite) && (
                <button type="button" onClick={() => void handleTogglePause(activeSite)} className="site-pill">
                  {activeSite.status === 'paused' ? <Play size={13} /> : <Pause size={13} />}
                  {activeSite.status === 'paused' ? 'Resume' : 'Pause'}
                </button>
              )}
              <button type="button" onClick={() => startEditLimit(activeSite)} className="site-pill">
                <SlidersHorizontal size={13} /> Limit
              </button>
              <button type="button" onClick={() => void handleRevoke(activeSite.origin)} className="site-pill text-danger">
                <Unplug size={13} /> Disconnect
              </button>
            </div>
          )}
          {activeSite && editingOrigin === activeSite.origin && <div className="mt-3 w-full">{limitEditor(activeSite.origin)}</div>}

          <div className="mt-5 flex w-full items-end border-b border-line">
              <div className="w-8 shrink-0" />
              {TABS.map((item) => {
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => pickTab(item.id)}
                    className={`relative flex-1 pb-2.5 text-[13px] font-medium transition ${active ? 'text-fg' : 'text-fg-3 hover:text-fg-2'}`}
                  >
                    {item.label}
                    {active && <span className="absolute inset-x-6 -bottom-px h-0.5 rounded-full bg-accent" />}
                  </button>
                );
              })}
              {/* Keeps the tabs centered; holds + on the Keys tab. */}
              <div className="flex w-8 shrink-0 justify-end pb-1.5">
                {tab === 'keys' && status.keys.length > 0 && (
                  <button type="button" onClick={() => setAddingKey(true)} className="icon-btn h-7 w-7" title="Add key" aria-label="Add key">
                    <Plus size={16} />
                  </button>
                )}
              </div>
            </div>
        </section>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-2">
          {tab === 'keys' && (
            <section>
              {status.keys.length === 0 ? (
                <div className="mx-2 mt-1 rounded-2xl bg-surface px-5 py-6 text-center">
                  <p className="text-[13px] leading-relaxed text-fg-2">Add a key from Claude, Gemini, OpenAI, OpenRouter, or a local Ollama server.</p>
                  <button type="button" onClick={() => setAddingKey(true)} className="btn-primary btn-sm mt-3 px-4">
                    Add your first key
                  </button>
                </div>
              ) : (
                status.keys.map((key) => {
                  const open = expandedId === key.id;
                  return (
                    <div key={key.id} className={`rounded-xl transition ${open ? 'bg-surface' : ''}`}>
                      <button type="button" onClick={() => setExpandedId(open ? null : key.id)} className={`row ${open ? 'hover:bg-transparent' : ''}`}>
                        <ProviderIcon provider={key.provider} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[14px] font-medium">{key.label}</div>
                          <div className="mt-0.5 truncate text-[12.5px] text-fg-2">{key.defaultModel}</div>
                        </div>
                        <span className="shrink-0 font-mono text-[12px] text-fg-3">{key.maskedKey}</span>
                      </button>
                      {open && (
                        <div className="px-3 pb-3 pl-[60px] pt-0.5">
                          <KeyEditForm
                            keyMeta={key}
                            placement="down"
                            onSaved={() => {
                              void refresh();
                              showToast('Key updated');
                            }}
                          />
                        </div>
                      )}
                      {open && (
                        <div className="flex items-center justify-between px-3 pb-3 pl-[60px]">
                          <span className="text-[12px] text-fg-3">
                            {key.lastTestedAt ? `Checked ${formatRelativeTime(key.lastTestedAt)}` : 'Not checked yet'}
                          </span>
                          <div className="flex gap-1.5">
                            <button type="button" onClick={() => void handleTestKey(key.id)} disabled={testingKeyId === key.id} className="btn btn-sm bg-bg text-fg hover:bg-surface-2">
                              <RefreshCw size={13} className={testingKeyId === key.id ? 'animate-spin' : ''} /> Test
                            </button>
                            <button type="button" onClick={() => void handleRemoveKey(key.id)} className="btn btn-sm bg-bg text-danger hover:bg-danger/10">
                              <Trash2 size={13} /> Remove
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </section>
          )}

          {tab === 'sites' && (
            <section>
              {connectedSites.length === 0 ? (
                <p className="px-3 py-6 text-center text-[13px] text-fg-2">Apps you connect will show up here.</p>
              ) : (
                connectedSites.map((alw) => {
                  const open = expandedId === alw.id;
                  return (
                    <div key={alw.id} className={`rounded-xl transition ${open ? 'bg-surface' : ''}`}>
                      <button type="button" onClick={() => setExpandedId(open ? null : alw.id)} className={`row ${open ? 'hover:bg-transparent' : ''}`}>
                        <span className="relative">
                          <SiteAvatar origin={alw.origin} name={alw.appName} />
                          <span
                            className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-bg ${
                              alw.status === 'active' ? 'bg-success' : 'bg-warning'
                            }`}
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[14px] font-medium">{alw.appName || displayHost(alw.origin)}</div>
                          <div className="mt-0.5 truncate text-[12.5px] text-fg-2">
                            {displayHost(alw.origin)} · {PROVIDERS[alw.selectedProvider].shortName}
                          </div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-[14px] font-medium">{formatUsd(alw.usage.spentUsdSession, true)}</div>
                          <div className="text-[12px] text-fg-3">of {formatUsd(alw.budget.maxUsdPerSession)}</div>
                        </div>
                      </button>
                      {open && (
                        <div className="space-y-3 px-3 pb-3 pl-[60px]">
                          <ProgressBar pct={sessionSpentPct(alw)} paused={alw.status === 'paused'} />
                          <div className="text-[12px] tabular-nums text-fg-3">
                            {formatTokens(alw.usage.usedInputTokens + alw.usage.usedOutputTokens)} of{' '}
                            {formatTokens(alw.budget.maxTotalInputTokens + alw.budget.maxTotalOutputTokens)} tokens
                          </div>
                          {editingOrigin === alw.origin ? (
                            limitEditor(alw.origin)
                          ) : (
                            <div className="flex gap-1.5">
                              <button type="button" onClick={() => startEditLimit(alw)} className="btn btn-sm bg-bg text-fg hover:bg-surface-2">
                                Edit limit
                              </button>
                              {!isExpired(alw) && (
                                <button type="button" onClick={() => void handleTogglePause(alw)} className="btn btn-sm bg-bg text-fg hover:bg-surface-2">
                                  {alw.status === 'paused' ? 'Resume' : 'Pause'}
                                </button>
                              )}
                              <button type="button" onClick={() => void handleRevoke(alw.origin)} className="btn btn-sm ml-auto bg-bg text-danger hover:bg-danger/10">
                                Disconnect
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </section>
          )}

          {tab === 'activity' && (
            <section>
              {status.recentActivity.length === 0 ? (
                <p className="px-3 py-6 text-center text-[13px] text-fg-2">Each request shows up here with its cost.</p>
              ) : (
                status.recentActivity.slice(0, 30).map((entry) => {
                  const failure = entry.status === 'error' ? activityFailureText(entry) : '';
                  return (
                    <div key={entry.id} className="row hover:bg-transparent">
                      <span className="relative">
                        <SiteAvatar origin={entry.origin} name={entry.appName} />
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 border-bg ${
                            entry.status === 'ok' ? 'bg-success' : 'bg-danger'
                          }`}
                        >
                          {entry.status === 'ok' ? <Check size={7} strokeWidth={4} className="text-white" /> : <X size={7} strokeWidth={4} className="text-white" />}
                        </span>
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[14px] font-medium">{entry.appName || displayHost(entry.origin)}</div>
                        <div className="mt-0.5 truncate text-[12.5px] tabular-nums text-fg-2">
                          {displayHost(entry.origin)} · {PROVIDERS[entry.provider].shortName} · {formatTokens(entry.inputTokens + entry.outputTokens)} tokens · {formatRelativeTime(entry.timestamp)}
                        </div>
                        {failure && (
                          <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-danger" title={failure}>
                            {failure.includes(entry.model) ? failure : `${entry.model} · ${failure}`}
                          </div>
                        )}
                      </div>
                      <div className="shrink-0 text-right text-[14px] font-medium tabular-nums">
                        {formatActivityCost(entry)}
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}
        </div>
      </main>


      {toast && (
        <div className="animate-sheet-in pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
          <div className="rounded-full bg-fg px-4 py-2 text-[13px] font-medium text-bg shadow-lg">{toast}</div>
        </div>
      )}

    </div>
  );
}
