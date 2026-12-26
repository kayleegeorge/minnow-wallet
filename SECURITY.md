# Security

Minnow holds people's AI API keys, so security reports are very welcome.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and choose **Report a
vulnerability**. Don't open a public issue for anything that could expose keys or let a site spend past its
limits.

Include the Minnow version (from `chrome://extensions`), what you did, what happened, and what you expected.
Use test keys in any example, never real ones.

## Threat model

Minnow's goals:

1. **Key confidentiality.** No message a page can receive contains a key or anything derived from one.
2. **Bounded spend.** A site can't spend past the limits you approved, even with many requests at once.
3. **Isolation between sites.** A site sees only its own allowance and activity.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the code meets them.

### What a connected site can do

- Send prompts on your account, within the limits you approved, and read the replies.
- Read its own allowance: model, limits and spend.
- Ask for a higher limit, which opens Minnow's approval window again.

### What it can't do

- **Read your key.** No message type returns it, and provider errors reach the page only as "Provider
  request failed."
- **Send your key anywhere else.** Each key goes only to its provider's fixed address, and redirects are
  refused.
- **Spend past its limits.** Each request reserves its worst-case cost before it's sent.
- **Run from a background tab or an embedded frame.**
- **See your other keys, other sites or your activity.**
- **Use your keys once you lock Minnow, revoke the site or the approval expires.** (A site can still ask to
  connect, which only opens Minnow's approval window.)

### Out of scope

- **An approved site misusing its allowance.** Within your limits it can send prompts you wouldn't and keep
  the replies. For unfamiliar sites, turn on *Ask before every prompt* when you connect.
- **Third-party scripts on an approved site.** Every script on that origin shares its allowance.
- **What providers see.** Your prompts go to the provider and are billed to your account; that's how API
  keys work. A custom endpoint you configure receives the key you use with it.
- **A compromised computer, browser or extension update.** No extension can defend against these.
- **Exact billing.** Dollar limits are estimates from a built-in price table. Use a provider-side spending
  cap for a hard ceiling.
- **Stay unlocked.** With this setting on, anyone who can copy your browser profile can decrypt your keys.
  It's off by default. Turning it off rotates the encryption key at your next unlock.

## Known limits

- **No independent audit yet.**
- **The foreground check happens when a request starts,** not for its whole duration.
- **Key redaction in error messages is best effort.** It removes known key values and key-shaped strings.
- **Rate and loop counters live in memory,** so they reset when Chrome restarts the service worker.
  Budget reservations are saved and survive restarts.
- **Custom Ollama endpoints count as free,** even if their operator charges.

## Testing

`pnpm verify:wallet` runs the built extension scripts in separate Node contexts with Web Crypto and fake keys.
Chrome's storage, tabs, messaging, windows and approval decisions are simulated, as are the provider HTTP
responses. It covers all five providers, streaming and cancellation, error scrubbing, site isolation,
approvals, budgets, locking, key removal and service-worker restarts, and it checks the manifest's
permissions and content security policy. It doesn't exercise real Chrome isolation or real provider billing.
