import { redactSecrets } from '@minnow/protocol';

const STATUS_HINTS: Record<number, string> = {
  400: 'Request rejected',
  401: 'Key was rejected',
  402: 'Out of credit',
  403: 'Key not allowed to do this',
  404: 'Model not found',
  408: 'Provider timed out',
  413: 'Request too large',
  429: 'Rate limited or out of quota',
  500: 'Provider had an error',
  502: 'Provider is unavailable',
  503: 'Provider is unavailable',
  504: 'Provider timed out',
};

function findMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || !value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
  for (const key of ['error', 'detail', 'details']) {
    const inner = obj[key];
    if (typeof inner === 'string' && inner.trim()) return inner.trim();
    const found = Array.isArray(inner) ? findMessage(inner[0], depth + 1) : findMessage(inner, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Turns a raw provider failure ("HTTP 402: {json}") into one readable line for the Activity tab,
 * e.g. "Out of credit (402): This request requires more credits". Keys are scrubbed and it is capped.
 */
export function describeProviderError(raw: string, secrets: string[] = []): string {
  let text = raw.trim();
  const match = /^HTTP (\d{3}):\s*([\s\S]*)$/.exec(text);
  if (match) {
    const status = Number(match[1]);
    const body = match[2]!.trim();
    let detail = body;
    try {
      detail = findMessage(JSON.parse(body)) ?? body;
    } catch {
      // Body was cut off or isn't JSON: keep it as text.
    }
    const hint = STATUS_HINTS[status] ?? (status >= 500 ? 'Provider had an error' : 'Request failed');
    text = detail && !detail.startsWith('{') ? `${hint} (${status}): ${detail}` : `${hint} (${status})`;
  }
  // Plain words for failures that never got an HTTP answer.
  if (/^(Failed to fetch|fetch failed|NetworkError|Load failed)/i.test(text)) {
    text = "Couldn't reach the provider (offline, blocked, or wrong address)";
  } else if (/redirect/i.test(text) && /fetch|TypeError/i.test(text)) {
    text = 'The provider tried to redirect the request, which Minnow blocks';
  } else if (/^(Unexpected token|Unexpected end of JSON|JSON\.parse|SyntaxError)/i.test(text)) {
    text = "The provider sent a reply Minnow couldn't read";
  }
  text = redactSecrets(text.replace(/\s+/g, ' '), secrets.filter(Boolean));
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}
