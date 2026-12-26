const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-or-v1-[A-Za-z0-9_-]{8,}/g,
  /sk-proj-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /x-api-key['":\s=]+[A-Za-z0-9._-]{8,}/gi,
];

/**
 * Scrubs API key patterns and any known vault secret strings before an error
 * message ever leaves the extension background worker.
 */
export function redactSecrets(input: string, knownSecrets: string[] = []): string {
  let result = input;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      result = result.split(trimmed).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

/**
 * Masks an API key for display in the wallet UI (never returns the full key).
 */
export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return 'No key';
  if (trimmed.length <= 8) return '••••' + trimmed.slice(-2);
  const prefix = trimmed.startsWith('sk-ant-')
    ? 'sk-ant-'
    : trimmed.startsWith('sk-or-')
      ? 'sk-or-'
      : trimmed.startsWith('AIza')
        ? 'AIza'
        : trimmed.startsWith('sk-')
          ? 'sk-'
          : trimmed.slice(0, 3);
  return `${prefix}••••${trimmed.slice(-4)}`;
}
