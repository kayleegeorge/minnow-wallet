import { describe, expect, it, vi } from 'vitest';
import { MinnowError } from '@minnow/protocol';
import { MemoryStorageBackend } from './storage.js';
import { KeyVault, VAULT_STORAGE_KEY, type PersistedVaultState } from './vault.js';

describe('KeyVault', () => {
  it('requires a longer new passphrase and initializes the vault only once', async () => {
    const vault = new KeyVault(new MemoryStorageBackend(), { iterations: 10_000 });
    await expect(vault.initialize('too short')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await vault.isInitialized()).toBe(false);
    const first = vault.initialize('first synthetic passphrase');
    const second = vault.initialize('second synthetic passphrase');
    await first;
    await expect(second).rejects.toThrow('already exists');
    await vault.lock();
    await vault.unlock('first synthetic passphrase');
  });

  it('checks idle time at key use even when the browser alarm has not run', async () => {
    const onLock = vi.fn(async () => {});
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000, onLock });
    await vault.initialize('test idle passphrase');
    const key = await vault.addKey({ provider: 'openai', apiKey: 'synthetic test key' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    try {
      await expect(vault.getDecryptedSecret(key.id)).rejects.toMatchObject({ code: 'WALLET_LOCKED' });
      expect(await vault.isUnlocked()).toBe(false);
      expect(onLock).toHaveBeenCalledOnce();
      expect(storage.session.size).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('orders a manual lock after pending vault writes, including persistent unlock', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });
    await vault.initialize('session ordering test');
    await Promise.all([vault.updateSettings({ stayUnlocked: true }), vault.lock()]);
    expect(storage.session.size).toBe(0);
    expect(storage.local.get(VAULT_STORAGE_KEY)).not.toHaveProperty('stayUnlockedBundle');
    expect(await vault.isUnlocked()).toBe(false);
  });

  it('encrypts and decrypts API keys roundtrip without storing plaintext in local storage', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });

    expect(await vault.isInitialized()).toBe(false);
    await vault.initialize('my-secret-passphrase', 'coral', false);
    expect(await vault.isInitialized()).toBe(true);
    expect(await vault.isUnlocked()).toBe(true);

    const secret = 'sk-ant-api03-super-secret-value-9876543210';
    const meta = await vault.addKey({
      provider: 'anthropic',
      apiKey: secret,
      label: 'My Claude Key',
    });

    expect(meta.provider).toBe('anthropic');
    expect(meta.maskedKey).toBe('sk-ant-••••3210');

    const serializedLocal = JSON.stringify(Object.fromEntries(storage.local.entries()));
    expect(serializedLocal).not.toContain(secret);
    expect(serializedLocal).not.toContain('super-secret-value');

    const decrypted = await vault.getDecryptedSecret(meta.id);
    expect(decrypted.apiKey).toBe(secret);
    expect(decrypted.metadata.id).toBe(meta.id);
  });

  it('rejects wrong passphrase on unlock', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });

    await vault.initialize('correct-horse-battery', 'teal');
    await vault.lock();
    expect(await vault.isUnlocked()).toBe(false);

    await expect(vault.unlock('wrong-passphrase')).rejects.toThrow(MinnowError);
    expect(await vault.isUnlocked()).toBe(false);

    await vault.unlock('correct-horse-battery');
    expect(await vault.isUnlocked()).toBe(true);
  });

  it('detects AAD tampering if a ciphertext record is swapped or provider/id is modified', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });

    await vault.initialize('vault-pass-1234', 'indigo');
    const keyA = await vault.addKey({
      provider: 'openai',
      apiKey: 'sk-proj-openai-key-111122223333',
    });
    const keyB = await vault.addKey({
      provider: 'anthropic',
      apiKey: 'sk-ant-anthropic-key-444455556666',
    });

    // Tamper: copy keyB's ciphertext + IV into keyA's slot (AAD mismatch!)
    const rawState = storage.local.get(VAULT_STORAGE_KEY) as PersistedVaultState;
    rawState.keys[keyA.id]!.ctB64 = rawState.keys[keyB.id]!.ctB64;
    rawState.keys[keyA.id]!.ivB64 = rawState.keys[keyB.id]!.ivB64;
    storage.local.set(VAULT_STORAGE_KEY, rawState);

    await expect(vault.getDecryptedSecret(keyA.id)).rejects.toThrow(/integrity verification failed/i);
  });

  it('enforces lock/unlock lifecycle and redaction secret listing', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });

    await vault.initialize('pass-lock-test-2026', 'emerald', false);
    const meta = await vault.addKey({
      provider: 'gemini',
      apiKey: 'AIzaSyTestSecretKey1234567890',
    });

    expect(await vault.getAllSecretValuesForRedaction()).toContain('AIzaSyTestSecretKey1234567890');

    await vault.lock();
    expect(await vault.isUnlocked()).toBe(false);
    expect(await vault.getAllSecretValuesForRedaction()).toEqual([]);
    await expect(vault.getDecryptedSecret(meta.id)).rejects.toMatchObject({
      code: 'WALLET_LOCKED',
    });
    await expect(vault.updateSettings({ autoLockMinutes: 5 })).rejects.toMatchObject({
      code: 'WALLET_LOCKED',
    });

    await vault.unlock('pass-lock-test-2026');
    expect(await vault.isUnlocked()).toBe(true);
    const recovered = await vault.getDecryptedSecret(meta.id);
    expect(recovered.apiKey).toBe('AIzaSyTestSecretKey1234567890');
  });

  it('defaults to session-only unlock and locks after 30 idle minutes', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });
    await vault.initialize('session-only-pass', 'teal');
    expect(await vault.getSettings()).toMatchObject({ stayUnlocked: false, autoLockMinutes: 30 });
    expect(await vault.checkAutoLock(Date.now() + 30 * 60_000)).toBe(true);
    expect(await vault.isUnlocked()).toBe(false);
  });

  it('restores an opted-in wallet across sessions until explicitly locked', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });
    await vault.initialize('remember-me-pass', 'teal', true);
    storage.session.clear();
    expect(await vault.isUnlocked()).toBe(true);
    expect(await vault.checkAutoLock(Date.now() + 31 * 60_000)).toBe(false);
    await vault.lock();
    expect(await vault.isUnlocked()).toBe(false);
    expect(storage.local.get(VAULT_STORAGE_KEY)).not.toHaveProperty('stayUnlockedBundle');
  });

  it('rotates the master key after Stay unlocked is turned off', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage, { iterations: 10_000 });
    await vault.initialize('remember-me-pass', 'teal', true);
    const key = await vault.addKey({ provider: 'openai', apiKey: 'example-provider-key' });
    const exposed = structuredClone(storage.local.get(VAULT_STORAGE_KEY)) as PersistedVaultState;

    await vault.updateSettings({ stayUnlocked: false });
    expect(await vault.isUnlocked()).toBe(false);
    await vault.unlock('remember-me-pass');

    const rotated = storage.local.get(VAULT_STORAGE_KEY) as PersistedVaultState;
    expect(rotated.saltB64).not.toBe(exposed.saltB64);
    expect(rotated.keys[key.id]!.ctB64).not.toBe(exposed.keys[key.id]!.ctB64);
    expect(rotated).not.toHaveProperty('rekeyOnUnlock');
    expect(rotated).not.toHaveProperty('stayUnlockedBundle');
    expect((await vault.getDecryptedSecret(key.id)).apiKey).toBe('example-provider-key');

    // The next unlock uses the new key without rotating again.
    await vault.lock();
    await vault.unlock('remember-me-pass');
    expect((storage.local.get(VAULT_STORAGE_KEY) as PersistedVaultState).saltB64).toBe(rotated.saltB64);
  });

  it('uses 600,000 PBKDF2 iterations by default', async () => {
    const storage = new MemoryStorageBackend();
    const vault = new KeyVault(storage); // uses DEFAULT_PBKDF2_ITERATIONS = 600_000
    await vault.initialize('production-strength-pass', 'gold');

    const rawState = storage.local.get(VAULT_STORAGE_KEY) as PersistedVaultState;
    expect(rawState.iterations).toBe(600_000);

    await vault.lock();
    await vault.unlock('production-strength-pass');
    expect(await vault.isUnlocked()).toBe(true);
  });
});
