import React, { useCallback, useEffect, useState } from 'react';
import { activityFailureText } from '../errorLabels.js';
import { Activity, Globe, KeyRound, Lock, Pencil, Plus, RefreshCw, Shield, Trash2 } from 'lucide-react';
import {
  PROVIDERS,
  type MinnowBadgeColor,
  type SiteAllowance,
  type WalletStatus,
} from '@minnow/protocol';
import { sendUiRpc } from '../../shared/rpc.js';
import {
  displayHost,
  formatActivityCost,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  isExpired,
  keyRemovedMessage,
  confirmKeyRemoval,
  sessionSpentPct,
} from '../lib/format.js';
import { MinnowMark } from '../components/MinnowLogo.js';
import { OnboardingLock } from '../components/OnboardingLock.js';
import { AddKeySheet } from '../components/AddKeySheet.js';
import { KeyEditForm } from '../components/KeyEditForm.js';
import { ProviderIcon, SiteAvatar } from '../components/ProviderBadge.js';
import { SelectMenu } from '../components/SelectMenu.js';
import { ToggleSwitch } from '../components/ToggleSwitch.js';

type SectionId = 'keys' | 'sites' | 'activity' | 'security';

const AUTO_LOCK_OPTIONS = [
  { value: '5', label: '5 minutes' },
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes', badge: 'Default' },
  { value: '60', label: '1 hour' },
  { value: '0', label: 'Never while browser is open' },
];

export function OptionsApp(): React.ReactElement {
  const [status, setStatus] = useState<WalletStatus | null>(null);
  const [section, setSection] = useState<SectionId>('keys');
  const [addingKey, setAddingKey] = useState(false);
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((c) => (c === msg ? null : c)), 2600);
  };

  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setStatus(await sendUiRpc({ type: 'GET_STATUS' }));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Minnow did not respond.');
    }
  }, []);

  // Poll like the popup so spend, new connections and an auto-lock show up without a click.
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [refresh]);

  // Any button that talks to the wallet says so if it fails, instead of doing nothing.
  const guard =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    async (...args: A) => {
      try {
        await fn(...args);
      } catch (err) {
        flash(err instanceof Error ? err.message : 'Something went wrong');
        void refresh();
      }
    };

  if (!status) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-surface p-6 text-center">
        {loadError && (
          <>
            <p className="text-[14px] text-fg-2">Couldn't load Minnow: {loadError}</p>
            <button type="button" onClick={() => void refresh()} className="btn-secondary h-10 px-5">
              Try again
            </button>
          </>
        )}
      </div>
    );
  }

  if (!status.initialized || !status.unlocked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface p-6">
        <div className="h-[560px] w-full max-w-[380px] overflow-hidden rounded-3xl bg-bg shadow-[0_0_0_1px_var(--line),0_24px_48px_-16px_rgba(0,0,0,0.2)]">
          <OnboardingLock initialized={status.initialized} badgeColor={status.badgeColor} onUnlocked={(next) => setStatus(next)} />
        </div>
      </div>
    );
  }

  const connectedSites = status.allowances.filter((a) => a.status !== 'revoked');

  const handleTogglePause = guard(async (alw: SiteAllowance) => {
    await sendUiRpc({
      type: 'SET_SITE_STATUS',
      origin: alw.origin,
      status: alw.status === 'paused' ? 'active' : 'paused',
    });
    await refresh();
    flash(alw.status === 'paused' ? 'App resumed' : 'App paused');
  });

  const handleRevoke = guard(async (origin: string) => {
    await sendUiRpc({ type: 'SET_SITE_STATUS', origin, status: 'revoked' });
    await refresh();
    flash('App disconnected');
  });

  const handleUpdateSettings = guard(async (patch: {
    badgeColor?: MinnowBadgeColor;
    autoLockMinutes?: number;
    stayUnlocked?: boolean;
  }) => {
    setStatus(await sendUiRpc({ type: 'UPDATE_SETTINGS', ...patch }));
    flash('Settings saved');
  });

  const sectionHeader = (title: string, subtitle: string, action?: React.ReactNode) => (
    <div className="mb-5 flex items-end justify-between gap-4">
      <div>
        <h2 className="text-[20px] font-semibold tracking-[-0.02em]">{title}</h2>
        <p className="mt-1 text-[13px] text-fg-2">{subtitle}</p>
      </div>
      {action}
    </div>
  );

  const empty = (text: string, action?: React.ReactNode) => (
    <div className="rounded-2xl bg-surface px-6 py-10 text-center">
      <p className="text-[13px] text-fg-2">{text}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );

  return (
    <div className="min-h-screen bg-bg">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-8 px-6 py-10 md:grid-cols-[220px_1fr]">
        <aside className="space-y-6">
          <div className="flex items-center gap-3 px-2">
            <MinnowMark size={34} />
            <div>
              <div className="text-[16px] font-semibold tracking-[-0.01em]">Minnow</div>
              <div className="text-[12px] text-fg-2">AI wallet</div>
            </div>
          </div>
          <nav className="space-y-0.5">
            {(
              [
                { id: 'keys', label: 'Keys', icon: KeyRound, count: status.keys.length },
                { id: 'sites', label: 'Connected apps', icon: Globe, count: connectedSites.length },
                { id: 'activity', label: 'Activity', icon: Activity, count: status.recentActivity.length },
                { id: 'security', label: 'Security', icon: Shield },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setAddingKey(false);
                    setSection(item.id);
                  }}
                  className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-[14px] font-medium transition ${
                    active ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-surface/60 hover:text-fg'
                  }`}
                >
                  <span className="flex items-center gap-3">
                    <Icon size={17} className={active ? 'text-accent' : ''} />
                    {item.label}
                  </span>
                  {'count' in item && item.count > 0 && <span className="text-[12px] tabular-nums text-fg-3">{item.count}</span>}
                </button>
              );
            })}
          </nav>
          <button
            type="button"
            onClick={guard(async () => setStatus(await sendUiRpc({ type: 'LOCK_VAULT' })))}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-[14px] font-medium text-fg-2 transition hover:bg-surface/60 hover:text-fg"
          >
            <Lock size={17} /> Lock wallet
          </button>
        </aside>

        <main className="min-w-0">
          {notice && (
            <div className="animate-sheet-in fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-fg px-4 py-2 text-[13px] font-medium text-bg shadow-lg">
              {notice}
            </div>
          )}

          {addingKey ? (
            <div className="mx-auto h-[560px] max-w-[400px] overflow-hidden rounded-3xl bg-bg shadow-[0_0_0_1px_var(--line),0_24px_48px_-16px_rgba(0,0,0,0.2)]">
              <AddKeySheet
                onCancel={() => setAddingKey(false)}
                onSaved={() => {
                  setAddingKey(false);
                  void refresh();
                  flash('Key saved');
                }}
              />
            </div>
          ) : section === 'keys' ? (
            <section>
              {sectionHeader(
                'Keys',
                'Encrypted on this device. Websites never see them.',
                <button type="button" onClick={() => setAddingKey(true)} className="btn-primary h-9 px-3.5 text-[13px]">
                  <Plus size={15} /> Add key
                </button>,
              )}
              {status.keys.length === 0
                ? empty('No keys yet.', (
                    <button type="button" onClick={() => setAddingKey(true)} className="btn-primary h-9 px-4 text-[13px]">
                      Add your first key
                    </button>
                  ))
                : (
                  <div className="divide-y divide-line rounded-2xl bg-surface">
                    {status.keys.map((key) => (
                      <div key={key.id}>
                      <div className="flex items-center gap-4 px-4 py-3.5">
                        <ProviderIcon provider={key.provider} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[14px] font-medium">{key.label}</span>
                            <span className="font-mono text-[12px] text-fg-3">{key.maskedKey}</span>
                          </div>
                          <div className="mt-0.5 text-[12.5px] text-fg-2">
                            {key.defaultModel}
                            {key.lastTestedAt ? ` · Checked ${formatRelativeTime(key.lastTestedAt)}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setEditingKeyId(editingKeyId === key.id ? null : key.id)}
                          className="btn btn-sm bg-bg text-fg hover:bg-surface-2"
                          aria-expanded={editingKeyId === key.id}
                        >
                          <Pencil size={13} /> Edit
                        </button>
                        <button
                          type="button"
                          disabled={testingKeyId === key.id}
                          onClick={async () => {
                            setTestingKeyId(key.id);
                            try {
                              await sendUiRpc({ type: 'TEST_EXISTING_KEY', keyId: key.id });
                              await refresh();
                              flash('Key works');
                            } catch (err) {
                              flash(err instanceof Error ? err.message : 'Test failed');
                              await refresh(); // the wallet may have locked
                            } finally {
                              setTestingKeyId(null);
                            }
                          }}
                          className="btn btn-sm bg-bg text-fg hover:bg-surface-2"
                        >
                          <RefreshCw size={13} className={testingKeyId === key.id ? 'animate-spin' : ''} /> Test
                        </button>
                        <button
                          type="button"
                          onClick={guard(async () => {
                            const disconnected = confirmKeyRemoval(key.id, status.allowances);
                            if (disconnected === null) return;
                            await sendUiRpc({ type: 'REMOVE_KEY', keyId: key.id });
                            await refresh();
                            flash(keyRemovedMessage(disconnected));
                          })}
                          className="icon-btn hover:bg-danger/10 hover:text-danger"
                          title="Remove key"
                          aria-label="Remove key"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                      {editingKeyId === key.id && (
                        <div className="px-4 pb-4 pl-[68px]">
                          <KeyEditForm
                            keyMeta={key}
                            onSaved={() => {
                              setEditingKeyId(null);
                              void refresh();
                              flash('Key updated');
                            }}
                          />
                        </div>
                      )}
                      </div>
                    ))}
                  </div>
                )}
            </section>
          ) : section === 'sites' ? (
            <section>
              {sectionHeader('Connected apps', 'Pause or disconnect an app at any time.')}
              {connectedSites.length === 0
                ? empty('No connected apps.')
                : (
                  <div className="divide-y divide-line rounded-2xl bg-surface">
                    {connectedSites.map((alw) => {
                      const pct = sessionSpentPct(alw);
                      return (
                        <div key={alw.id} className="space-y-3 px-4 py-4">
                          <div className="flex items-center gap-4">
                            <SiteAvatar origin={alw.origin} name={alw.appName} />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[14px] font-medium">{alw.appName || displayHost(alw.origin)}</span>
                                <span className={`chip ${alw.status === 'active' ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'}`}>
                                  {alw.status === 'active' ? 'Active' : isExpired(alw) ? 'Expired' : 'Paused'}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate text-[12.5px] text-fg-2">
                                {alw.origin} · {PROVIDERS[alw.selectedProvider].shortName} · {alw.selectedModel}
                              </div>
                            </div>
                            {!isExpired(alw) && (
                              <button type="button" onClick={() => void handleTogglePause(alw)} className="btn btn-sm bg-bg text-fg hover:bg-surface-2">
                                {alw.status === 'paused' ? 'Resume' : 'Pause'}
                              </button>
                            )}
                            <button type="button" onClick={() => void handleRevoke(alw.origin)} className="btn btn-sm bg-bg text-danger hover:bg-danger/10">
                              Disconnect
                            </button>
                          </div>
                          <div className="pl-[52px]">
                            <div className="h-1 overflow-hidden rounded-full bg-surface-2">
                              <div className={`h-full rounded-full ${pct > 85 ? 'bg-danger' : 'bg-accent'}`} style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%` }} />
                            </div>
                            <div className="mt-2 flex justify-between text-[12px] tabular-nums text-fg-2">
                              <span>
                                <span className="font-medium text-fg">{formatUsd(alw.usage.spentUsdSession, true)}</span> of {formatUsd(alw.budget.maxUsdPerSession)} this session
                              </span>
                              <span>
                                {formatTokens(alw.usage.usedInputTokens + alw.usage.usedOutputTokens)} tokens · {alw.usage.requestCountTotal} requests
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
            </section>
          ) : section === 'activity' ? (
            <section>
              {sectionHeader(
                'Activity',
                'Cost receipts only. Prompt text is never stored.',
                status.recentActivity.length > 0 ? (
                  <button
                    type="button"
                    onClick={guard(async () => {
                      await sendUiRpc({ type: 'CLEAR_ACTIVITY' });
                      await refresh();
                      flash('Activity cleared');
                    })}
                    className="btn btn-sm text-fg-2 hover:bg-surface hover:text-danger"
                  >
                    Clear
                  </button>
                ) : undefined,
              )}
              {status.recentActivity.length === 0
                ? empty('No activity yet.')
                : (
                  <div className="divide-y divide-line rounded-2xl bg-surface">
                    {status.recentActivity.map((entry) => (
                      <div key={entry.id} className="flex items-center gap-4 px-4 py-3">
                        <SiteAvatar origin={entry.origin} name={entry.appName} size={32} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-[14px]">
                            <span className="font-medium">{entry.appName || displayHost(entry.origin)}</span>
                            <span className="truncate text-[12.5px] text-fg-2">{entry.model}</span>
                            {entry.status !== 'ok' && <span className="chip bg-danger/10 text-danger">Failed</span>}
                          </div>
                          <div className="mt-0.5 text-[12px] tabular-nums text-fg-3">
                            {displayHost(entry.origin)} · {formatTokens(entry.inputTokens)} in · {formatTokens(entry.outputTokens)} out · {entry.latencyMs}ms · {formatRelativeTime(entry.timestamp)}
                          </div>
                          {entry.status === 'error' && (
                            <div className="mt-1 text-[12.5px] leading-snug text-danger">{activityFailureText(entry)}</div>
                          )}
                        </div>
                        <div className="shrink-0 text-[14px] font-medium tabular-nums">
                          {formatActivityCost(entry)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
            </section>
          ) : (
            <section className="max-w-xl">
              {sectionHeader('Security', 'How and when your wallet locks.')}
              <div className="divide-y divide-line rounded-2xl bg-surface">
                <div className="flex items-center justify-between gap-6 px-4 py-4">
                  <div>
                    <div className="text-[14px] font-medium">Auto-lock</div>
                    <div className="mt-0.5 text-[12.5px] text-fg-2">
                      {status.stayUnlocked ? 'Paused while “Stay unlocked” is on.' : 'Lock after this much inactivity.'}
                    </div>
                  </div>
                  <div className="w-52">
                    <SelectMenu
                      value={String(status.autoLockMinutes)}
                      options={AUTO_LOCK_OPTIONS}
                      onChange={(v) => void handleUpdateSettings({ autoLockMinutes: Number(v) })}
                      compact
                      align="right"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-6 px-4 py-4">
                  <div>
                    <div className="text-[14px] font-medium">Stay unlocked across restarts</div>
                    <div className="mt-0.5 text-[12.5px] text-fg-2">Disables auto-lock. Anyone with your browser profile can use your keys without your passphrase until you lock manually. Turning it off locks Minnow and re-encrypts your keys when you next unlock.</div>
                  </div>
                  <ToggleSwitch
                    checked={status.stayUnlocked}
                    onChange={(v) => void handleUpdateSettings({ stayUnlocked: v })}
                    ariaLabel="Stay unlocked across restarts"
                  />
                </div>
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
