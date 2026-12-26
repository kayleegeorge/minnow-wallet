# How Minnow works

Minnow is a browser wallet for AI keys. You add your API keys (Claude, Gemini, OpenAI, OpenRouter, or a
local Ollama) to the extension once. A web app asks Minnow for an answer, and **you** decide which key,
which model and how much it may spend. The app gets the answer back. It never gets the key.

The idea comes from crypto wallets: a dapp never receives your private key. It asks the wallet to act, and
you approve. Minnow does the same for AI inference, and it needs no server of its own.

This document describes what the code does today. [SECURITY.md](../SECURITY.md) covers the threat model and
how to report a vulnerability.

## The pieces

```mermaid
flowchart LR
  subgraph Page["Web page (untrusted)"]
    App["App code + @minnow/sdk"] --> Inpage["window.minnow (inpage.js)"]
  end
  subgraph Ext["Minnow extension"]
    Bridge["content.js (isolated world)"]
    Worker["Background service worker"]
    Vault[("Encrypted vault")]
    UI["Popup, settings, approval window"]
  end
  Providers["AI provider APIs"]

  Inpage <-- "window.postMessage" --> Bridge
  Bridge <-- "chrome.runtime port" --> Worker
  Vault --> Worker
  UI <--> Worker
  Worker -- "HTTPS, with your key" --> Providers
```

| Piece | Where it runs | What it may do |
|---|---|---|
| **App + SDK** (`@minnow/sdk`) | Inside the web page | Ask to connect, send chat requests, read the replies and its own allowance. It has no secrets. |
| **`inpage.js`** | The page's own JavaScript world | Exposes `window.minnow` and forwards messages. Treated as untrusted, because the page can tamper with it. |
| **`content.js`** | Chrome's isolated world for that tab | Relays messages to the worker. Checks that a message comes from the page's own window and is under 2 MB. Holds no secrets. |
| **Background worker** | The extension's service worker | The only place keys are decrypted. It checks every request, reserves budget, calls the provider and streams the answer back. |
| **Extension UI** | `chrome-extension://` pages | Unlock, keys, approvals and activity. A web page can't draw over these windows or script them. |

Pages and the worker run in separate processes, and Chrome tells the worker who is asking. That separation
is the security model.

## What happens on a request

1. **The app asks to connect** with `minnow.connect({ appName, suggestedBudget })`. Chrome tells the worker
   the caller's origin, for example `https://app.example.com`. The page can't fake this value.
2. **You approve in Minnow's own window.** It shows the real origin and lets you choose the key, the model,
   a session spending limit, how long the approval lasts (4 hours by default, 24 hours or 7 days), and
   whether to *Ask before every prompt*. The daily limit is twice the session limit, at least $0.50.
3. **The app sends a request.** It sends messages only: the page can't name a server, add headers or set a
   key. It may name a model only if your approval allows that model.
4. **The worker checks it.**
   - The request must come from the top-level page (not an iframe) of the tab you're looking at.
   - It must match an approval that is active and not expired.
   - It must fit the per-request caps: 131,072 input tokens (counted as below), 4,096 output tokens and 4 images.
   - It must stay within the rate limits: 20 requests a minute and 2 at once.
   - The worker builds the provider request from validated fields. It never forwards the page's JSON.
5. **It reserves the worst-case cost** before calling the provider: the full output allowance plus the
   input counted as UTF-8 bytes. No tokenizer makes more tokens than bytes, so text that tokenizes
   densely (Chinese, symbols) can't overrun the reservation. If that would pass your session or daily
   limit, or the approval's token totals, the request is refused. The reservation is saved, so a worker
   restart can't forget it.
6. **It calls the provider.** The key is decrypted for this call and sent only to that provider's fixed
   address, such as `https://api.anthropic.com`.
7. **It streams the answer back** through the same channel, then charges the real usage and releases the
   rest of the reservation. If the request is cancelled or cut off after it reached the provider, Minnow
   charges the reserved input plus any output already delivered. A non-streamed reply can't show how
   far it got, so a cancelled one is charged its full reservation. If the provider fails, the page sees
   only "Provider request failed." The details, scrubbed of anything that looks like a key, appear only
   in Minnow's Activity tab.

## Wire format

Pages and the extension exchange plain JSON in an envelope. This is the whole surface a page can reach:
eight message types, none of which carries a key, a URL or headers.

```ts
// page → extension, via window.postMessage
{
  channel: 'minnow:v1',
  direction: 'page-to-ext',
  payload: {
    type: 'CHAT_STREAM',
    requestId: 'r_8f2c…',
    request: {
      messages: [{ role: 'user', content: 'Explain DNS like I am five.' }],
      maxTokens: 1024, // optional, clamped to the site's cap
    },
  },
}

// extension → page, one per chunk (inside the same envelope)
{ type: 'STREAM_CHUNK', requestId: 'r_8f2c…', chunk: { type: 'text_delta', text: 'Imagine' } }
{ type: 'STREAM_CHUNK', requestId: 'r_8f2c…',
  chunk: { type: 'finish', finishReason: 'stop', usage: { inputTokens: 14, outputTokens: 212, … } } }
```

| Page → extension | Purpose |
|---|---|
| `CONNECT` | Ask for an allowance; opens the approval window |
| `GET_ALLOWANCE` | Read this site's own model, limits and spend |
| `REQUEST_ALLOWANCE_UPDATE` | Ask for more budget; you approve |
| `CHAT` / `CHAT_STREAM` | Run a conversation, whole or streamed |
| `ABORT` | Cancel one of this site's requests |
| `DISCONNECT`, `PING` | Drop the allowance; check the connection |

Stream chunks are `start`, `text_delta`, `reasoning_delta`, `tool_call_delta`, `finish` and `error`, the
same for every provider. Errors carry a stable code such as `BUDGET_EXCEEDED` or `WALLET_LOCKED`. All the
types live in [`packages/protocol/src/types.ts`](../packages/protocol/src/types.ts).

The SDK finds the wallet with an [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963)-style handshake: it
dispatches `minnow:requestProvider`, and the extension answers with `minnow:announceProvider`. It falls
back to `window.minnow`.

## Identifying the caller

A page can put anything in a message, so the worker never trusts what a message says about where it came
from. Every check uses what Chrome reports about the port:

- **Origin.** Allowances are keyed on `port.sender.origin`, which Chrome sets. Opaque and non-HTTP origins
  are refused; plain `http` is allowed only for localhost.
- **Top frame only.** Messages from iframes are refused, so an ad or embed can't borrow its parent's
  allowance.
- **Foreground only.** Inference runs only if the sending tab is the active tab in a focused window, so a
  background tab can't quietly spend your budget.

Allowances belong to one origin. `app.example.com` and `example.com` are different sites, and neither can
see the other's allowance or activity.

## Keys at rest

Keys are encrypted with Web Crypto:

```
salt      ← random(16 bytes)
K         ← PBKDF2-SHA256(passphrase, salt, 600 000 iterations)   // AES-256 key

for each API key:
  iv      ← random(12 bytes)
  record  ← AES-256-GCM(K, iv, apiKey, aad = provider ‖ ":" ‖ keyId)

verifier  ← AES-256-GCM(K, iv′, "minnow-vault-ok-v1", aad = "minnow:verifier")
```

- **`K` is never stored.** Unlocking derives it again and decrypts the verifier to tell a wrong passphrase
  from a right one.
- **The additional data binds each record to its provider and ID,** so an encrypted record moved under
  another provider fails to decrypt.
- **New passphrases need at least 15 characters.** 600,000 iterations slows guessing, but a short
  passphrase is still the weakest link.
- **While unlocked,** `K` lives in `chrome.storage.session`, which is memory only. The vault locks after 30
  minutes without key use by default (a site request Minnow lets through counts as use), and locking
  cancels running requests.
- **Everything stays in this browser profile,** in `chrome.storage.local`. Nothing goes to sync storage or
  a server.

An optional *Stay unlocked* setting stores `K` wrapped under a second random key in the same profile. It
survives restarts, but anyone who can copy your profile can then decrypt your keys. It's off by default.
Turning it off locks Minnow, and the next unlock derives a new `K` from a fresh salt and re-encrypts every
key, so a copy taken while it was on can't open keys added later.

## Spending controls

Budgets are enforced before a request is sent, not after it's billed:

```
reserve  = est_input_tokens × price_in  +  max_output_tokens × price_out

if spent + reserved + reserve > limit:   refuse (BUDGET_EXCEEDED)
else:                                    reserved += reserve, then send

on finish:  spent += actual_cost;  reserved −= reserve
```

Every check-and-reserve runs through one queue, so concurrent requests can't each pass the check against the
same headroom.

| Control | Default |
|---|---|
| Session and daily limits | The session limit you approve (apps may suggest one; otherwise $0.25). The daily limit is twice that, at least $0.50. |
| Total tokens per approval | 250,000 input and 50,000 output, independent of USD estimates |
| Per request | 131,072 input tokens (counted as UTF-8 bytes, an upper bound), 4,096 output tokens, 4 images |
| Rate | 20 requests a minute, 2 at once |
| Runaway loops | A 6th identical prompt, or a 9th request, within 5 seconds pauses the site |
| Approval mode | Automatic within limits, or *Ask before every prompt* |

Dollar figures come from a price table in [`packages/protocol/src/pricing.ts`](../packages/protocol/src/pricing.ts),
so they're estimates. For a hard ceiling, also use a provider key with its own spending cap, such as an
OpenRouter key with a credit limit.

## Provider egress

Each key goes to exactly one host, fixed by its provider. A page never supplies a destination.

| Provider | Only host the key is sent to |
|---|---|
| Anthropic | `api.anthropic.com` |
| Google Gemini | `generativelanguage.googleapis.com` |
| OpenAI | `api.openai.com` |
| OpenRouter | `openrouter.ai` |
| Ollama | `localhost:11434` by default, or an endpoint you set in the extension |

Requests use `redirect: 'error'`, so a redirect can't carry the key elsewhere, and `credentials: 'omit'` and
`referrerPolicy: 'no-referrer'` keep cookies and page URLs out. Custom endpoints must be HTTPS or localhost,
and cloud metadata addresses are blocked. The manifest asks only for `storage` and `alarms`,
plus host access to these addresses.

## For developers

```ts
import { detectMinnow } from '@minnow/sdk';

const minnow = await detectMinnow(); // null if the extension isn't installed
await minnow.connect({ appName: 'My app', suggestedBudget: { maxUsdPerSession: 0.5 } });

for await (const chunk of minnow.stream({ messages: [{ role: 'user', content: 'Hi!' }] })) {
  if (chunk.type === 'text_delta') output.textContent += chunk.text;
}
```

There's no model in that request. Each request uses the model the user picked, so the app works with any
provider the user pays for. Apps that use the OpenAI JavaScript SDK can keep it:

```ts
import OpenAI from 'openai';
import { createMinnowFetch } from '@minnow/openai';

const openai = new OpenAI({ apiKey: 'unused', dangerouslyAllowBrowser: true, fetch: createMinnowFetch() });
await openai.chat.completions.create({ model: 'default', messages: [{ role: 'user', content: 'Hi!' }] });
```

Pass `model: 'default'`, which means the user's model. Any other model name is refused unless it is the
one the user approved.

Errors arrive as a `MinnowError` with a stable `code`, such as `BUDGET_EXCEEDED`, `WALLET_LOCKED`,
`MODEL_NOT_ALLOWED` or `PROVIDER_ERROR`, so an app can explain what happened and offer a fix, for example
`requestAllowanceUpdate()` to ask for a higher limit.

## Check it yourself

- **Network:** open the extension's service worker from `chrome://extensions` (*Inspect views*). Its only
  outgoing requests go to the providers you added.
- **Permissions:** read [`extension/public/manifest.json`](../extension/public/manifest.json).
- **Tests:** `pnpm verify:wallet` runs the built extension against a simulated Chrome and provider with fake
  keys. It checks that keys never reach page messages, that sites are kept apart, and that budgets, locking
  and key removal behave as described here.
