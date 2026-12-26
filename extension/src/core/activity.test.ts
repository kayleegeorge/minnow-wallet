import { describe, expect, it, vi } from 'vitest';
import { ActivityLog } from './activity.js';
import { MemoryStorageBackend } from './storage.js';

const base = {
  timestamp: 1,
  origin: 'https://app.example',
  provider: 'openrouter' as const,
  model: 'm',
  inputTokens: 0,
  outputTokens: 0,
  estimatedCostUsd: 0,
  costSource: 'estimated' as const,
  latencyMs: 1,
  status: 'error' as const,
  errorCode: 'PROVIDER_ERROR' as const,
};

describe('ActivityLog', () => {
  it('shows a failure reason in the wallet but never writes it to disk', async () => {
    const storage = new MemoryStorageBackend();
    const log = new ActivityLog(storage);
    await log.record({ ...base, errorMessage: 'Model not found (404): private provider diagnostic' });

    expect((await log.list())[0]?.errorMessage).toContain('Model not found');
    expect(JSON.stringify(await storage.getLocal())).not.toContain('private provider diagnostic');

    // A browser restart clears session storage: the entry stays, without its reason.
    await storage.removeSession('minnow_activity_errors_v1');
    const [entry] = await log.list();
    expect(entry?.status).toBe('error');
    expect(entry?.errorMessage).toBeUndefined();
  });

  it('preserves concurrent entries and clears their reasons on lock', async () => {
    const storage = new MemoryStorageBackend();
    await storage.setSession({ unrelated: true });
    const log = new ActivityLog(storage);
    const [first, second, beforeLock, , afterLock] = await Promise.all([
      log.record({ ...base, errorMessage: 'first' }),
      log.record({ ...base, errorMessage: 'second' }),
      log.list(),
      log.clearReasons(),
      log.list(),
    ]);

    expect(beforeLock).toEqual([second, first]);
    expect(afterLock).toEqual([{ ...base, id: second.id }, { ...base, id: first.id }]);
    expect(await storage.getSession()).toEqual({ unrelated: true });
  });

  it('clears pending entries in order and preserves later writes', async () => {
    const storage = new MemoryStorageBackend();
    const log = new ActivityLog(storage);
    const [, , latest] = await Promise.all([
      log.record({ ...base, errorMessage: 'old diagnostic' }),
      log.clear(),
      log.record({ ...base, errorMessage: 'new diagnostic' }),
    ]);
    expect(await log.list()).toEqual([latest]);
    expect(JSON.stringify(await storage.getSession())).not.toContain('old diagnostic');
  });

  it('reports failed writes without blocking subsequent activity', async () => {
    const storage = new MemoryStorageBackend();
    const log = new ActivityLog(storage);
    vi.spyOn(storage, 'setLocal').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(log.record(base)).rejects.toThrow('storage unavailable');
    const next = await log.record(base);
    expect(await log.list()).toEqual([next]);
  });
});
