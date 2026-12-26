import {
  MINNOW_ANNOUNCE_EVENT,
  MINNOW_ERROR_CODES,
  MINNOW_REQUEST_EVENT,
  MinnowError,
} from '@minnow/protocol';
import type {
  AllowanceSummary,
  AllowanceUpdateOptions,
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ConnectOptions,
  MinnowErrorCode,
  MinnowProviderInfo,
  MinnowWindowProvider,
} from '@minnow/protocol';

export * from '@minnow/protocol';

export interface DiscoveredProvider {
  info: MinnowProviderInfo;
  provider: MinnowWindowProvider;
}

const VALID_ERROR_CODES = new Set<string>(MINNOW_ERROR_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isMinnowErrorCode(value: unknown): value is MinnowErrorCode {
  return typeof value === 'string' && VALID_ERROR_CODES.has(value as MinnowErrorCode);
}

function isMinnowProvider(value: unknown): value is MinnowWindowProvider {
  return isRecord(value) && value.isMinnow === true;
}

function isProviderInfo(value: unknown): value is MinnowProviderInfo {
  return (
    isRecord(value) &&
    typeof value.rdns === 'string' &&
    value.rdns.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.version === 'string' &&
    typeof value.icon === 'string'
  );
}

/**
 * Normalizes plain `{ code, message, details }` error objects (e.g. from cross-context
 * provider calls) and native errors into proper `MinnowError` instances.
 */
export function normalizeMinnowError(err: unknown): MinnowError {
  if (err instanceof MinnowError) {
    return err;
  }

  if (isRecord(err)) {
    if (isMinnowErrorCode(err.code)) {
      const message =
        typeof err.message === 'string' && err.message.length > 0 ? err.message : err.code;
      const details = isRecord(err.details) ? err.details : undefined;
      return new MinnowError(err.code, message, details);
    }

    if (err.name === 'AbortError') {
      const message =
        typeof err.message === 'string' && err.message.length > 0
          ? err.message
          : 'Request was aborted.';
      return new MinnowError('ABORTED', message);
    }

    if (typeof err.message === 'string' && err.message.length > 0) {
      return new MinnowError('PROVIDER_ERROR', err.message);
    }
  }

  if (typeof err === 'string' && err.length > 0) {
    return new MinnowError('PROVIDER_ERROR', err);
  }

  return new MinnowError('PROVIDER_ERROR', 'An unknown provider error occurred.');
}

const FALLBACK_PROVIDER_RDNS = 'io.github.kayleegeorge.minnow';

/**
 * Discovers installed Minnow wallet providers using EIP-6963-style announcement events,
 * with a fallback check for `window.minnow`. Safe in SSR / non-browser environments.
 */
export function discoverMinnowProviders(timeoutMs = 150): Promise<DiscoveredProvider[]> {
  if (typeof window === 'undefined') {
    return Promise.resolve([]);
  }

  const maxWaitMs = Math.max(0, timeoutMs);
  const shortWindowMs = Math.min(maxWaitMs, 50);

  return new Promise<DiscoveredProvider[]>((resolve) => {
    const discovered: DiscoveredProvider[] = [];
    const seenRdns = new Set<string>();
    const seenProviders = new Set<MinnowWindowProvider>();

    let finished = false;
    let mainTimer: ReturnType<typeof setTimeout> | undefined;
    let shortTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + maxWaitMs;

    const addProvider = (info: MinnowProviderInfo, provider: MinnowWindowProvider): boolean => {
      if (seenRdns.has(info.rdns) || seenProviders.has(provider)) {
        return false;
      }
      seenRdns.add(info.rdns);
      seenProviders.add(provider);
      discovered.push({ info, provider });
      return true;
    };

    const finish = (): void => {
      if (finished) return;
      finished = true;

      if (mainTimer !== undefined) {
        clearTimeout(mainTimer);
        mainTimer = undefined;
      }
      if (shortTimer !== undefined) {
        clearTimeout(shortTimer);
        shortTimer = undefined;
      }

      window.removeEventListener(MINNOW_ANNOUNCE_EVENT, onAnnounce);

      const fallback = (window as unknown as { minnow?: unknown }).minnow;
      if (isMinnowProvider(fallback)) {
        const version = typeof fallback.version === 'string' ? fallback.version : '0.1.0';
        addProvider(
          {
            rdns: FALLBACK_PROVIDER_RDNS,
            name: 'Minnow',
            version,
            icon: '',
          },
          fallback,
        );
      }

      resolve(discovered);
    };

    const onAnnounce = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isRecord(detail)) return;
      const { info, provider } = detail;
      if (!isProviderInfo(info) || !isMinnowProvider(provider)) return;

      const added = addProvider(info, provider);
      if (added && shortTimer === undefined && !finished) {
        const remainingMs = Math.max(0, deadline - Date.now());
        const delay = Math.min(shortWindowMs, remainingMs);
        if (delay === 0) {
          finish();
        } else {
          shortTimer = setTimeout(finish, delay);
        }
      }
    };

    window.addEventListener(MINNOW_ANNOUNCE_EVENT, onAnnounce);
    window.dispatchEvent(new Event(MINNOW_REQUEST_EVENT));

    if (!finished) {
      if (maxWaitMs === 0) {
        finish();
      } else {
        mainTimer = setTimeout(finish, maxWaitMs);
      }
    }
  });
}

/**
 * Detects the first available Minnow wallet provider and returns a `MinnowClient`,
 * or `null` if no provider is installed.
 */
export async function detectMinnow(options?: {
  timeoutMs?: number;
}): Promise<MinnowClient | null> {
  const providers = await discoverMinnowProviders(options?.timeoutMs);
  const first = providers[0];
  if (!first) {
    return null;
  }
  return new MinnowClient(first.provider, first.info);
}

function createAbortError(signal?: AbortSignal): MinnowError {
  const reason = signal?.reason;
  if (reason instanceof MinnowError) {
    return reason;
  }
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : typeof reason === 'string' && reason
        ? reason
        : 'Request was aborted.';
  return new MinnowError('ABORTED', message);
}

async function normalized<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    throw normalizeMinnowError(err);
  }
}

/** Rejects with an ABORTED error as soon as `signal` fires, without waiting for `promise`. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  // Prevent an unhandled rejection if the abort wins before `promise` rejects.
  promise.catch(() => {});
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Wraps an injected `MinnowWindowProvider`.
 * Normalizes provider errors into `MinnowError` instances and supports `AbortSignal`.
 */
export class MinnowClient {
  private readonly provider: MinnowWindowProvider;
  readonly info?: MinnowProviderInfo;

  constructor(provider: MinnowWindowProvider, info?: MinnowProviderInfo) {
    this.provider = provider;
    this.info = info;
  }

  async connect(options?: ConnectOptions): Promise<AllowanceSummary> {
    return normalized(() => this.provider.connect(options));
  }

  async disconnect(): Promise<void> {
    return normalized(() => this.provider.disconnect());
  }

  async getAllowance(): Promise<AllowanceSummary | null> {
    return normalized(() => this.provider.getAllowance());
  }

  async requestAllowanceUpdate(options?: AllowanceUpdateOptions): Promise<AllowanceSummary> {
    return normalized(() => this.provider.requestAllowanceUpdate(options));
  }

  async chat(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatResponse> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    return normalized(() => raceWithAbort(this.provider.chat(request, options), signal));
  }

  async *stream(
    request: ChatRequest,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<ChatStreamChunk> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let iterable: AsyncIterable<ChatStreamChunk>;
    try {
      iterable = this.provider.stream(request, options);
    } catch (err) {
      throw normalizeMinnowError(err);
    }

    const iterator = iterable[Symbol.asyncIterator]();
    let completed = false;

    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        const result = await raceWithAbort(iterator.next(), signal);
        if (result.done) {
          completed = true;
          break;
        }
        yield result.value;
      }
    } catch (err) {
      throw normalizeMinnowError(err);
    } finally {
      if (!completed && typeof iterator.return === 'function') {
        try {
          await iterator.return();
        } catch {
          // Ignore cleanup errors when cancelling an unfinished stream.
        }
      }
    }
  }

  on(
    event: 'allowanceChanged' | 'disconnected' | 'locked',
    listener: (payload: unknown) => void,
  ): () => void {
    return this.provider.on(event, listener);
  }
}
