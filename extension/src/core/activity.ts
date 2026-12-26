import { SerialQueue } from './serialQueue.js';
import type { ActivityEntry } from '@minnow/protocol';
import type { StorageBackend } from './storage.js';
import { randomId } from '../shared/ids.js';

const ACTIVITY_STORAGE_KEY = 'minnow_activity_v1';
const MAX_ACTIVITY_ENTRIES = 200;
const ERROR_REASONS_KEY = 'minnow_activity_errors_v1';

export class ActivityLog {
  private readonly queue = new SerialQueue();

  constructor(private readonly storage: StorageBackend) {}

  record(entry: Omit<ActivityEntry, 'id'>): Promise<ActivityEntry> {
    return this.queue.run(() => this.append(entry));
  }

  private async append(entry: Omit<ActivityEntry, 'id'>): Promise<ActivityEntry> {
    // Provider diagnostics belong only in session storage until lock or browser close.
    const { errorMessage, ...persisted } = entry;
    const full: ActivityEntry = {
      ...persisted,
      id: randomId('act'),
    };
    const existing = await this.readPersisted();
    const updated = [full, ...existing].slice(0, MAX_ACTIVITY_ENTRIES);
    await this.storage.setLocal({ [ACTIVITY_STORAGE_KEY]: updated });
    if (errorMessage) {
      const reasons = await this.readReasons();
      const kept = new Set(updated.map((e) => e.id));
      const next: Record<string, string> = { [full.id]: errorMessage };
      for (const [id, reason] of Object.entries(reasons)) if (kept.has(id)) next[id] = reason;
      await this.storage.setSession({ [ERROR_REASONS_KEY]: next });
    }
    return errorMessage ? { ...full, errorMessage } : full;
  }

  list(limit = 50): Promise<ActivityEntry[]> {
    return this.queue.run(async () => {
      const entries = (await this.readPersisted()).slice(0, limit);
      const reasons = await this.readReasons();
      return entries.map((e) => (reasons[e.id] ? { ...e, errorMessage: reasons[e.id] } : e));
    });
  }

  private async readPersisted(): Promise<ActivityEntry[]> {
    const data = await this.storage.getLocal<Record<string, unknown>>(ACTIVITY_STORAGE_KEY);
    return (data[ACTIVITY_STORAGE_KEY] as ActivityEntry[] | undefined) ?? [];
  }

  private async readReasons(): Promise<Record<string, string>> {
    const data = await this.storage.getSession<Record<string, unknown>>(ERROR_REASONS_KEY);
    return (data[ERROR_REASONS_KEY] as Record<string, string> | undefined) ?? {};
  }

  clearReasons(): Promise<void> {
    return this.queue.run(() => this.storage.removeSession(ERROR_REASONS_KEY));
  }

  clear(): Promise<void> {
    return this.queue.run(async () => {
      await this.storage.removeSession(ERROR_REASONS_KEY);
      await this.storage.removeLocal(ACTIVITY_STORAGE_KEY);
    });
  }
}
