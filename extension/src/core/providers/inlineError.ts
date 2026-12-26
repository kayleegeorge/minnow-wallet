/**
 * Providers sometimes report a failure inside a successful (200) reply or mid-stream, as
 * {"error": {...}}. Turn that into the same "HTTP <code>: <json>" shape as a failed response,
 * so it is described and scrubbed the same way.
 */
export function inlineProviderError(payload: unknown): Error | null {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return null;
  const error = (payload as { error: unknown }).error;
  if (!error) return null;
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const status = typeof code === 'number' && code >= 400 && code < 600 ? code : 502;
  return new Error(`HTTP ${status}: ${JSON.stringify({ error }).slice(0, 500)}`);
}
