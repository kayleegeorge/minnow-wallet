# Minnow

A tiny AI wallet. Minnow is a Chrome extension that keeps your AI API keys (OpenRouter, Anthropic, Gemini, OpenAI, Ollama) in an encrypted local vault and lets websites use them, within spending limits you set, without ever seeing the keys.

- [Install from the Chrome Web Store](https://chromewebstore.google.com/detail/minnow/fpndlbpcagpdonmclgblobkofgoghijd)
- [Blog post: how it works](https://kayleegeorge.github.io/blog/minnow-wallet/)
- [Architecture and wire format](docs/ARCHITECTURE.md)
- [Threat model and reporting a vulnerability](SECURITY.md)

## Repository

| Path | Package | What it is |
|---|---|---|
| `extension/` | `@minnow/extension` | The Manifest V3 wallet: vault, approval UI, provider calls |
| `packages/protocol/` | `@minnow/protocol` | Types, validation and pricing shared by the wallet and the SDK |
| `packages/sdk/` | `@minnow/sdk` | Lets a web page find the wallet, connect, and send chat requests |
| `packages/adapter-openai/` | `@minnow/openai` | A `fetch` replacement so OpenAI-style clients run through Minnow |

## Using the SDK

```ts
import { detectMinnow } from '@minnow/sdk';

const minnow = await detectMinnow();
if (!minnow) throw new Error('Install Minnow first');

await minnow.connect({ appName: 'My app', suggestedBudget: { maxUsdPerSession: 0.25 } });
const reply = await minnow.chat({ messages: [{ role: 'user', content: 'Say hello' }] });
console.log(reply.message.content);
```

The packages aren't on npm yet. Until they are, build them here and install the output of `pnpm pack` from `packages/protocol` and `packages/sdk`.

## Development

Requires Node 20+ and pnpm 9.

```bash
pnpm install
pnpm build          # all packages, then the extension into extension/dist
pnpm typecheck
pnpm test
pnpm verify:wallet  # runs the built extension end to end with Chrome and providers simulated
```

To try the extension, open `chrome://extensions`, turn on Developer mode, and load `extension/dist` as an unpacked extension.

## License

[MIT](LICENSE)
