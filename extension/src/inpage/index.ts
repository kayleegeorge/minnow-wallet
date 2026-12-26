import {
  MINNOW_ANNOUNCE_EVENT,
  MINNOW_REQUEST_EVENT,
  MINNOW_WINDOW_CHANNEL,
  MinnowError,
  type AllowanceSummary,
  type AllowanceUpdateOptions,
  type BgToPageMessage,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamChunk,
  type ConnectOptions,
  type MinnowErrorCode,
  type MinnowProviderInfo,
  type MinnowWindowProvider,
  type PageToBgMessage,
  type WindowEnvelope,
} from '@minnow/protocol';

const PROVIDER_VERSION = '0.1.0';

const PROVIDER_ICON_DATA_URI =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><radialGradient id="w" cx="50%" cy="28%" r="75%" fx="50%" fy="20%"><stop offset="0%" stop-color="#124D82"/><stop offset="55%" stop-color="#0A2E54"/><stop offset="100%" stop-color="#061A33"/></radialGradient></defs><rect x="1" y="1" width="62" height="62" rx="15" fill="url(#w)"/><polygon points="26.5,26 35.5,18.8 37,27.2" fill="#F43F5E"/><polygon points="31.8,21.8 35.5,18.8 36.3,23.2" fill="#FDE047"/><polygon points="25,37.8 32,44.5 34.5,37.2" fill="#E11D48"/><polygon points="29.2,41.8 32,44.5 33.3,40.6" fill="#FBBF24"/><polygon points="46.5,31 60,22.5 53.5,32" fill="#FB7185"/><polygon points="46.5,33 53.5,32 60,41.5" fill="#E11D48"/><polygon points="45.5,30.5 53.5,32 45.5,33.5" fill="#F43F5E"/><polygon points="43.5,29.8 47.5,32 43.5,34.2" fill="#1E293B"/><polygon points="4,32 16,26.2 18,31.5" fill="#CBD5E1"/><polygon points="4,32 18,31.5 16,37.8" fill="#F8FAFC"/><polygon points="16,26.2 31,25.6 18,30.8" fill="#94A3B8"/><polygon points="31,25.6 42,28.8 32.5,30.8" fill="#CBD5E1"/><polygon points="18,30.8 31,25.6 32.5,30.8" fill="#E2E8F0"/><polygon points="32.5,30.8 42,28.8 46.5,31.2" fill="#94A3B8"/><polygon points="15,31 32.5,30.6 32.5,33.4" fill="#FBBF24"/><polygon points="15,31 32.5,33.4 17.5,33.6" fill="#FDE047"/><polygon points="32.5,30.6 46.5,31.2 46.5,32.8" fill="#F59E0B"/><polygon points="32.5,30.6 46.5,32.8 32.5,33.4" fill="#FBBF24"/><polygon points="16,37.8 17.5,33.4 30,38.2" fill="#FFFFFF"/><polygon points="17.5,33.4 32.5,33.4 30,38.2" fill="#F1F5F9"/><polygon points="30,38.2 32.5,33.4 42,35.2" fill="#E2E8F0"/><polygon points="32.5,33.4 46.5,32.8 42,35.2" fill="#CBD5E1"/><circle cx="11.8" cy="30.4" r="2.1" fill="#FFFFFF"/><circle cx="11.8" cy="30.4" r="1.25" fill="#0F172A"/><circle cx="11.4" cy="29.9" r="0.45" fill="#FFFFFF"/></svg>',
  );

type EventName = 'allowanceChanged' | 'disconnected' | 'locked';

interface PendingUnary {
  resolve: (data: unknown) => void;
  reject: (err: MinnowError) => void;
}

interface ActiveStream {
  push: (chunk: ChatStreamChunk) => void;
  fail: (err: MinnowError) => void;
  end: () => void;
}

declare global {
  interface Window {
    minnow?: MinnowWindowProvider;
  }
}

(function initMinnowInpage() {
  if (window.minnow && window.minnow.isMinnow) {
    return;
  }

  let seq = 0;
  const pendingUnary = new Map<string, PendingUnary>();
  const activeStreams = new Map<string, ActiveStream>();
  const listeners: Record<EventName, Set<(payload: unknown) => void>> = {
    allowanceChanged: new Set(),
    disconnected: new Set(),
    locked: new Set(),
  };

  function nextRequestId(): string {
    seq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return `mnw_${Date.now().toString(36)}_${seq}_${rand}`;
  }

  function postToExtension(payload: PageToBgMessage): void {
    const envelope: WindowEnvelope = {
      channel: MINNOW_WINDOW_CHANNEL,
      direction: 'page-to-ext',
      payload,
    };
    const targetOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    window.postMessage(envelope, targetOrigin);
  }

  function makeMinnowError(err: {
    code: MinnowErrorCode;
    message: string;
    details?: Record<string, unknown>;
  }): MinnowError {
    return new MinnowError(err.code, err.message, err.details);
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window) return;
    const env = event.data as WindowEnvelope | undefined;
    if (!env || env.channel !== MINNOW_WINDOW_CHANNEL || env.direction !== 'ext-to-page') {
      return;
    }

    const msg = env.payload as BgToPageMessage;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'RESPONSE') {
      const pending = pendingUnary.get(msg.requestId);
      if (pending) {
        pendingUnary.delete(msg.requestId);
        if (msg.ok) {
          pending.resolve(msg.data);
        } else {
          pending.reject(makeMinnowError(msg.error));
        }
        return;
      }

      const stream = activeStreams.get(msg.requestId);
      if (stream) {
        activeStreams.delete(msg.requestId);
        if (!msg.ok) {
          stream.fail(makeMinnowError(msg.error));
        } else {
          stream.end();
        }
      }
      return;
    }

    if (msg.type === 'STREAM_CHUNK') {
      const stream = activeStreams.get(msg.requestId);
      if (!stream) return;
      stream.push(msg.chunk);
      if (msg.chunk.type === 'finish' || msg.chunk.type === 'error') {
        activeStreams.delete(msg.requestId);
        stream.end();
      }
      return;
    }

    if (msg.type === 'EVENT') {
      const set = listeners[msg.event];
      if (!set) return;
      for (const fn of set) {
        try {
          fn(msg.payload);
        } catch {
          // Isolate page listener errors
        }
      }
    }
  });

  function sendUnary<T>(
    buildMsg: (requestId: string) => PageToBgMessage,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new MinnowError('ABORTED', 'Request was aborted.'));
    }

    const requestId = nextRequestId();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (pendingUnary.delete(requestId)) {
          postToExtension({ type: 'ABORT', requestId });
          reject(new MinnowError('ABORTED', 'Request was aborted.'));
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      pendingUnary.set(requestId, {
        resolve: (data) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(data as T);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      postToExtension(buildMsg(requestId));
    });
  }

  function createStream(
    request: ChatRequest,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<ChatStreamChunk> {
    return {
      [Symbol.asyncIterator](): AsyncIterator<ChatStreamChunk> {
        const signal = options?.signal;
        const requestId = nextRequestId();
        const queue: ChatStreamChunk[] = [];
        let waitingResolve: ((res: IteratorResult<ChatStreamChunk>) => void) | null = null;
        let waitingReject: ((err: unknown) => void) | null = null;
        let finished = false;
        let failure: MinnowError | null = null;

        const onAbort = () => {
          if (finished) return;
          activeStreams.delete(requestId);
          postToExtension({ type: 'ABORT', requestId });
          const err = new MinnowError('ABORTED', 'Stream was aborted.');
          failure = err;
          finished = true;
          if (waitingReject) {
            const rej = waitingReject;
            waitingResolve = null;
            waitingReject = null;
            rej(err);
          }
        };

        if (signal?.aborted) {
          failure = new MinnowError('ABORTED', 'Stream was aborted.');
          finished = true;
        } else {
          signal?.addEventListener('abort', onAbort, { once: true });

          activeStreams.set(requestId, {
            push(chunk) {
              if (finished) return;
              if (waitingResolve) {
                const res = waitingResolve;
                waitingResolve = null;
                waitingReject = null;
                res({ value: chunk, done: false });
              } else {
                queue.push(chunk);
              }
            },
            fail(err) {
              if (finished) return;
              signal?.removeEventListener('abort', onAbort);
              failure = err;
              finished = true;
              if (waitingReject) {
                const rej = waitingReject;
                waitingResolve = null;
                waitingReject = null;
                rej(err);
              }
            },
            end() {
              if (finished) return;
              signal?.removeEventListener('abort', onAbort);
              finished = true;
              if (waitingResolve) {
                const res = waitingResolve;
                waitingResolve = null;
                waitingReject = null;
                res({ value: undefined, done: true });
              }
            },
          });

          postToExtension({ type: 'CHAT_STREAM', requestId, request });
        }

        return {
          next(): Promise<IteratorResult<ChatStreamChunk>> {
            if (queue.length > 0) {
              const chunk = queue.shift()!;
              return Promise.resolve({ value: chunk, done: false });
            }
            if (failure) {
              const err = failure;
              failure = null;
              return Promise.reject(err);
            }
            if (finished) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise<IteratorResult<ChatStreamChunk>>((resolve, reject) => {
              waitingResolve = resolve;
              waitingReject = reject;
            });
          },
          return(): Promise<IteratorResult<ChatStreamChunk>> {
            if (!finished) {
              activeStreams.delete(requestId);
              signal?.removeEventListener('abort', onAbort);
              postToExtension({ type: 'ABORT', requestId });
              finished = true;
            }
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }

  const provider: MinnowWindowProvider = Object.freeze({
    isMinnow: true as const,
    version: PROVIDER_VERSION,

    connect(options?: ConnectOptions): Promise<AllowanceSummary> {
      return sendUnary<AllowanceSummary>((requestId) => ({
        type: 'CONNECT',
        requestId,
        ...(options ? { options } : {}),
      }));
    },

    disconnect(): Promise<void> {
      return sendUnary<void>((requestId) => ({
        type: 'DISCONNECT',
        requestId,
      }));
    },

    getAllowance(): Promise<AllowanceSummary | null> {
      return sendUnary<AllowanceSummary | null>((requestId) => ({
        type: 'GET_ALLOWANCE',
        requestId,
      }));
    },

    requestAllowanceUpdate(options?: AllowanceUpdateOptions): Promise<AllowanceSummary> {
      return sendUnary<AllowanceSummary>((requestId) => ({
        type: 'REQUEST_ALLOWANCE_UPDATE',
        requestId,
        ...(options ? { options } : {}),
      }));
    },

    chat(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatResponse> {
      return sendUnary<ChatResponse>(
        (requestId) => ({ type: 'CHAT', requestId, request }),
        options?.signal,
      );
    },

    stream(
      request: ChatRequest,
      options?: { signal?: AbortSignal },
    ): AsyncIterable<ChatStreamChunk> {
      return createStream(request, options);
    },

    on(event: EventName, listener: (payload: unknown) => void): () => void {
      const set = listeners[event];
      if (!set) return () => {};
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
  });

  const info: MinnowProviderInfo = Object.freeze({
    rdns: 'io.github.kayleegeorge.minnow',
    name: 'Minnow',
    version: PROVIDER_VERSION,
    icon: PROVIDER_ICON_DATA_URI,
  });

  function announce(): void {
    window.dispatchEvent(
      new CustomEvent(MINNOW_ANNOUNCE_EVENT, {
        detail: Object.freeze({ info, provider }),
      }),
    );
  }

  try {
    Object.defineProperty(window, 'minnow', {
      value: provider,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  } catch {
    window.minnow = provider;
  }

  window.addEventListener(MINNOW_REQUEST_EVENT, announce);
  announce();
})();
