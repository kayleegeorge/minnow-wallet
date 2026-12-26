import {
  MINNOW_PORT_NAME,
  MINNOW_WINDOW_CHANNEL,
  type BgToPageMessage,
  type PageToBgMessage,
  type WindowEnvelope,
} from '@minnow/protocol';

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MB hard cap
const KEEPALIVE_INTERVAL_MS = 20_000;

let port: chrome.runtime.Port | null = null;
const activeRequestIds = new Set<string>();
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

function postToPage(payload: BgToPageMessage): void {
  const envelope: WindowEnvelope = {
    channel: MINNOW_WINDOW_CHANNEL,
    direction: 'ext-to-page',
    payload,
  };
  const targetOrigin =
    window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
  window.postMessage(envelope, targetOrigin);
}

function updateKeepalive(): void {
  if (activeRequestIds.size > 0 && keepaliveTimer === null) {
    keepaliveTimer = setInterval(() => {
      if (activeRequestIds.size === 0) {
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        return;
      }
      if (port) {
        try {
          port.postMessage({ type: 'PING', requestId: `ping_${Date.now()}` } satisfies PageToBgMessage);
        } catch {
          // Reconnect will happen on next message
        }
      }
    }, KEEPALIVE_INTERVAL_MS);
  } else if (activeRequestIds.size === 0 && keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function failActiveRequests(message: string): void {
  const ids = [...activeRequestIds];
  activeRequestIds.clear();
  updateKeepalive();
  for (const requestId of ids) {
    postToPage({
      type: 'RESPONSE',
      requestId,
      ok: false,
      error: {
        code: 'WALLET_DISCONNECTED',
        message,
      },
    });
  }
}

function ensurePort(): chrome.runtime.Port {
  if (port) return port;

  const connected = chrome.runtime.connect({ name: MINNOW_PORT_NAME });
  port = connected;

  connected.onMessage.addListener((msg: BgToPageMessage) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'PONG') return;

    if (msg.type === 'RESPONSE') {
      activeRequestIds.delete(msg.requestId);
      updateKeepalive();
    } else if (
      msg.type === 'STREAM_CHUNK' &&
      (msg.chunk.type === 'finish' || msg.chunk.type === 'error')
    ) {
      activeRequestIds.delete(msg.requestId);
      updateKeepalive();
    }

    postToPage(msg);
  });

  connected.onDisconnect.addListener(() => {
    if (port === connected) {
      port = null;
    }
    if (activeRequestIds.size > 0) {
      failActiveRequests('Connection to Minnow extension was interrupted.');
    }
  });

  return connected;
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.origin !== window.location.origin) return;

  const env = event.data as WindowEnvelope | undefined;
  if (!env || env.channel !== MINNOW_WINDOW_CHANNEL || env.direction !== 'page-to-ext') {
    return;
  }

  const payload = env.payload as PageToBgMessage | undefined;
  if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
    return;
  }

  let serializedSize = 0;
  try {
    serializedSize = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
  } catch {
    if ('requestId' in payload && typeof payload.requestId === 'string') {
      postToPage({
        type: 'RESPONSE',
        requestId: payload.requestId,
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Message payload could not be serialized.',
        },
      });
    }
    return;
  }

  if (serializedSize > MAX_MESSAGE_BYTES) {
    if ('requestId' in payload && typeof payload.requestId === 'string') {
      postToPage({
        type: 'RESPONSE',
        requestId: payload.requestId,
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request payload exceeds the 2 MB maximum size limit.',
        },
      });
    }
    return;
  }

  if (payload.type === 'ABORT') {
    activeRequestIds.delete(payload.requestId);
    updateKeepalive();
  } else if (payload.type !== 'PING' && typeof payload.requestId === 'string') {
    activeRequestIds.add(payload.requestId);
    updateKeepalive();
  }

  try {
    const activePort = ensurePort();
    activePort.postMessage(payload);
  } catch {
    port = null;
    try {
      const retryPort = ensurePort();
      retryPort.postMessage(payload);
    } catch {
      if ('requestId' in payload && typeof payload.requestId === 'string') {
        activeRequestIds.delete(payload.requestId);
        updateKeepalive();
        postToPage({
          type: 'RESPONSE',
          requestId: payload.requestId,
          ok: false,
          error: {
            code: 'WALLET_DISCONNECTED',
            message: 'Unable to connect to Minnow background service. Try reloading the page.',
          },
        });
      }
    }
  }
});
