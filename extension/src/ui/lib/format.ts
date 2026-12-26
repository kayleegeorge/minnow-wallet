import type { ActivityEntry, MinnowBadgeColor, SiteAllowance } from '@minnow/protocol';

export const BADGE_COLOR_STYLES: Record<
  MinnowBadgeColor,
  { label: string; bg: string; ring: string; pill: string; hex: string }
> = {
  teal: {
    label: 'Teal',
    bg: 'bg-[#0D9488]',
    ring: 'ring-[#0D9488]',
    pill: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/60 dark:text-teal-300 dark:border-teal-800',
    hex: '#0D9488',
  },
  coral: {
    label: 'Coral',
    bg: 'bg-[#F43F5E]',
    ring: 'ring-[#F43F5E]',
    pill: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800',
    hex: '#F43F5E',
  },
  gold: {
    label: 'Gold',
    bg: 'bg-[#D97706]',
    ring: 'ring-[#D97706]',
    pill: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800',
    hex: '#D97706',
  },
  indigo: {
    label: 'Indigo',
    bg: 'bg-[#4F46E5]',
    ring: 'ring-[#4F46E5]',
    pill: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800',
    hex: '#4F46E5',
  },
  emerald: {
    label: 'Emerald',
    bg: 'bg-[#059669]',
    ring: 'ring-[#059669]',
    pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800',
    hex: '#059669',
  },
};

export function formatUsd(amount: number, showTiny = false): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (showTiny && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

/** "Free" for local models, "~$0.0012" for estimates, "$0.0012" for provider-reported costs. */
export function formatActivityCost(entry: Pick<ActivityEntry, 'costSource' | 'estimatedCostUsd'>): string {
  if (entry.costSource === 'local_free') return 'Free';
  return `${entry.costSource === 'estimated' ? '~' : ''}${formatUsd(entry.estimatedCostUsd, true)}`;
}

/**
 * Removing a key disconnects every app that uses it, so ask first when any do.
 * Returns how many apps the removal disconnects, or null if the user cancelled.
 */
export function confirmKeyRemoval(keyId: string, allowances: SiteAllowance[]): number | null {
  const apps = allowances.filter((a) => a.selectedKeyId === keyId && a.status !== 'revoked').length;
  if (apps === 0) return 0;
  const ok = window.confirm(`Remove this key? It also disconnects ${apps} ${apps === 1 ? 'app' : 'apps'} that use it.`);
  return ok ? apps : null;
}

export function keyRemovedMessage(disconnected: number): string {
  return disconnected === 0 ? 'Key removed' : `Key removed · ${disconnected} ${disconnected === 1 ? 'app' : 'apps'} disconnected`;
}

/** The approval's time is up. It shows as paused, but only reconnecting from the site renews it. */
export function isExpired(allowance: SiteAllowance, now = Date.now()): boolean {
  return allowance.expiresAt !== null && now >= allowance.expiresAt;
}

/** How much of its session limit a site has spent, 0 to 100. */
export function sessionSpentPct(allowance: SiteAllowance): number {
  const { maxUsdPerSession } = allowance.budget;
  return maxUsdPerSession > 0 ? Math.min(100, (allowance.usage.spentUsdSession / maxUsdPerSession) * 100) : 0;
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

export function displayHost(origin: string): string {
  try {
    const url = new URL(origin);
    return url.host;
  } catch {
    return origin;
  }
}
