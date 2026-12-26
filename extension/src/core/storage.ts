export interface StorageBackend {
  getLocal<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T>;
  setLocal(items: Record<string, unknown>): Promise<void>;
  removeLocal(keys: string | string[]): Promise<void>;
  getSession<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T>;
  setSession(items: Record<string, unknown>): Promise<void>;
  removeSession(keys: string | string[]): Promise<void>;
}

export class ChromeStorageBackend implements StorageBackend {
  private readonly localReady = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

  async getLocal<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T> {
    await this.localReady;
    return (await chrome.storage.local.get(keys ?? null)) as T;
  }

  async setLocal(items: Record<string, unknown>): Promise<void> {
    await this.localReady;
    await chrome.storage.local.set(items);
  }

  async removeLocal(keys: string | string[]): Promise<void> {
    await this.localReady;
    await chrome.storage.local.remove(keys);
  }

  async getSession<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T> {
    return (await chrome.storage.session.get(keys ?? null)) as T;
  }

  async setSession(items: Record<string, unknown>): Promise<void> {
    await chrome.storage.session.set(items);
  }

  async removeSession(keys: string | string[]): Promise<void> {
    await chrome.storage.session.remove(keys);
  }
}

/**
 * Deterministic in-memory storage adapter for unit tests.
 */
export class MemoryStorageBackend implements StorageBackend {
  readonly local = new Map<string, unknown>();
  readonly session = new Map<string, unknown>();

  private readMap<T extends Record<string, unknown>>(
    store: Map<string, unknown>,
    keys?: string | string[] | null,
  ): T {
    const result: Record<string, unknown> = {};
    if (keys === undefined || keys === null) {
      for (const [k, v] of store.entries()) {
        result[k] = structuredClone(v);
      }
      return result as T;
    }
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      if (store.has(k)) {
        result[k] = structuredClone(store.get(k));
      }
    }
    return result as T;
  }

  async getLocal<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T> {
    return this.readMap<T>(this.local, keys);
  }

  async setLocal(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) {
      this.local.set(k, structuredClone(v));
    }
  }

  async removeLocal(keys: string | string[]): Promise<void> {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      this.local.delete(k);
    }
  }

  async getSession<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | null,
  ): Promise<T> {
    return this.readMap<T>(this.session, keys);
  }

  async setSession(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) {
      this.session.set(k, structuredClone(v));
    }
  }

  async removeSession(keys: string | string[]): Promise<void> {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      this.session.delete(k);
    }
  }
}
