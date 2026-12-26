export const MIN_PASSPHRASE_LENGTH = 15;

export function validNewPassphrase(value: string): boolean {
  return typeof value === 'string' && Array.from(value.trim()).length >= MIN_PASSPHRASE_LENGTH;
}
