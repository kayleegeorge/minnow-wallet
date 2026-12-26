// Run the actual build artifacts. Chrome, the approval UI and provider HTTP are simulated.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { Script } from 'node:vm';
import { detectMinnow } from '../../packages/sdk/dist/index.js';
import { createMinnowFetch } from '../../packages/adapter-openai/dist/index.js';

const dist = new URL('../dist/', import.meta.url);
const read = (file) => readFileSync(new URL(file, dist), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const origin = 'https://demo.example';
const limits = { maxUsdPerSession: 0.25, maxUsdPerDay: 0.5 };
const id = 'minnow';
const getURL = (path) => 'chrome-extension://' + id + '/' + path;
const passphrase = 'synthetic wallet passphrase';
const prompt = { messages: [{ role: 'user', content: 'Say hello' }], maxTokens: 64 };
const wire = (message) => JSON.parse(JSON.stringify(message));

beforeEach((t) => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network request'));
});
afterEach(() => { delete globalThis.window; });

function signal() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    emit(...args) { return listeners.map((fn) => fn(...args)); },
  };
}

function store() {
  const data = {};
  return {
    data,
    async setAccessLevel({ accessLevel }) { assert.equal(accessLevel, 'TRUSTED_CONTEXTS'); },
    async get(key) { return key == null ? wire(data) : wire({ [key]: data[key] }); },
    async set(items) { Object.assign(data, wire(items)); },
    async remove(key) { delete data[key]; },
  };
}

function run(filename, globals) {
  new Script(read(filename), { filename }).runInNewContext({
    console, crypto, atob, btoa, TextEncoder, TextDecoder, URL, AbortController, AbortSignal, DOMException,
    CustomEvent, setTimeout, clearTimeout, clearInterval,
    setInterval: (...args) => setInterval(...args).unref(),
    ...globals,
  });
}

function mount(storage, fetch, approval, tab = { active: true }, siteOrigin = origin, document = { prerendering: false }) {
  const origin = siteOrigin;
  const runtime = { id, getURL, onMessage: signal(), onConnect: signal() };
  const page = new EventTarget();
  const bridge = new EventTarget();
  const messages = [];
  for (const context of [page, bridge]) {
    context.location = { origin };
    context.postMessage = (data, target) => {
      assert.equal(target, origin);
      messages.push(structuredClone(data));
      for (const source of [page, bridge]) {
        const event = Object.assign(new Event('message'), { data: structuredClone(data), source, origin });
        queueMicrotask(() => source.dispatchEvent(event));
      }
    };
  }

  function rpc(message, url = getURL('popup.html')) {
    return new Promise((resolve, reject) => {
      const [accepted] = runtime.onMessage.emit(wire(message), { id, url }, (result) => {
        if (result.ok) resolve(wire(result.data));
        else reject(new Error(result.error.message));
      });
      if (!accepted) reject(new Error('UI RPC unavailable'));
    });
  }

  const windows = {
    onRemoved: signal(),
    get: async () => ({ focused: true }),
    remove: async (windowId) => windows.onRemoved.emit(windowId),
    async create({ url }) {
      const approvalId = new URL(url).searchParams.get('approvalId');
      const pending = await rpc({ type: 'GET_PENDING_APPROVAL', approvalId }, url);
      assert.equal(pending.origin, origin);
      await rpc({ type: 'RESOLVE_APPROVAL', approvalId, decision: approval(pending) }, url);
      return { id: 2 };
    },
  };
  run(manifest.background.service_worker, {
    fetch,
    chrome: {
      runtime, storage, windows,
      tabs: { get: async () => ({ active: tab.active, windowId: 1 }) },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      alarms: { create() {}, onAlarm: signal() },
    },
  });
  let disconnect;
  function connect({ name }) {
    const incoming = signal();
    const outgoing = signal();
    const onDisconnect = signal();
    disconnect = () => onDisconnect.emit();
    runtime.onConnect.emit({
      name, onDisconnect, onMessage: outgoing,
      sender: { id, origin, frameId: 0, tab: { id: 1 } },
      postMessage(msg) { queueMicrotask(() => incoming.emit(wire(msg))); },
    });
    return {
      onDisconnect, onMessage: incoming,
      postMessage(msg) { queueMicrotask(() => outgoing.emit(wire(msg))); },
    };
  }
  for (const entry of manifest.content_scripts) {
    for (const file of entry.js) {
      run(file, entry.world === 'MAIN' ? { window: page } : { window: bridge, document, chrome: { runtime: { connect } } });
    }
  }
  globalThis.window = page;
  return { rpc, messages, close: () => disconnect?.() };
}

const endpoints = {
  openai: ['https://api.openai.com', 'authorization'],
  openrouter: ['https://openrouter.ai', 'authorization'],
  ollama: ['http://localhost:11434', 'authorization'],
  anthropic: ['https://api.anthropic.com', 'x-api-key'],
  gemini: ['https://generativelanguage.googleapis.com', 'x-goog-api-key'],
};

function fixture(provider, stream) {
  const text = 'Hello';
  let response;
  let events;
  if (provider === 'gemini') {
    response = {
      candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
    };
    events = [response];
  } else if (provider === 'anthropic') {
    response = { content: [{ type: 'text', text }], usage: { input_tokens: 7, output_tokens: 2 } };
    events = [
      { type: 'message_start', message: { usage: { input_tokens: 7 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      { type: 'message_delta', usage: { output_tokens: 2 }, delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ];
  } else {
    const usage = { prompt_tokens: 7, completion_tokens: 2 };
    response = { choices: [{ message: { content: text }, finish_reason: 'stop' }], usage };
    events = [
      { choices: [{ delta: { content: text } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage },
      '[DONE]',
    ];
  }
  if (!stream) return Response.json(response);
  const line = (event) => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n';
  return new Response(events.map(line).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

for (const [provider, [endpoint, header]] of Object.entries(endpoints)) {
  test(provider + ' built wallet round trip', { timeout: 10000 }, async () => {
    const key = 'test-only-' + crypto.randomUUID();
    const local = store();
    const storage = { local, session: store() };
    const calls = [];
    let selectedKeyId;
    let fail = false;
    const fetch = async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'GET') return Response.json({});
      if (fail) return new Response('private provider diagnostic ' + key, { status: 401 });
      return fixture(provider, JSON.parse(init.body).stream || url.includes('streamGenerateContent'));
    };
    const start = () => mount(storage, fetch, () => ({ approved: true, ...limits, selectedKeyId }));
    const wallet = start();
    await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
    const metadata = await wallet.rpc({ type: 'TEST_AND_ADD_KEY', provider, apiKey: key });
    selectedKeyId = metadata.id;
    const client = await detectMinnow();
    assert.ok(client);
    assert.equal(await client.getAllowance(), null);
    const grant = await client.connect({ appName: 'Wallet test' });
    assert.equal(grant.provider, provider);
    assert.equal(grant.origin, origin);
    assert.equal((await client.chat(prompt)).message.content, 'Hello');

    const chunks = [];
    for await (const chunk of client.stream(prompt)) chunks.push(chunk);
    assert.equal(chunks.find((chunk) => chunk.type === 'text_delta')?.text, 'Hello');
    assert.equal(chunks.at(-1)?.type, 'finish');
    const budget = (await client.getAllowance()).budget;
    assert.equal(budget.usedInputTokens, 14);
    assert.equal(budget.usedOutputTokens, 4);
    assert.equal(budget.spentUsdSession > 0, provider !== 'ollama');

    fail = true;
    await assert.rejects(client.chat(prompt), { code: 'PROVIDER_ERROR', message: 'Provider request failed.' });
    fail = false;
    await wallet.rpc({ type: 'LOCK_VAULT' });
    await assert.rejects(client.chat(prompt), { code: 'WALLET_LOCKED' });
    assert.equal(calls.length, 4);
    await wallet.rpc({ type: 'UNLOCK_VAULT', passphrase });
    wallet.close();

    const worker = start();
    const resumed = await detectMinnow();
    assert.equal((await worker.rpc({ type: 'GET_STATUS' })).unlocked, true);
    assert.deepEqual((await resumed.getAllowance()).budget, budget);
    worker.close();

    storage.session = store();
    const restarted = start();
    const fresh = await detectMinnow();
    assert.equal((await restarted.rpc({ type: 'GET_STATUS' })).unlocked, false);
    await assert.rejects(fresh.chat(prompt), { code: 'WALLET_LOCKED' });
    await restarted.rpc({ type: 'UNLOCK_VAULT', passphrase });
    assert.deepEqual((await fresh.getAllowance()).budget, budget);
    const adapter = createMinnowFetch({ client: fresh });
    const response = await adapter('https://api.openai.com/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ ...prompt, model: 'balanced' }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, 'Hello');
    await fresh.disconnect();
    assert.equal(await fresh.getAllowance(), null);
    await assert.rejects(fresh.chat(prompt), { code: 'NOT_CONNECTED' });
    assert.equal(calls.length, 5);
    for (const { url, init } of calls) {
      assert.equal(new URL(url).origin, endpoint);
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).get(header), header === 'authorization' ? 'Bearer ' + key : key);
      assert.ok(!url.includes(key) && !init.body?.includes(key));
    }
    const observed = JSON.stringify([wallet.messages, worker.messages, restarted.messages, local.data]);
    for (const value of [key, passphrase, 'private provider diagnostic']) assert.ok(!observed.includes(value));
    restarted.close();
  });
}

test('declined connection leaves the page disconnected', { timeout: 5000 }, async () => {
  const wallet = mount({ local: store(), session: store() }, globalThis.fetch, () => ({ approved: false }));
  const client = await detectMinnow();
  await assert.rejects(client.connect(), { code: 'USER_REJECTED' });
  assert.equal(await client.getAllowance(), null);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  wallet.close();
});

test('a page Chrome is loading ahead of time cannot ask for anything', { timeout: 5000 }, async () => {
  let asked = false;
  const wallet = mount({ local: store(), session: store() }, globalThis.fetch, () => {
    asked = true;
    return { approved: true };
  }, undefined, undefined, { prerendering: true });
  const client = await detectMinnow();
  await assert.rejects(client.connect(), { code: 'BACKGROUND_TAB_BLOCKED' });
  assert.equal(asked, false);
  wallet.close();
});

test('per-request consent, pause, output token cap and USD limit', { timeout: 5000 }, async () => {
  let selectedKeyId;
  let requests = 0;
  const approvals = [];
  const wallet = mount({ local: store(), session: store() }, async () => {
    requests++;
    return fixture('openai', false);
  }, ({ kind }) => {
    approvals.push(kind);
    return { approved: true, ...limits, selectedKeyId, approvalMode: 'per_request', maxTotalOutputTokens: 2 };
  });
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  const key = await wallet.rpc({
    type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey: 'test-only-key', skipTest: true,
  });
  selectedKeyId = key.id;
  const client = await detectMinnow();
  await client.connect();
  assert.equal((await client.chat(prompt)).message.content, 'Hello');
  assert.deepEqual(approvals, ['connect', 'per_request']);
  await assert.rejects(client.chat(prompt), { code: 'TOKEN_LIMIT_EXCEEDED' });
  await wallet.rpc({
    type: 'UPDATE_SITE_ALLOWANCE', origin, budget: { maxTotalOutputTokens: 128, maxUsdPerSession: 0 },
  });
  await assert.rejects(client.chat(prompt), { code: 'BUDGET_EXCEEDED' });
  await wallet.rpc({ type: 'SET_SITE_STATUS', origin, status: 'paused' });
  assert.equal((await client.getAllowance()).status, 'paused');
  await assert.rejects(client.chat(prompt), { code: 'NOT_CONNECTED' });
  assert.equal(requests, 1);
  wallet.close();
});

test('SDK cancellation reaches provider and accounts for partial output', { timeout: 5000 }, async () => {
  let selectedKeyId;
  let providerSignal;
  const wallet = mount({ local: store(), session: store() }, async (_, { signal }) => {
    providerSignal = signal;
    return new Response(new ReadableStream({
      start(controller) {
        const event = { choices: [{ delta: { content: 'Hello' } }] };
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }));
  }, () => ({ approved: true, ...limits, selectedKeyId }));
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  const key = await wallet.rpc({
    type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey: 'test-only-key', skipTest: true,
  });
  selectedKeyId = key.id;
  const client = await detectMinnow();
  await client.connect();
  const controller = new AbortController();
  const stream = client.stream(prompt, { signal: controller.signal });
  assert.equal((await stream.next()).value.type, 'start');
  assert.equal((await stream.next()).value.text, 'Hello');
  controller.abort();
  await assert.rejects(stream.next(), { code: 'ABORTED' });
  let status;
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = await wallet.rpc({ type: 'GET_STATUS' });
    if (status.recentActivity.length) break;
  }
  assert.equal(status.recentActivity.length, 1);
  assert.equal(providerSignal.aborted, true);
  assert.equal(status.recentActivity[0].status, 'aborted');
  assert.equal(status.allowances[0].usage.usedOutputTokens, 2);
  assert.equal(status.allowances[0].usage.reservedUsdInFlight, 0);
  wallet.close();
});

// ---- Failure modes: what the page sees, what Activity shows, and that nothing leaks. ----

async function connected(fetchImpl, { provider = 'openrouter', tab = { active: true } } = {}) {
  const key = 'test-only-' + crypto.randomUUID();
  const local = store();
  const storage = { local, session: store() };
  let selectedKeyId;
  const wallet = mount(storage, fetchImpl, () => ({ approved: true, ...limits, selectedKeyId }), tab);
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  selectedKeyId = (await wallet.rpc({ type: 'TEST_AND_ADD_KEY', provider, apiKey: key, skipTest: true })).id;
  const client = await detectMinnow();
  await client.connect({ appName: 'Failure test' });
  return { wallet, client, key, local, tab };
}

async function activityAfter(wallet, count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { recentActivity } = await wallet.rpc({ type: 'GET_STATUS' });
    if (recentActivity.length >= count) return recentActivity;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Activity entry was never recorded');
}

async function drain(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const providerFailures = [
  { name: 'out of credit', status: 402, body: '{"error":{"message":"Insufficient credits. Add more at openrouter.ai/credits","code":402}}', reason: 'Out of credit (402): Insufficient credits.' },
  { name: 'key rejected', status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}', reason: 'Key was rejected (401): No auth credentials found' },
  { name: 'retired model', status: 404, body: '{"error":{"message":"google/gemini-2.5-flash is not a valid model ID","code":404}}', reason: 'Model not found (404): google/gemini-2.5-flash is not a valid model ID' },
  { name: 'account restricted', status: 403, body: '{"error":{"message":"Your account is restricted from closed-weight models"}}', reason: 'Key not allowed to do this (403): Your account is restricted from closed-weight models' },
  { name: 'rate limited', status: 429, body: '{"error":{"message":"Rate limit exceeded"}}', reason: 'Rate limited or out of quota (429): Rate limit exceeded' },
  { name: 'provider outage, not JSON', status: 502, body: '<html>Bad gateway</html>', reason: 'Provider is unavailable (502): <html>Bad gateway</html>' },
];

for (const failure of providerFailures) {
  test('provider failure: ' + failure.name, { timeout: 10000 }, async () => {
    let keyForBody = '';
    const { wallet, client, key, local } = await connected(async () =>
      new Response(failure.body.replace('openrouter.ai/credits', 'openrouter.ai/credits ' + keyForBody), { status: failure.status }));
    keyForBody = key; // The provider echoes the key back; Activity must scrub it.

    await assert.rejects(client.chat(prompt), { code: 'PROVIDER_ERROR', message: 'Provider request failed.' });
    await assert.rejects(drain(client.stream(prompt)), { code: 'PROVIDER_ERROR', message: 'Provider request failed.' });

    const activity = await activityAfter(wallet, 2);
    for (const entry of activity.slice(0, 2)) {
      assert.equal(entry.status, 'error');
      assert.equal(entry.errorCode, 'PROVIDER_ERROR');
      assert.ok(entry.errorMessage.startsWith(failure.reason), entry.errorMessage);
      assert.ok(!entry.errorMessage.includes(key));
    }
    // Pages and disk never see the provider's words or the key.
    const detail = failure.reason.split(': ')[1] ?? failure.reason;
    const observed = JSON.stringify([wallet.messages, local.data]);
    assert.ok(!observed.includes(detail.slice(0, 20)), 'provider text leaked');
    assert.ok(!observed.includes(key), 'key leaked');
    wallet.close();
  });
}

test('provider failure after partial output keeps the reason and charges what was sent', { timeout: 10000 }, async () => {
  const { wallet, client } = await connected(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }) + '\n\n'));
      // Fail once the first chunk has been read; erroring at once would drop the queued text.
      setTimeout(() => controller.error(new Error('socket hang up')), 30);
    },
  })));
  const stream = client.stream(prompt);
  assert.equal((await stream.next()).value.type, 'start');
  assert.equal((await stream.next()).value.text, 'Hel');
  await assert.rejects(drain(stream), { code: 'PROVIDER_ERROR', message: 'Provider request failed.' });
  const [entry] = await activityAfter(wallet, 1);
  assert.equal(entry.status, 'error');
  assert.match(entry.errorMessage, /socket hang up/);
  assert.ok(entry.outputTokens > 0);
  wallet.close();
});

test('a model that rejects temperature is retried without it', { timeout: 10000 }, async () => {
  const bodies = [];
  const { wallet, client } = await connected(async (_, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if ('temperature' in body) {
      return new Response('{"error":{"message":"Unsupported value: temperature does not support 0.5 with this model"}}', { status: 400 });
    }
    return fixture('openrouter', body.stream);
  });
  assert.equal((await client.chat({ ...prompt, temperature: 0.5 })).message.content, 'Hello');
  const chunks = await drain(client.stream({ ...prompt, temperature: 0.5 }));
  assert.equal(chunks.find((c) => c.type === 'text_delta')?.text, 'Hello');
  assert.equal(bodies.length, 4);
  assert.ok(!('temperature' in bodies[1]) && !('temperature' in bodies[3]));
  const activity = await activityAfter(wallet, 2);
  assert.ok(activity.slice(0, 2).every((e) => e.status === 'ok'));
  wallet.close();
});

test('other 400s are not retried', { timeout: 10000 }, async () => {
  let calls = 0;
  const { wallet, client } = await connected(async () => {
    calls++;
    return new Response('{"error":{"message":"context length exceeded"}}', { status: 400 });
  });
  await assert.rejects(client.chat({ ...prompt, temperature: 0.5 }), { code: 'PROVIDER_ERROR' });
  assert.equal(calls, 1);
  const [entry] = await activityAfter(wallet, 1);
  assert.equal(entry.errorMessage, 'Request rejected (400): context length exceeded');
  wallet.close();
});

test('Minnow refusals are logged in Activity without calling the provider', { timeout: 10000 }, async () => {
  let calls = 0;
  const { wallet, client } = await connected(async () => { calls++; return fixture('openrouter', false); });

  await assert.rejects(client.chat({ ...prompt, model: 'someone-else/expensive-model' }), { code: 'MODEL_NOT_ALLOWED' });
  await wallet.rpc({ type: 'UPDATE_SITE_ALLOWANCE', origin, budget: { maxUsdPerSession: 0 } });
  await assert.rejects(client.chat(prompt), { code: 'BUDGET_EXCEEDED' });

  const activity = await activityAfter(wallet, 2);
  assert.deepEqual(activity.slice(0, 2).map((e) => e.errorCode), ['BUDGET_EXCEEDED', 'MODEL_NOT_ALLOWED']);
  for (const entry of activity.slice(0, 2)) {
    assert.equal(entry.status, 'error');
    assert.ok(entry.errorMessage && entry.errorMessage.length > 5, 'refusal has a reason');
  }
  assert.equal(calls, 0);
  wallet.close();
});

test('background tab is refused and logged', { timeout: 10000 }, async () => {
  let calls = 0;
  const { wallet, client, tab } = await connected(async () => { calls++; return fixture('openrouter', false); });
  tab.active = false; // The user switched tabs after connecting.
  await assert.rejects(client.chat(prompt), { code: 'BACKGROUND_TAB_BLOCKED' });
  const [entry] = await activityAfter(wallet, 1);
  assert.equal(entry.errorCode, 'BACKGROUND_TAB_BLOCKED');
  assert.equal(calls, 0);
  wallet.close();
});

test('locked wallet and paused app are not logged as failures', { timeout: 10000 }, async () => {
  const { wallet, client } = await connected(async () => fixture('openrouter', false));
  await wallet.rpc({ type: 'LOCK_VAULT' });
  await assert.rejects(client.chat(prompt), { code: 'WALLET_LOCKED' });
  await wallet.rpc({ type: 'UNLOCK_VAULT', passphrase });
  await wallet.rpc({ type: 'SET_SITE_STATUS', origin, status: 'paused' });
  await assert.rejects(client.chat(prompt), { code: 'NOT_CONNECTED' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await wallet.rpc({ type: 'GET_STATUS' })).recentActivity.length, 0);
  wallet.close();
});

test('MV3 package includes the UI assets and both script worlds', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '120');
  assert.deepEqual(manifest.permissions.slice().sort(), ['activeTab', 'alarms', 'storage']);
  assert.deepEqual(manifest.optional_host_permissions ?? [], []);
  assert.deepEqual(manifest.host_permissions.slice().sort(),
    Object.values(endpoints).map(([url]) => url + '/*').sort());
  const csp = manifest.content_security_policy.extension_pages;
  for (const rule of ["object-src 'none'", "img-src 'self' data:", "frame-ancestors 'none'",
    "frame-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
    assert.ok(csp.split(';').map((part) => part.trim()).includes(rule), rule);
  }
  assert.deepEqual(manifest.content_scripts.map((entry) => entry.world ?? 'ISOLATED').sort(), ['ISOLATED', 'MAIN']);
  assert.ok(manifest.content_scripts.every((entry) => !entry.all_frames));
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self';/);
  for (const file of [manifest.action.default_popup, manifest.options_page, 'approval.html']) {
    const html = read(file);
    assert.match(html, /<script [^>]*src="\.\/assets\//);
    for (const [, path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      assert.ok(new URL(path, dist).href.startsWith(dist.href));
      assert.ok(read(path).length > 0);
    }
  }
});

test('budget updates preserve key, consent, expiry, token limits and usage', { timeout: 5000 }, async () => {
  let selectedKeyId;
  const decisions = [];
  const wallet = mount({ local: store(), session: store() }, async () => fixture('openai', false), (pending) => {
    decisions.push(pending.kind);
    if (pending.kind === 'connect') {
      return { approved: true, ...limits, selectedKeyId, duration: '7d', approvalMode: 'per_request',
        maxTotalInputTokens: 2200, maxTotalOutputTokens: 800 };
    }
    if (pending.kind === 'update_budget') return { approved: true, maxUsdPerSession: 1, maxUsdPerDay: 2 };
    return { approved: true };
  });
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  selectedKeyId = (await wallet.rpc({
    type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey: 'test-only-key', skipTest: true,
  })).id;
  const client = await detectMinnow();
  await client.connect();
  await client.chat(prompt);
  const [before] = (await wallet.rpc({ type: 'GET_STATUS' })).allowances;
  await client.requestAllowanceUpdate();
  const [after] = (await wallet.rpc({ type: 'GET_STATUS' })).allowances;
  assert.deepEqual(after, { ...before, budget: { ...before.budget, maxUsdPerSession: 1, maxUsdPerDay: 2 } });
  await client.chat(prompt);
  assert.deepEqual(decisions, ['connect', 'per_request', 'update_budget', 'per_request']);
  wallet.close();
});

test('locking clears temporary reasons and hides private status until unlock', { timeout: 5000 }, async () => {
  const { client, wallet } = await connected(async () => new Response('synthetic diagnostic', { status: 403 }));
  await assert.rejects(client.chat(prompt), { code: 'PROVIDER_ERROR' });
  const [failure] = await activityAfter(wallet, 1);
  assert.match(failure.errorMessage, /synthetic diagnostic/);
  const locked = await wallet.rpc({ type: 'LOCK_VAULT' });
  assert.equal(locked.unlocked, false);
  for (const field of ['keys', 'allowances', 'recentActivity']) assert.deepEqual(locked[field], []);
  const unlocked = await wallet.rpc({ type: 'UNLOCK_VAULT', passphrase });
  assert.equal(unlocked.keys.length, 1);
  assert.equal(unlocked.allowances.length, 1);
  assert.equal(unlocked.recentActivity[0].id, failure.id);
  assert.equal(unlocked.recentActivity[0].errorMessage, undefined);
  wallet.close();
});

test('key removal cancels active work and disconnects the associated site', { timeout: 5000 }, async () => {
  let providerSignal;
  const { wallet, client } = await connected(async (_, { signal }) => {
    providerSignal = signal;
    return new Response(new ReadableStream({
      start(controller) {
        const event = { choices: [{ delta: { content: 'Hello' } }] };
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }));
  });
  const [key] = (await wallet.rpc({ type: 'GET_STATUS' })).keys;
  const events = [];
  client.on('disconnected', (payload) => events.push(payload.origin));
  const stream = client.stream(prompt);
  assert.equal((await stream.next()).value.type, 'start');
  assert.equal((await stream.next()).value.text, 'Hello');
  await wallet.rpc({ type: 'REMOVE_KEY', keyId: key.id });
  await assert.rejects(stream.next(), { code: 'ABORTED' });
  assert.equal(providerSignal.aborted, true);
  assert.equal(await client.getAllowance(), null);
  assert.deepEqual(events, [origin]);
  await assert.rejects(client.chat(prompt), { code: 'NOT_CONNECTED' });
  wallet.close();
});

test('a grant stays with its original site across page and worker recreation', { timeout: 5000 }, async () => {
  const storage = { local: store(), session: store() };
  let selectedKeyId;
  const approve = () => ({ approved: true, ...limits, selectedKeyId });
  const first = mount(storage, globalThis.fetch, approve);
  await first.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  selectedKeyId = (await first.rpc({
    type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey: 'test-only-key', skipTest: true,
  })).id;
  const grant = await (await detectMinnow()).connect();
  first.close();
  const second = mount(storage, globalThis.fetch, approve, { active: true }, 'https://second.example');
  const client = await detectMinnow();
  assert.equal(await client.getAllowance(), null);
  await assert.rejects(client.chat(prompt), { code: 'NOT_CONNECTED' });
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  second.close();
  const resumed = mount(storage, globalThis.fetch, approve);
  assert.deepEqual(await (await detectMinnow()).getAllowance(), grant);
  resumed.close();
});

test('a declined prompt uses no key and approval uses only the selected key', { timeout: 5000 }, async () => {
  let selectedKeyId;
  let allowPrompt = true;
  const calls = [];
  const keys = ['first', 'second'].map((label) => label + '-' + crypto.randomUUID());
  const wallet = mount({ local: store(), session: store() }, async (url, init) => {
    calls.push(new Headers(init.headers).get('authorization'));
    return fixture('openai', false);
  }, ({ kind }) => kind === 'connect'
    ? { approved: true, ...limits, selectedKeyId, approvalMode: 'per_request' }
    : { approved: allowPrompt });
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  for (const apiKey of keys) {
    selectedKeyId = (await wallet.rpc({
      type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey, skipTest: true,
    })).id;
  }
  const client = await detectMinnow();
  await client.connect();
  assert.equal((await client.chat(prompt)).message.content, 'Hello');
  assert.deepEqual(calls, ['Bearer ' + keys[1]]);
  allowPrompt = false;
  await assert.rejects(client.chat(prompt), { code: 'USER_REJECTED' });
  assert.deepEqual(calls, ['Bearer ' + keys[1]]);
  for (const key of keys) assert.equal(JSON.stringify(wallet.messages).includes(key), false);
  wallet.close();
});

test('an incomplete approval cannot create a grant from site suggestions', { timeout: 5000 }, async () => {
  let selectedKeyId;
  const wallet = mount({ local: store(), session: store() }, globalThis.fetch, () => ({
    approved: true, selectedKeyId,
  }));
  await wallet.rpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked: false });
  selectedKeyId = (await wallet.rpc({
    type: 'TEST_AND_ADD_KEY', provider: 'openai', apiKey: 'test-only-key', skipTest: true,
  })).id;
  const client = await detectMinnow();
  await assert.rejects(client.connect({ suggestedBudget: limits }), { code: 'INVALID_REQUEST' });
  assert.equal(await client.getAllowance(), null);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  wallet.close();
});
