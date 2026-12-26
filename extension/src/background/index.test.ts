import { afterEach, expect, it, vi } from 'vitest';
import { MINNOW_PORT_NAME, type BgToPageMessage, type PageToBgMessage } from '@minnow/protocol';
import { MemoryStorageBackend } from '../core/storage.js';
import { KeyVault } from '../core/vault.js';
import { BudgetEngine } from '../core/budget.js';
import { ActivityLog } from '../core/activity.js';
import type { UiRpcRequest, UiRpcResponse } from '../shared/rpc.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** Pass the storage of an earlier setup to simulate Chrome restarting the service worker. */
async function setup(storage = new MemoryStorageBackend()) {
  const vault = new KeyVault(storage, { iterations: 10_000 });
  const firstRun = !(await vault.isInitialized());
  if (firstRun) await vault.initialize('example-passphrase', 'teal');
  const key = firstRun ? await vault.addKey({ provider: 'openai', apiKey: 'example-provider-key' }) : { id: 'unused' };
  const onConnect = vi.fn();
  const onRpc = vi.fn();
  const onMessage = vi.fn();
  const postMessage = vi.fn<(msg: BgToPageMessage) => void>();
  const create = vi.fn(async (_opts: { url: string }) => ({ id: 2 }));
  const focused = vi.fn(async () => ({ focused: true }));
  const fetchFn = vi.fn<typeof fetch>();
  const setAccessLevel = vi.fn(async () => {});
  const id = 'minnow';
  const origin = 'https://app.example';
  const getURL = (path: string) => 'chrome-extension://' + id + '/' + path;
  vi.stubGlobal('fetch', fetchFn);
  vi.stubGlobal('chrome', {
    runtime: { id, getURL, onConnect: { addListener: onConnect }, onMessage: { addListener: onRpc } },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    windows: { create, get: focused, remove: async () => {}, onRemoved: { addListener: vi.fn() } },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    tabs: { get: async () => ({ active: true, windowId: 1 }) },
    storage: {
      local: { setAccessLevel, get: storage.getLocal.bind(storage), set: storage.setLocal.bind(storage) },
      session: { get: storage.getSession.bind(storage), set: storage.setSession.bind(storage), remove: storage.removeSession.bind(storage) },
    },
  });
  await import('./index.js');
  expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  onConnect.mock.calls[0]![0]({
    name: MINNOW_PORT_NAME, sender: { id, origin, frameId: 0, tab: { id: 3 } },
    postMessage, onMessage: { addListener: onMessage }, onDisconnect: { addListener: vi.fn() },
  });
  const send = (msg: PageToBgMessage) => onMessage.mock.calls[0]![0](msg);
  const rpc = (msg: UiRpcRequest, url: string) => new Promise<UiRpcResponse>((resolve, reject) => {
    if (!onRpc.mock.calls[0]![0](msg, { id, url }, resolve)) reject(new Error('Unexpected RPC sender'));
  });
  async function connect() {
    send({ type: 'CONNECT', requestId: 'connect' });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const { url } = create.mock.calls[0]![0];
    const approvalId = new URL(url).searchParams.get('approvalId')!;
    const approval = await rpc({ type: 'GET_PENDING_APPROVAL', approvalId }, url);
    expect(approval).toMatchObject({ ok: true, data: { origin } });
    expect(await rpc({
      type: 'RESOLVE_APPROVAL', approvalId, decision: {
        approved: true, selectedKeyId: key.id, maxUsdPerSession: 0.25, maxUsdPerDay: 0.5,
      },
    }, url)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'connect', ok: true }),
    ));
  }
  async function declineConnect(requestId: string) {
    const calls = create.mock.calls.length;
    send({ type: 'CONNECT', requestId });
    await vi.waitFor(() => expect(create.mock.calls.length).toBe(calls + 1));
    const { url } = create.mock.calls[calls]![0];
    const approvalId = new URL(url).searchParams.get('approvalId')!;
    await rpc({ type: 'RESOLVE_APPROVAL', approvalId, decision: { approved: false } }, url);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ requestId, ok: false }),
    ));
  }
  return { storage, origin, send, rpc, connect, declineConnect, focused, create, fetchFn, postMessage };
}

const request = { messages: [{ role: 'user' as const, content: 'Hello' }], maxTokens: 128 };

it('requires a focused browser window before opening approval', async () => {
  const { send, focused, create, postMessage } = await setup();
  focused.mockResolvedValue({ focused: false });
  send({ type: 'CONNECT', requestId: 'connect' });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.objectContaining({ code: 'BACKGROUND_TAB_BLOCKED' }) }),
  ));
  expect(create).not.toHaveBeenCalled();
});

it('returns a fixed page error for provider diagnostics', async () => {
  const { send, connect, fetchFn, postMessage } = await setup();
  await connect();
  fetchFn.mockResolvedValue(new Response('private diagnostic', { status: 401 }));
  send({ type: 'CHAT', requestId: 'chat', request });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({
    type: 'RESPONSE', requestId: 'chat', ok: false,
    error: { code: 'PROVIDER_ERROR', message: 'Provider request failed.' },
  }));
});

it('persists reported usage before sending the stream finish event', async () => {
  const { send, connect, fetchFn, postMessage, storage, origin } = await setup();
  await connect();
  fetchFn.mockResolvedValue(new Response(
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
  ));
  send({ type: 'CHAT_STREAM', requestId: 'stream', request });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'STREAM_CHUNK', chunk: expect.objectContaining({ type: 'finish' }) }),
  ));
  const allowance = await new BudgetEngine(storage).getAllowance(origin);
  expect(allowance?.usage).toMatchObject({ usedInputTokens: 7, usedOutputTokens: 2, reservedUsdInFlight: 0 });
});

it('accounts for text already delivered when the provider stream is interrupted', async () => {
  const { send, connect, fetchFn, postMessage, storage, origin } = await setup();
  await connect();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  fetchFn.mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hello!"}}]}\n\n'));
    },
  })));
  send({ type: 'CHAT_STREAM', requestId: 'partial', request });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ chunk: { type: 'text_delta', text: 'Hello!' } }),
  ));
  stream.error(new DOMException('Cancelled', 'AbortError'));
  await vi.waitFor(async () => {
    const allowance = await new BudgetEngine(storage).getAllowance(origin);
    expect(allowance?.usage).toMatchObject({
      usedOutputTokens: 2, reservedUsdInFlight: 0, requestCountTotal: 1,
    });
  });
});

it('charges an estimate when a provider stream closes without finishing', async () => {
  const { send, connect, fetchFn, postMessage, storage, origin } = await setup();
  await connect();
  fetchFn.mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"Hello!"}}]}\n\n'));
  send({ type: 'CHAT_STREAM', requestId: 'cut', request });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'RESPONSE', requestId: 'cut', ok: false }),
  ));
  expect(postMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ chunk: expect.objectContaining({ type: 'finish' }) }),
  );
  await vi.waitFor(async () => {
    const allowance = await new BudgetEngine(storage).getAllowance(origin);
    expect(allowance?.usage).toMatchObject({ usedOutputTokens: 2, reservedUsdInFlight: 0 });
  });
});

it('rejects out-of-range limits from the wallet UI', async () => {
  const { rpc, connect, storage, origin } = await setup();
  await connect();
  const url = 'chrome-extension://minnow/popup.html';
  expect(await rpc({ type: 'UPDATE_SITE_ALLOWANCE', origin, budget: { maxUsdPerSession: 500 } }, url))
    .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  expect(await rpc({ type: 'UPDATE_SITE_ALLOWANCE', origin, budget: { maxTotalOutputTokens: -1 } }, url))
    .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  expect((await new BudgetEngine(storage).getAllowance(origin))?.budget.maxUsdPerSession).toBe(0.25);
});

it('charges the input of a request cancelled before any text arrives', async () => {
  const { send, connect, fetchFn, storage, origin } = await setup();
  await connect();
  fetchFn.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
  }));
  send({ type: 'CHAT_STREAM', requestId: 'cancel', request });
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  send({ type: 'ABORT', requestId: 'cancel' });
  await vi.waitFor(async () => {
    const usage = (await new BudgetEngine(storage).getAllowance(origin))?.usage;
    expect(usage).toMatchObject({ usedOutputTokens: 0, reservedUsdInFlight: 0, requestCountTotal: 1 });
    expect(usage?.usedInputTokens).toBeGreaterThan(0);
  });
});

it('charges a cancelled non-streamed reply its full reservation', async () => {
  const { send, connect, fetchFn, storage, origin } = await setup();
  await connect();
  fetchFn.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
  }));
  send({ type: 'CHAT', requestId: 'cancel', request: { ...request, maxTokens: 500 } });
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  send({ type: 'ABORT', requestId: 'cancel' });
  await vi.waitFor(async () => {
    expect((await new BudgetEngine(storage).getAllowance(origin))?.usage).toMatchObject({
      usedOutputTokens: 500, reservedUsdInFlight: 0, requestCountTotal: 1,
    });
  });
});

it('refunds a request the provider refused', async () => {
  const { send, connect, fetchFn, postMessage, storage, origin } = await setup();
  await connect();
  fetchFn.mockResolvedValue(new Response('bad request', { status: 400 }));
  send({ type: 'CHAT', requestId: 'refused', request });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: 'refused', ok: false }),
  ));
  await vi.waitFor(async () => {
    expect((await new BudgetEngine(storage).getAllowance(origin))?.usage).toMatchObject({
      usedInputTokens: 0, reservedUsdInFlight: 0, requestCountTotal: 0,
    });
  });
});

it('makes a site wait longer after each declined approval', async () => {
  const { send, declineConnect, create, postMessage } = await setup();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await declineConnect('first');
  now += 4_000;
  await declineConnect('second');
  now += 4_000;
  send({ type: 'CONNECT', requestId: 'third' });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: 'third', ok: false }),
  ));
  expect(create).toHaveBeenCalledTimes(2);
});

it('keeps the approval backoff when the service worker restarts', async () => {
  const first = await setup();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await first.declineConnect('first');
  now += 4_000;
  await first.declineConnect('second');
  vi.resetModules();
  const restarted = await setup(first.storage);
  now += 4_000;
  restarted.send({ type: 'CONNECT', requestId: 'third' });
  await vi.waitFor(() => expect(restarted.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: 'third', ok: false }),
  ));
  expect(restarted.create).not.toHaveBeenCalled();
});

it('refunds a request Minnow refuses before sending it', async () => {
  const { send, connect, fetchFn, postMessage, storage, origin } = await setup();
  await connect();
  send({ type: 'CHAT_STREAM', requestId: 'image', request: { ...request, responseModalities: ['image'] } });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: 'image', ok: false, error: expect.objectContaining({ code: 'INVALID_REQUEST' }) }),
  ));
  expect(fetchFn).not.toHaveBeenCalled();
  await vi.waitFor(async () => {
    expect((await new BudgetEngine(storage).getAllowance(origin))?.usage).toMatchObject({
      usedInputTokens: 0, reservedUsdInFlight: 0, requestCountTotal: 0,
    });
  });
});

it('logs a repeated refusal once instead of flooding Activity', async () => {
  const { send, connect, focused, postMessage, storage } = await setup();
  await connect();
  focused.mockResolvedValue({ focused: false });
  for (const requestId of ['a', 'b', 'c']) {
    send({ type: 'CHAT', requestId, request });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ requestId, ok: false })));
  }
  await vi.waitFor(async () => {
    const entries = await new ActivityLog(storage).list();
    expect(entries.filter((entry) => entry.errorCode === 'BACKGROUND_TAB_BLOCKED')).toHaveLength(1);
  });
});
