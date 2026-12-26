import { SerialQueue } from './serialQueue.js';
import {
  MinnowError,
  estimateInputTokens,
  estimateMaxCostUsd,
  roundUsd,
  type AllowanceSummary,
  type BudgetLimits,
  type Capability,
  type ChatRequest,
  type ProviderId,
  type SiteAllowance,
  type UsageInfo,
} from '@minnow/protocol';
import type { StorageBackend } from './storage.js';
import { randomId } from '../shared/ids.js';

const ALLOWANCES_STORAGE_KEY = 'minnow_allowances_v1';
const LEASES_STORAGE_KEY = 'minnow_leases_v1';
const BLOCKED_SITES_STORAGE_KEY = 'minnow_blocked_sites_v1';

/** Longer than any request may run (PROVIDER_TIMEOUTS.totalMs), so a live request keeps its reservation. */
const DEFAULT_LEASE_TTL_MS = 15 * 60_000;
const LOOP_WINDOW_MS = 5_000;
const LOOP_MAX_IDENTICAL_PROMPTS = 5;
const LOOP_MAX_RAPID_REQUESTS = 8;

interface BudgetLease {
  leaseId: string;
  origin: string;
  reservedUsd: number;
  reservedInputTokens: number;
  reservedOutputTokens: number;
  createdAt: number;
  expiresAt: number;
}

interface BudgetReservation {
  leaseId: string;
  origin: string;
  reservedUsd: number;
  estimatedInputTokens: number;
  clampedMaxOutputTokens: number;
}

interface ReserveParams {
  expectedGrant?: SiteAllowance;
  origin: string;
  request: ChatRequest;
  capability: Capability;
  resolvedProvider: ProviderId;
  resolvedModel: string;
  now?: number;
}

interface RecentCallRecord {
  timestamp: number;
  promptHash: string;
}

export function getUtcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function createDefaultBudget(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  const maxUsdPerSession = overrides.maxUsdPerSession ?? 0.25;
  const maxUsdPerDay = Math.max(overrides.maxUsdPerDay ?? 0.5, maxUsdPerSession);
  return {
    maxUsdPerSession,
    maxUsdPerDay,
    maxUsdTotal: overrides.maxUsdTotal ?? null,
    maxTotalInputTokens: overrides.maxTotalInputTokens ?? 250_000,
    maxTotalOutputTokens: overrides.maxTotalOutputTokens ?? 50_000,
    // Measured against the byte upper bound, so about 37K typical English tokens; real use stays
    // under the 200K-token point where some providers switch to long-prompt prices.
    maxInputTokensPerRequest: overrides.maxInputTokensPerRequest ?? 131_072,
    maxOutputTokensPerRequest: overrides.maxOutputTokensPerRequest ?? 4_096,
    maxImagesPerRequest: overrides.maxImagesPerRequest ?? 4,
    maxRequestsPerMinute: overrides.maxRequestsPerMinute ?? 20,
    maxConcurrentRequests: overrides.maxConcurrentRequests ?? 2,
  };
}

function hashPrompt(request: ChatRequest): string {
  // Keep only an in-memory fingerprint for repeated-prompt detection.
  const input = JSON.stringify({ messages: request.messages, tools: request.tools ?? null });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

export class BudgetEngine {
  private readonly storage: StorageBackend;
  private readonly queue = new SerialQueue();
  private readonly recentCalls = new Map<string, RecentCallRecord[]>();
  private readonly rpmTimestamps = new Map<string, number[]>();

  constructor(storage: StorageBackend) {
    this.storage = storage;
  }

  private async loadAllowances(): Promise<Record<string, SiteAllowance>> {
    const data = await this.storage.getLocal<Record<string, unknown>>(ALLOWANCES_STORAGE_KEY);
    return (data[ALLOWANCES_STORAGE_KEY] as Record<string, SiteAllowance> | undefined) ?? {};
  }

  private async saveAllowances(allowances: Record<string, SiteAllowance>): Promise<void> {
    await this.storage.setLocal({ [ALLOWANCES_STORAGE_KEY]: allowances });
  }

  private async loadLeases(): Promise<Record<string, BudgetLease>> {
    const data = await this.storage.getLocal<Record<string, unknown>>(LEASES_STORAGE_KEY);
    return (data[LEASES_STORAGE_KEY] as Record<string, BudgetLease> | undefined) ?? {};
  }

  private async saveBudget(
    allowances: Record<string, SiteAllowance>,
    leases: Record<string, BudgetLease>,
  ): Promise<void> {
    await this.storage.setLocal({ [ALLOWANCES_STORAGE_KEY]: allowances, [LEASES_STORAGE_KEY]: leases });
  }

  private async saveLeases(leases: Record<string, BudgetLease>): Promise<void> {
    await this.storage.setLocal({ [LEASES_STORAGE_KEY]: leases });
  }

  private syncAllowanceDayAndLeases(
    allowance: SiteAllowance,
    leases: Record<string, BudgetLease>,
    now: number,
  ): { activeLeasesForOrigin: BudgetLease[]; reservedUsd: number; reservedIn: number; reservedOut: number } {
    const dayKey = getUtcDayKey(now);
    if (allowance.usage.dayKey !== dayKey) {
      allowance.usage.dayKey = dayKey;
      allowance.usage.spentUsdToday = 0;
    }

    if (allowance.status === 'active' && allowance.expiresAt !== null && now >= allowance.expiresAt) {
      allowance.status = 'paused';
    }

    for (const [id, lease] of Object.entries(leases)) {
      if (lease.expiresAt <= now) {
        delete leases[id];
      }
    }

    const activeLeasesForOrigin: BudgetLease[] = [];
    let reservedUsd = 0;
    let reservedIn = 0;
    let reservedOut = 0;
    for (const lease of Object.values(leases)) {
      if (lease.origin === allowance.origin) {
        activeLeasesForOrigin.push(lease);
        reservedUsd = roundUsd(reservedUsd + lease.reservedUsd);
        reservedIn += lease.reservedInputTokens;
        reservedOut += lease.reservedOutputTokens;
      }
    }

    allowance.usage.reservedUsdInFlight = reservedUsd;
    return { activeLeasesForOrigin, reservedUsd, reservedIn, reservedOut };
  }

  toSummary(allowance: SiteAllowance): AllowanceSummary {
    const remaining = roundUsd(
      Math.max(
        0,
        allowance.budget.maxUsdPerSession -
          allowance.usage.spentUsdSession -
          allowance.usage.reservedUsdInFlight,
      ),
    );
    return {
      connected: allowance.status === 'active',
      status: allowance.status,
      origin: allowance.origin,
      provider: allowance.selectedProvider,
      model: allowance.selectedModel,
      capabilities: [...allowance.capabilities],
      budget: {
        maxUsdPerSession: allowance.budget.maxUsdPerSession,
        maxUsdPerDay: allowance.budget.maxUsdPerDay,
        spentUsdSession: allowance.usage.spentUsdSession,
        spentUsdToday: allowance.usage.spentUsdToday,
        remainingUsdSession: remaining,
        maxTotalInputTokens: allowance.budget.maxTotalInputTokens,
        maxTotalOutputTokens: allowance.budget.maxTotalOutputTokens,
        usedInputTokens: allowance.usage.usedInputTokens,
        usedOutputTokens: allowance.usage.usedOutputTokens,
      },
      expiresAt: allowance.expiresAt,
    };
  }

  async getAllowance(origin: string, now = Date.now()): Promise<SiteAllowance | null> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const allowance = allowances[origin];
      if (!allowance) return null;
      const leases = await this.loadLeases();
      this.syncAllowanceDayAndLeases(allowance, leases, now);
      return allowance;
    });
  }

  async listAllowances(now = Date.now()): Promise<SiteAllowance[]> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const leases = await this.loadLeases();
      const list = Object.values(allowances);
      for (const a of list) {
        this.syncAllowanceDayAndLeases(a, leases, now);
      }
      return list.sort((a, b) => b.createdAt - a.createdAt);
    });
  }

  async upsertAllowance(allowance: SiteAllowance): Promise<SiteAllowance> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      allowances[allowance.origin] = allowance;
      await this.saveAllowances(allowances);
      // Reset loop history when user explicitly grants or renews an allowance
      this.recentCalls.delete(allowance.origin);
      return allowance;
    });
  }

  /**
   * Saves a newly approved allowance in place of the site's old one. Today's and lifetime spend carry
   * over from the stored record at save time, so spend that landed while the user was deciding counts.
   */
  async grantAllowance(allowance: SiteAllowance, now = Date.now()): Promise<SiteAllowance> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const previous = allowances[allowance.origin];
      if (previous) {
        const today = previous.usage.dayKey === getUtcDayKey(now);
        allowance.usage.spentUsdToday = today ? previous.usage.spentUsdToday : 0;
        allowance.usage.spentUsdTotal = previous.usage.spentUsdTotal;
        allowance.usage.requestCountTotal = previous.usage.requestCountTotal;
      }
      allowances[allowance.origin] = allowance;
      await this.saveAllowances(allowances);
      this.recentCalls.delete(allowance.origin);
      return allowance;
    });
  }

  revokeKey(keyId: string): Promise<string[]> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const revoked: string[] = [];
      for (const allowance of Object.values(allowances)) {
        if (allowance.selectedKeyId !== keyId || allowance.status === 'revoked') continue;
        allowance.status = 'revoked';
        revoked.push(allowance.origin);
      }
      if (revoked.length) await this.saveAllowances(allowances);
      return revoked;
    });
  }

  async setAllowanceStatus(
    origin: string,
    status: 'active' | 'paused' | 'revoked',
    now = Date.now(),
  ): Promise<SiteAllowance | null> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const allowance = allowances[origin];
      if (!allowance) return null;
      // An expired approval stays paused; only a new approval from the site can extend it.
      if (status === 'active' && allowance.expiresAt !== null && now >= allowance.expiresAt) {
        throw new MinnowError('NOT_CONNECTED', 'This approval has expired. Reconnect from the site to continue.');
      }
      allowance.status = status;
      if (status === 'active') {
        this.recentCalls.delete(origin);
      }
      await this.saveAllowances(allowances);
      return allowance;
    });
  }

  async updateAllowance(
    origin: string,
    patch: { budget: Partial<BudgetLimits>; expectedGrantId?: string },
  ): Promise<SiteAllowance | null> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const allowance = allowances[origin];
      if (!allowance) return null;

      if (patch.expectedGrantId !== undefined && (
        allowance.id !== patch.expectedGrantId || allowance.status !== 'active' ||
        (allowance.expiresAt !== null && allowance.expiresAt <= Date.now())
      )) return null;

      allowance.budget = { ...allowance.budget, ...patch.budget };
      if (allowance.budget.maxUsdPerDay < allowance.budget.maxUsdPerSession) {
        allowance.budget.maxUsdPerDay = allowance.budget.maxUsdPerSession;
      }

      await this.saveAllowances(allowances);
      return allowance;
    });
  }

  async removeAllowance(origin: string): Promise<void> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      delete allowances[origin];
      const leases = await this.loadLeases();
      for (const [id, lease] of Object.entries(leases)) {
        if (lease.origin === origin) delete leases[id];
      }
      await this.saveBudget(allowances, leases);
      this.recentCalls.delete(origin);
      this.rpmTimestamps.delete(origin);
    });
  }

  private async loadBlockedSites(): Promise<string[]> {
    const data = await this.storage.getLocal<Record<string, unknown>>(BLOCKED_SITES_STORAGE_KEY);
    return (data[BLOCKED_SITES_STORAGE_KEY] as string[] | undefined) ?? [];
  }

  async isSiteBlocked(origin: string): Promise<boolean> {
    return (await this.loadBlockedSites()).includes(origin);
  }

  async blockSite(origin: string): Promise<void> {
    await this.queue.run(async () => {
      const blocked = new Set(await this.loadBlockedSites());
      blocked.add(origin);
      await this.storage.setLocal({ [BLOCKED_SITES_STORAGE_KEY]: [...blocked] });
    });
  }

  async reserve(params: ReserveParams): Promise<BudgetReservation> {
    return this.queue.run(async () => {
      const allowances = await this.loadAllowances();
      const now = params.now ?? Date.now();
      const allowance = allowances[params.origin];

      if (!allowance || allowance.status === 'revoked') {
        throw new MinnowError('NOT_CONNECTED', 'Site is not connected to Minnow.');
      }
      if (allowance.status === 'paused') {
        throw new MinnowError(
          'NOT_CONNECTED',
          'Access for this site is currently paused in Minnow.',
          { status: 'paused' },
        );
      }
      if (allowance.expiresAt !== null && now >= allowance.expiresAt) {
        allowance.status = 'paused';
        await this.saveAllowances(allowances);
        throw new MinnowError('NOT_CONNECTED', 'Site session allowance has expired.', {
          expired: true,
        });
      }

      const expected = params.expectedGrant;
      if (expected && (expected.id !== allowance.id ||
          expected.selectedKeyId !== allowance.selectedKeyId ||
          expected.selectedModel !== allowance.selectedModel ||
          expected.approvalMode !== allowance.approvalMode)) {
        throw new MinnowError('NOT_CONNECTED', 'Approval changed. Request access again.');
      }

      if (!allowance.capabilities.includes(params.capability)) {
        throw new MinnowError(
          'CAPABILITY_NOT_ALLOWED',
          `Capability "${params.capability}" is not approved for this site.`,
        );
      }

      const leases = await this.loadLeases();
      const { activeLeasesForOrigin, reservedUsd, reservedIn, reservedOut } =
        this.syncAllowanceDayAndLeases(allowance, leases, now);

      // Reserve the upper bound, not the typical estimate, so the caps hold for any text.
      const { maxTokens: estimatedInputTokens, imageCount } = estimateInputTokens(params.request);
      if (imageCount > allowance.budget.maxImagesPerRequest) {
        throw new MinnowError(
          'INVALID_REQUEST',
          `Request contains ${imageCount} images, exceeding the per-request limit of ${allowance.budget.maxImagesPerRequest}.`,
        );
      }
      if (estimatedInputTokens > allowance.budget.maxInputTokensPerRequest) {
        throw new MinnowError(
          'TOKEN_LIMIT_EXCEEDED',
          `Input (up to ${estimatedInputTokens} tokens) exceeds the per-request limit (${allowance.budget.maxInputTokensPerRequest}).`,
        );
      }

      const projectedInputTotal = allowance.usage.usedInputTokens + reservedIn + estimatedInputTokens;
      if (projectedInputTotal > allowance.budget.maxTotalInputTokens) {
        throw new MinnowError(
          'TOKEN_LIMIT_EXCEEDED',
          `Input token cap exceeded (${allowance.usage.usedInputTokens} / ${allowance.budget.maxTotalInputTokens}).`,
          {
            usedInputTokens: allowance.usage.usedInputTokens,
            maxTotalInputTokens: allowance.budget.maxTotalInputTokens,
          },
        );
      }

      const remainingOutputTokens =
        allowance.budget.maxTotalOutputTokens - (allowance.usage.usedOutputTokens + reservedOut);
      if (remainingOutputTokens <= 0) {
        throw new MinnowError(
          'TOKEN_LIMIT_EXCEEDED',
          `Output token cap exceeded (${allowance.usage.usedOutputTokens} / ${allowance.budget.maxTotalOutputTokens}).`,
          {
            usedOutputTokens: allowance.usage.usedOutputTokens,
            maxTotalOutputTokens: allowance.budget.maxTotalOutputTokens,
          },
        );
      }

      const requestedOutput = params.request.maxTokens ?? allowance.budget.maxOutputTokensPerRequest;
      const clampedMaxOutputTokens = Math.max(
        1,
        Math.min(requestedOutput, allowance.budget.maxOutputTokensPerRequest, remainingOutputTokens),
      );

      const estimatedCost = estimateMaxCostUsd(
        params.resolvedProvider,
        params.resolvedModel,
        estimatedInputTokens,
        clampedMaxOutputTokens,
      );

      const spendCaps = [
        { scope: 'session', label: 'Session', max: allowance.budget.maxUsdPerSession, spent: allowance.usage.spentUsdSession },
        { scope: 'day', label: 'Daily', max: allowance.budget.maxUsdPerDay, spent: allowance.usage.spentUsdToday },
        { scope: 'total', label: 'Lifetime', max: allowance.budget.maxUsdTotal, spent: allowance.usage.spentUsdTotal },
      ];
      for (const { scope, label, max, spent } of spendCaps) {
        if (max === null || roundUsd(spent + reservedUsd + estimatedCost) <= max) continue;
        throw new MinnowError('BUDGET_EXCEEDED', `${label} spend cap ($${max.toFixed(2)}) reached.`, {
          remainingUsd: roundUsd(Math.max(0, max - spent - reservedUsd)),
          scope,
        });
      }

      const promptHash = hashPrompt(params.request);
      const history = (this.recentCalls.get(params.origin) ?? []).filter(
        (entry) => now - entry.timestamp < LOOP_WINDOW_MS,
      );
      const identicalCount = history.filter((entry) => entry.promptHash === promptHash).length;

      if (identicalCount >= LOOP_MAX_IDENTICAL_PROMPTS || history.length >= LOOP_MAX_RAPID_REQUESTS) {
        allowance.status = 'paused';
        await this.saveBudget(allowances, leases);
        throw new MinnowError(
          'LOOP_DETECTED',
          'Runaway request loop detected. Minnow automatically paused this site to protect your budget.',
          { identicalCount: identicalCount + 1, rapidCount: history.length + 1 },
        );
      }

      if (activeLeasesForOrigin.length >= allowance.budget.maxConcurrentRequests) {
        throw new MinnowError(
          'RATE_LIMITED',
          `Too many concurrent requests (max ${allowance.budget.maxConcurrentRequests}).`,
        );
      }

      const rpmHistory = (this.rpmTimestamps.get(params.origin) ?? []).filter(
        (ts) => now - ts < 60_000,
      );
      if (rpmHistory.length >= allowance.budget.maxRequestsPerMinute) {
        throw new MinnowError(
          'RATE_LIMITED',
          `Rate limit reached (${allowance.budget.maxRequestsPerMinute} requests/minute).`,
        );
      }

      history.push({ timestamp: now, promptHash });
      this.recentCalls.set(params.origin, history);

      rpmHistory.push(now);
      this.rpmTimestamps.set(params.origin, rpmHistory);

      const leaseId = randomId('lease');
      leases[leaseId] = {
        leaseId,
        origin: params.origin,
        reservedUsd: estimatedCost,
        reservedInputTokens: estimatedInputTokens,
        reservedOutputTokens: clampedMaxOutputTokens,
        createdAt: now,
        expiresAt: now + DEFAULT_LEASE_TTL_MS,
      };
      allowance.usage.reservedUsdInFlight = roundUsd(reservedUsd + estimatedCost);

      await this.saveBudget(allowances, leases);

      return {
        leaseId,
        origin: params.origin,
        reservedUsd: estimatedCost,
        estimatedInputTokens,
        clampedMaxOutputTokens,
      };
    });
  }

  /** Charges a finished request. Usage is charged to the site even if its lease has already expired. */
  async reconcile(
    { leaseId, origin }: { leaseId: string; origin: string },
    actualUsage: UsageInfo,
    now = Date.now(),
  ): Promise<SiteAllowance | null> {
    return this.queue.run(async () => {
      const leases = await this.loadLeases();
      delete leases[leaseId];

      const allowances = await this.loadAllowances();
      const allowance = allowances[origin];
      if (!allowance) {
        await this.saveLeases(leases);
        return null;
      }

      this.syncAllowanceDayAndLeases(allowance, leases, now);

      const actualCost = Math.max(0, actualUsage.estimatedCostUsd);
      allowance.usage.spentUsdSession = roundUsd(allowance.usage.spentUsdSession + actualCost);
      allowance.usage.spentUsdToday = roundUsd(allowance.usage.spentUsdToday + actualCost);
      allowance.usage.spentUsdTotal = roundUsd(allowance.usage.spentUsdTotal + actualCost);
      allowance.usage.usedInputTokens += Math.max(0, Math.floor(actualUsage.inputTokens));
      allowance.usage.usedOutputTokens += Math.max(0, Math.floor(actualUsage.outputTokens));
      allowance.usage.requestCountTotal += 1;

      await this.saveBudget(allowances, leases);
      return allowance;
    });
  }

  async release(leaseId: string, now = Date.now()): Promise<SiteAllowance | null> {
    return this.queue.run(async () => {
      const leases = await this.loadLeases();
      const lease = leases[leaseId];
      if (!lease) return null;
      delete leases[leaseId];

      const allowances = await this.loadAllowances();
      const allowance = allowances[lease.origin];
      if (allowance) {
        this.syncAllowanceDayAndLeases(allowance, leases, now);
      }
      await this.saveBudget(allowances, leases);
      return allowance ?? null;
    });
  }
}
