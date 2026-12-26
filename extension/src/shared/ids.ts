/** A random ID such as `key_3f9a…`, 16 hex characters after the prefix. */
export function randomId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
