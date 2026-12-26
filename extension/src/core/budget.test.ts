import { describe, expect, it } from 'vitest';
import type { SiteAllowance } from '@minnow/protocol';
import { MemoryStorageBackend } from './storage.js';
import { BudgetEngine, createDefaultBudget, getUtcDayKey } from './budget.js';

function makeAllowance(overrides: Partial<SiteAllowance> = {}): SiteAllowance {
  const now = Date.now();
  return {
    id: 'alw_test',
    origin: 'https://game.example.com',
    appName: 'Pixel Quest',
    createdAt: now,
    expiresAt: now + 3_600_000,
    status: 'active',
    approvalMode: 'auto_within_budget',
    capabilities: ['chat', 'chat.stream', 'tools'],
    selectedKeyId: 'key_1',
    selectedProvider: 'anthropic',
    selectedModel: 'claude-sonnet-4-5',
    modelPolicy: {
      allowedModels: ['claude-sonnet-4-5'],
    },
    budget: createDefaultBudget(),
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
    ...overrides,
  };
}

describe('BudgetEngine', () => {
  it('revokes only the sites attached to a removed key, including paused sites', async () => {
    const engine = new BudgetEngine(new MemoryStorageBackend());
    const active = makeAllowance();
    const paused = makeAllowance({ origin: 'https://paused.example', status: 'paused' });
    const other = makeAllowance({ origin: 'https://other.example', selectedKeyId: 'key_2' });
    for (const grant of [active, paused, other]) await engine.upsertAllowance(grant);
    expect(await engine.revokeKey(active.selectedKeyId)).toEqual([active.origin, paused.origin]);
    expect((await engine.getAllowance(paused.origin))?.status).toBe('revoked');
    expect((await engine.getAllowance(other.origin))?.status).toBe('active');
  });

  it('applies a budget decision only to its original active grant', async () => {
    const engine = new BudgetEngine(new MemoryStorageBackend());
    const grant = makeAllowance();
    await engine.upsertAllowance(grant);
    const patch = { expectedGrantId: grant.id, budget: { maxUsdPerSession: 2 } };
    await engine.setAllowanceStatus(grant.origin, 'paused');
    expect(await engine.updateAllowance(grant.origin, patch)).toBeNull();
    await engine.upsertAllowance({ ...grant, id: 'renewed' });
    expect(await engine.updateAllowance(grant.origin, patch)).toBeNull();
    expect((await engine.getAllowance(grant.origin))?.budget).toEqual(grant.budget);
  });

  it('requires fresh authorization when consent changes during preparation', async () => {
    const engine = new BudgetEngine(new MemoryStorageBackend());
    const grant = makeAllowance();
    await engine.upsertAllowance(grant);
    await engine.upsertAllowance({ ...grant, approvalMode: 'per_request' });
    await expect(engine.reserve({
      expectedGrant: grant, origin: grant.origin, capability: 'chat',
      resolvedProvider: grant.selectedProvider, resolvedModel: grant.selectedModel,
      request: { messages: [{ role: 'user', content: 'Hello' }] },
    })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('prevents 10 concurrent parallel calls from bypassing a $0.25 session cap', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);

    // At $15 per million output tokens, four 4,000-token holds fit under $0.25.
    await engine.upsertAllowance(
      makeAllowance({
        budget: createDefaultBudget({
          maxUsdPerSession: 0.25,
          maxUsdPerDay: 1.0,
          maxConcurrentRequests: 20,
          maxRequestsPerMinute: 60,
        }),
      }),
    );

    const calls = Array.from({ length: 10 }, (_, idx) =>
      engine.reserve({
        origin: 'https://game.example.com',
        request: {
          messages: [{ role: 'user', content: `Unique parallel prompt #${idx}` }],
          maxTokens: 4000,
        },
        capability: 'chat',
        resolvedProvider: 'anthropic',
        resolvedModel: 'claude-sonnet-4-5',
      }),
    );

    const results = await Promise.allSettled(calls);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled.length).toBe(4);
    expect(rejected.length).toBe(6);

    const totalReserved = fulfilled.reduce((sum, r) => sum + r.value.reservedUsd, 0);
    expect(totalReserved).toBeLessThanOrEqual(0.25);

    const allowance = await engine.getAllowance('https://game.example.com');
    expect(allowance!.usage.reservedUsdInFlight).toBeLessThanOrEqual(0.25);

    for (const rej of rejected) {
      expect((rej.reason as { code?: string }).code).toBe('BUDGET_EXCEEDED');
    }
  });

  it('reconciles actual usage and refunds unused pre-flight hold', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);

    await engine.upsertAllowance(makeAllowance());

    const res = await engine.reserve({
      origin: 'https://game.example.com',
      request: {
        messages: [{ role: 'user', content: 'Hello!' }],
        maxTokens: 4000,
      },
      capability: 'chat',
      resolvedProvider: 'anthropic',
      resolvedModel: 'claude-sonnet-4-5',
    });

    expect(res.reservedUsd).toBeGreaterThan(0.05);

    const restarted = new BudgetEngine(storage);
    expect((await restarted.getAllowance(res.origin))?.usage.reservedUsdInFlight).toBe(res.reservedUsd);
    const after = await restarted.reconcile(res, {
      inputTokens: 100,
      outputTokens: 20,
      estimatedCostUsd: 0.0006,
      costSource: 'estimated',
    });

    expect(after).not.toBeNull();
    expect(after!.usage.reservedUsdInFlight).toBe(0);
    expect(after!.usage.spentUsdSession).toBe(0.0006);
    expect(after!.usage.usedInputTokens).toBe(100);
    expect(after!.usage.usedOutputTokens).toBe(20);
    expect(after!.usage.requestCountTotal).toBe(1);
    expect((await new BudgetEngine(storage).getAllowance(res.origin))?.usage).toEqual(after!.usage);
  });

  it('still charges a request whose lease expired while it ran', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);
    await engine.upsertAllowance(makeAllowance());
    const start = Date.now();
    const request = { messages: [{ role: 'user' as const, content: 'Hello!' }], maxTokens: 100 };
    const reserveAt = (now: number) => engine.reserve({
      origin: 'https://game.example.com', request, capability: 'chat',
      resolvedProvider: 'anthropic', resolvedModel: 'claude-sonnet-4-5', now,
    });
    const res = await reserveAt(start);
    await engine.release((await reserveAt(start + 20 * 60_000)).leaseId, start + 20 * 60_000);
    const after = await engine.reconcile(res, {
      inputTokens: 100, outputTokens: 20, estimatedCostUsd: 0.01, costSource: 'estimated',
    }, start + 20 * 60_000);
    expect(after?.usage).toMatchObject({ spentUsdSession: 0.01, usedOutputTokens: 20, requestCountTotal: 1 });
  });

  it('keeps spend that landed while a new grant was being approved', async () => {
    const engine = new BudgetEngine(new MemoryStorageBackend());
    const grant = makeAllowance();
    await engine.upsertAllowance(grant);
    const res = await engine.reserve({
      origin: grant.origin, capability: 'chat', resolvedProvider: 'anthropic', resolvedModel: grant.selectedModel,
      request: { messages: [{ role: 'user', content: 'Hello' }], maxTokens: 100 },
    });
    const fresh = structuredClone(grant);
    fresh.id = 'renewed';
    await engine.reconcile(res, { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0.2, costSource: 'estimated' });
    const saved = await engine.grantAllowance(fresh);
    expect(saved.usage).toMatchObject({ spentUsdToday: 0.2, spentUsdTotal: 0.2, requestCountTotal: 1, spentUsdSession: 0 });
  });

  it('refuses to resume an approval that has expired', async () => {
    const engine = new BudgetEngine(new MemoryStorageBackend());
    const grant = makeAllowance({ expiresAt: Date.now() - 1000 });
    await engine.upsertAllowance(grant);
    await expect(engine.setAllowanceStatus(grant.origin, 'active')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect((await engine.getAllowance(grant.origin))?.status).toBe('paused');
  });

  it('releases full reservation on failure/abort', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);
    await engine.upsertAllowance(makeAllowance());

    const res = await engine.reserve({
      origin: 'https://game.example.com',
      request: { messages: [{ role: 'user', content: 'Cancel me' }], maxTokens: 2000 },
      capability: 'chat',
      resolvedProvider: 'anthropic',
      resolvedModel: 'claude-sonnet-4-5',
    });
    expect(res.reservedUsd).toBeGreaterThan(0);

    const after = await engine.release(res.leaseId);
    expect(after!.usage.reservedUsdInFlight).toBe(0);
    expect(after!.usage.spentUsdSession).toBe(0);
  });

  it('marks expired session allowances as disconnected in getAllowance/toSummary', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);
    const now = Date.now();
    await engine.upsertAllowance(
      makeAllowance({
        expiresAt: now - 1000, // already expired
      }),
    );
    const alw = await engine.getAllowance('https://game.example.com', now);
    expect(alw?.status).toBe('paused');
    expect(engine.toSummary(alw!).connected).toBe(false);
  });

  it('enforces exact token caps independently of USD caps (even for free local Ollama)', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);

    await engine.upsertAllowance(
      makeAllowance({
        selectedProvider: 'ollama',
        selectedModel: 'llama3.2',
        budget: createDefaultBudget({
          maxTotalInputTokens: 500,
          maxTotalOutputTokens: 200,
        }),
      }),
    );

    const res = await engine.reserve({
      origin: 'https://game.example.com',
      request: { messages: [{ role: 'user', content: 'Short prompt' }], maxTokens: 100 },
      capability: 'chat',
      resolvedProvider: 'ollama',
      resolvedModel: 'llama3.2',
    });
    expect(res.reservedUsd).toBe(0);

    await engine.reconcile(res, {
      inputTokens: 495,
      outputTokens: 50,
      estimatedCostUsd: 0,
      costSource: 'local_free',
    });

    await expect(
      engine.reserve({
        origin: 'https://game.example.com',
        request: {
          messages: [{ role: 'user', content: 'This prompt will definitely push input tokens over 500' }],
          maxTokens: 50,
        },
        capability: 'chat',
        resolvedProvider: 'ollama',
        resolvedModel: 'llama3.2',
      }),
    ).rejects.toMatchObject({ code: 'TOKEN_LIMIT_EXCEEDED' });
  });

  it('trips runaway-loop circuit breaker on >5 identical prompts in 5 seconds and auto-pauses site', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);

    await engine.upsertAllowance(
      makeAllowance({
        budget: createDefaultBudget({
          maxUsdPerSession: 5.0,
          maxUsdPerDay: 10.0,
          maxRequestsPerMinute: 60,
          maxConcurrentRequests: 10,
        }),
      }),
    );

    const baseTime = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) {
      const r = await engine.reserve({
        origin: 'https://game.example.com',
        request: { messages: [{ role: 'user', content: 'stuck useEffect prompt' }], maxTokens: 50 },
        capability: 'chat',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4o-mini',
        now: baseTime + i * 200,
      });
      await engine.release(r.leaseId, baseTime + i * 200 + 50);
    }

    await expect(
      engine.reserve({
        origin: 'https://game.example.com',
        request: { messages: [{ role: 'user', content: 'stuck useEffect prompt' }], maxTokens: 50 },
        capability: 'chat',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4o-mini',
        now: baseTime + 1200,
      }),
    ).rejects.toMatchObject({ code: 'LOOP_DETECTED' });

    const allowance = await engine.getAllowance('https://game.example.com');
    expect(allowance!.status).toBe('paused');
  });

  it('trips runaway-loop circuit breaker on >8 rapid distinct requests in 5 seconds', async () => {
    const storage = new MemoryStorageBackend();
    const engine = new BudgetEngine(storage);

    await engine.upsertAllowance(
      makeAllowance({
        budget: createDefaultBudget({
          maxUsdPerSession: 5.0,
          maxUsdPerDay: 10.0,
          maxRequestsPerMinute: 60,
          maxConcurrentRequests: 10,
        }),
      }),
    );

    const baseTime = 1_700_000_000_000;
    for (let i = 0; i < 8; i++) {
      const r = await engine.reserve({
        origin: 'https://game.example.com',
        request: { messages: [{ role: 'user', content: `rapid distinct ${i}` }], maxTokens: 50 },
        capability: 'chat',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4o-mini',
        now: baseTime + i * 100,
      });
      await engine.release(r.leaseId, baseTime + i * 100 + 20);
    }

    await expect(
      engine.reserve({
        origin: 'https://game.example.com',
        request: { messages: [{ role: 'user', content: 'rapid distinct 9' }], maxTokens: 50 },
        capability: 'chat',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4o-mini',
        now: baseTime + 900,
      }),
    ).rejects.toMatchObject({ code: 'LOOP_DETECTED' });

    const allowance = await engine.getAllowance('https://game.example.com');
    expect(allowance!.status).toBe('paused');
  });
});
