import { MIN_PASSPHRASE_LENGTH, validNewPassphrase } from '../shared/passphrase.js';
import { SerialQueue } from './serialQueue.js';
import {
  MinnowError,
  PROVIDERS,
  maskApiKey,
  validateCustomEndpointUrl,
  type MinnowBadgeColor,
  type ProviderId,
  type ProviderKeyMetadata,
} from '@minnow/protocol';
import type { StorageBackend } from './storage.js';
import { randomId } from '../shared/ids.js';

export const VAULT_STORAGE_KEY = 'minnow_vault_v1';
export const VAULT_SESSION_KEY = 'minnow_vault_session_v1';
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
const VERIFIER_PLAINTEXT = 'minnow-vault-ok-v1';
const VERIFIER_AAD = 'minnow:verifier';
const STAY_UNLOCKED_AAD = 'minnow:stay-unlocked';

interface EncryptedKeyRecord {
  metadata: ProviderKeyMetadata;
  ivB64: string;
  ctB64: string;
}

export interface PersistedVaultState {
  version: 1;
  saltB64: string;
  iterations: number;
  verifier: {
    ivB64: string;
    ctB64: string;
  };
  badgeColor: MinnowBadgeColor;
  autoLockMinutes: number;
  stayUnlocked: boolean;
  /** The profile holds both the wrapped key and its wrapping key. Persistence requires opt-in. */
  stayUnlockedBundle?: {
    wrapKeyB64: string;
    ivB64: string;
    wrappedMasterB64: string;
  };
  keys: Record<string, EncryptedKeyRecord>;
  /**
   * Set when Stay unlocked is turned off. Copies of the profile from while it was on hold the master
   * key, so the next unlock derives a new one from a fresh salt and re-encrypts everything with it.
   */
  rekeyOnUnlock?: true;
}

interface SessionVaultState {
  masterKeyB64: string;
  unlockedAt: number;
  lastActiveAt: number;
}

interface AddKeyInput {
  provider: ProviderId;
  apiKey: string;
  label?: string;
  baseUrl?: string;
  defaultModel?: string;
  lastTestedAt?: number;
}

interface VaultOptions {
  iterations?: number;
  onLock?: () => Promise<void>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

function makeKeyAad(provider: ProviderId, keyId: string): Uint8Array<ArrayBuffer> {
  return utf8Bytes(`${provider}:${keyId}`);
}

async function deriveMasterKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const baseKey = await subtle.importKey('raw', utf8Bytes(passphrase), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

async function importRawAesKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
}

async function exportRawKeyB64(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', key));
  return bytesToBase64(raw);
}

async function aesGcmEncrypt(
  key: CryptoKey,
  plaintext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<{ ivB64: string; ctB64: string }> {
  const iv = randomBytes(12);
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    plaintext,
  );
  return {
    ivB64: bytesToBase64(iv),
    ctB64: bytesToBase64(new Uint8Array(ct)),
  };
}

async function decryptKeyRecord(masterKey: CryptoKey, record: EncryptedKeyRecord): Promise<string> {
  const { provider, id } = record.metadata;
  const plaintext = await aesGcmDecrypt(masterKey, record.ivB64, record.ctB64, makeKeyAad(provider, id));
  return new TextDecoder().decode(plaintext);
}

async function aesGcmDecrypt(
  key: CryptoKey,
  ivB64: string,
  ctB64: string,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = base64ToBytes(ivB64);
  const ct = base64ToBytes(ctB64);
  const pt = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    ct,
  );
  return new Uint8Array(pt);
}

export class KeyVault {
  private readonly queue = new SerialQueue();
  private readonly onLock?: () => Promise<void>;
  private readonly storage: StorageBackend;
  private readonly iterations: number;

  constructor(storage: StorageBackend, options: VaultOptions = {}) {
    this.storage = storage;
    this.onLock = options.onLock;
    this.iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  }

  private async loadVaultState(): Promise<PersistedVaultState | null> {
    const data = await this.storage.getLocal<Record<string, unknown>>(VAULT_STORAGE_KEY);
    const raw = data[VAULT_STORAGE_KEY] as PersistedVaultState | undefined;
    return raw ?? null;
  }

  private async saveVaultState(state: PersistedVaultState): Promise<void> {
    await this.storage.setLocal({ [VAULT_STORAGE_KEY]: state });
  }

  private async loadSessionState(): Promise<SessionVaultState | null> {
    const data = await this.storage.getSession<Record<string, unknown>>(VAULT_SESSION_KEY);
    const raw = data[VAULT_SESSION_KEY] as SessionVaultState | undefined;
    return raw ?? null;
  }

  private async saveSessionKey(masterKey: CryptoKey): Promise<void> {
    const now = Date.now();
    const session: SessionVaultState = {
      masterKeyB64: await exportRawKeyB64(masterKey),
      unlockedAt: now,
      lastActiveAt: now,
    };
    await this.storage.setSession({ [VAULT_SESSION_KEY]: session });
  }

  private async buildStayUnlockedBundle(
    masterKey: CryptoKey,
  ): Promise<NonNullable<PersistedVaultState['stayUnlockedBundle']>> {
    const wrapRaw = randomBytes(32);
    const wrapKey = await importRawAesKey(wrapRaw);
    const masterRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', masterKey));
    const enc = await aesGcmEncrypt(wrapKey, masterRaw, utf8Bytes(STAY_UNLOCKED_AAD));
    return {
      wrapKeyB64: bytesToBase64(wrapRaw),
      ivB64: enc.ivB64,
      wrappedMasterB64: enc.ctB64,
    };
  }

  private async getActiveMasterKey(state: PersistedVaultState | null): Promise<CryptoKey | null> {
    if (!state) return null;
    const session = await this.loadSessionState();
    if (session?.masterKeyB64) {
      // Alarms may be delayed while the browser or device is asleep.
      if (await this.expireSession(state, session, Date.now())) return null;
      return importRawAesKey(base64ToBytes(session.masterKeyB64));
    }

    if (state.stayUnlocked && state.stayUnlockedBundle) {
      try {
        const wrapKey = await importRawAesKey(base64ToBytes(state.stayUnlockedBundle.wrapKeyB64));
        const masterBytes = await aesGcmDecrypt(
          wrapKey,
          state.stayUnlockedBundle.ivB64,
          state.stayUnlockedBundle.wrappedMasterB64,
          utf8Bytes(STAY_UNLOCKED_AAD),
        );
        const masterKey = await importRawAesKey(masterBytes);
        await this.saveSessionKey(masterKey);
        return masterKey;
      } catch {
        return null;
      }
    }

    return null;
  }

  /** Loads the vault and its master key, or throws WALLET_LOCKED with `lockedMessage`. */
  private async requireUnlocked(
    lockedMessage: string,
  ): Promise<{ state: PersistedVaultState; masterKey: CryptoKey }> {
    const state = await this.loadVaultState();
    if (!state) {
      throw new MinnowError('WALLET_LOCKED', 'Wallet is not initialized.');
    }
    const masterKey = await this.getActiveMasterKey(state);
    if (!masterKey) {
      throw new MinnowError('WALLET_LOCKED', lockedMessage);
    }
    return { state, masterKey };
  }

  async isInitialized(): Promise<boolean> {
    return (await this.loadVaultState()) !== null;
  }

  isUnlocked = this.queue.wrap(async (): Promise<boolean> => {
    const key = await this.getActiveMasterKey(await this.loadVaultState());
    return key !== null;
  });

  async getSettings(): Promise<{
    initialized: boolean;
    badgeColor: MinnowBadgeColor;
    autoLockMinutes: number;
    stayUnlocked: boolean;
  }> {
    const state = await this.loadVaultState();
    if (!state) {
      return {
        initialized: false,
        badgeColor: 'teal',
        autoLockMinutes: 30,
        stayUnlocked: false,
      };
    }
    return {
      initialized: true,
      badgeColor: state.badgeColor,
      autoLockMinutes: state.autoLockMinutes,
      stayUnlocked: state.stayUnlocked,
    };
  }

  updateSettings = this.queue.wrap(async (patch: {
    badgeColor?: MinnowBadgeColor;
    autoLockMinutes?: number;
    stayUnlocked?: boolean;
  }): Promise<void> => {
    const { state, masterKey } = await this.requireUnlocked('Unlock Minnow to change wallet settings.');

    if (patch.badgeColor) {
      state.badgeColor = patch.badgeColor;
    }
    if (typeof patch.autoLockMinutes === 'number' && Number.isFinite(patch.autoLockMinutes)) {
      state.autoLockMinutes = Math.max(0, Math.min(1440, Math.floor(patch.autoLockMinutes)));
    }
    const turningOffStayUnlocked = patch.stayUnlocked === false && state.stayUnlocked;
    if (typeof patch.stayUnlocked === 'boolean') {
      state.stayUnlocked = patch.stayUnlocked;
      if (patch.stayUnlocked) {
        state.stayUnlockedBundle = await this.buildStayUnlockedBundle(masterKey);
      } else {
        delete state.stayUnlockedBundle;
      }
    }

    if (turningOffStayUnlocked) state.rekeyOnUnlock = true;
    await this.saveVaultState(state);
    if (turningOffStayUnlocked) {
      // A new master key needs the passphrase, so lock now and rotate the key at the next unlock.
      await this.lockNow(state);
      return;
    }
    await this.touchActivity();
  });

  initialize = this.queue.wrap(async (
    passphrase: string,
    badgeColor: MinnowBadgeColor = 'teal',
    stayUnlocked: boolean = false,
  ): Promise<void> => {
    if (await this.isInitialized()) {
      throw new MinnowError('INVALID_REQUEST', 'Wallet already exists. Unlock it to continue.');
    }
    if (!validNewPassphrase(passphrase)) {
      throw new MinnowError('INVALID_REQUEST', `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`);
    }

    const salt = randomBytes(16);
    const masterKey = await deriveMasterKey(passphrase, salt, this.iterations);
    const verifier = await aesGcmEncrypt(
      masterKey,
      utf8Bytes(VERIFIER_PLAINTEXT),
      utf8Bytes(VERIFIER_AAD),
    );

    const state: PersistedVaultState = {
      version: 1,
      saltB64: bytesToBase64(salt),
      iterations: this.iterations,
      verifier,
      badgeColor,
      autoLockMinutes: 30,
      stayUnlocked,
      keys: {},
    };

    if (stayUnlocked) {
      state.stayUnlockedBundle = await this.buildStayUnlockedBundle(masterKey);
    }

    await this.saveVaultState(state);
    await this.saveSessionKey(masterKey);
  });

  unlock = this.queue.wrap(async (passphrase: string): Promise<void> => {
    const state = await this.loadVaultState();
    if (!state) {
      throw new MinnowError('WALLET_LOCKED', 'Wallet is not initialized.');
    }

    const salt = base64ToBytes(state.saltB64);
    let masterKey = await deriveMasterKey(passphrase, salt, state.iterations);

    try {
      const decrypted = await aesGcmDecrypt(
        masterKey,
        state.verifier.ivB64,
        state.verifier.ctB64,
        utf8Bytes(VERIFIER_AAD),
      );
      const text = new TextDecoder().decode(decrypted);
      if (text !== VERIFIER_PLAINTEXT) {
        throw new Error('Verifier mismatch');
      }
    } catch {
      throw new MinnowError('WALLET_LOCKED', 'Incorrect passphrase.');
    }

    if (state.rekeyOnUnlock) {
      masterKey = await this.rekey(state, masterKey, passphrase);
    }
    await this.saveSessionKey(masterKey);

    if (state.stayUnlocked) {
      state.stayUnlockedBundle = await this.buildStayUnlockedBundle(masterKey);
      await this.saveVaultState(state);
    }
  });

  /** Re-encrypts the vault under a key derived from a fresh salt, and saves it. Returns the new key. */
  private async rekey(state: PersistedVaultState, oldKey: CryptoKey, passphrase: string): Promise<CryptoKey> {
    const salt = randomBytes(16);
    const newKey = await deriveMasterKey(passphrase, salt, this.iterations);
    const keys: Record<string, EncryptedKeyRecord> = {};
    for (const [id, record] of Object.entries(state.keys)) {
      const secret = await decryptKeyRecord(oldKey, record);
      const { provider } = record.metadata;
      keys[id] = { ...record, ...(await aesGcmEncrypt(newKey, utf8Bytes(secret), makeKeyAad(provider, id))) };
    }
    state.saltB64 = bytesToBase64(salt);
    state.iterations = this.iterations;
    state.verifier = await aesGcmEncrypt(newKey, utf8Bytes(VERIFIER_PLAINTEXT), utf8Bytes(VERIFIER_AAD));
    state.keys = keys;
    delete state.rekeyOnUnlock;
    await this.saveVaultState(state);
    return newKey;
  }

  lock = this.queue.wrap(async (): Promise<void> => {
    await this.lockNow(await this.loadVaultState());
  });

  private async lockNow(state: PersistedVaultState | null): Promise<void> {
    if (state?.stayUnlockedBundle) {
      delete state.stayUnlockedBundle;
      await this.saveVaultState(state);
    }
    await this.storage.removeSession(VAULT_SESSION_KEY);
    await this.onLock?.();
  }

  private async touchActivity(): Promise<void> {
    const session = await this.loadSessionState();
    if (!session) return;
    session.lastActiveAt = Date.now();
    await this.storage.setSession({ [VAULT_SESSION_KEY]: session });
  }

  private async expireSession(
    state: PersistedVaultState, session: SessionVaultState, now: number,
  ): Promise<boolean> {
    if (state.stayUnlocked || state.autoLockMinutes <= 0) return false;
    if (now - session.lastActiveAt < state.autoLockMinutes * 60_000) return false;
    await this.lockNow(state);
    return true;
  }

  checkAutoLock = this.queue.wrap(async (now: number = Date.now()): Promise<boolean> => {
    const state = await this.loadVaultState();
    const session = await this.loadSessionState();
    if (!state || !session) return false;
    return this.expireSession(state, session, now);
  });

  addKey = this.queue.wrap(async (input: AddKeyInput): Promise<ProviderKeyMetadata> => {
    const { state, masterKey } = await this.requireUnlocked('Unlock Minnow to add a key.');

    const descriptor = PROVIDERS[input.provider];
    if (!descriptor) {
      throw new MinnowError('INVALID_REQUEST', `Unknown provider: ${input.provider}`);
    }

    const trimmedSecret = input.apiKey.trim();
    if (descriptor.requiresApiKey && !trimmedSecret) {
      throw new MinnowError('INVALID_REQUEST', `${descriptor.name} requires an API key.`);
    }

    let normalizedBaseUrl: string | undefined;
    if (input.provider === 'ollama') {
      const rawUrl = (input.baseUrl ?? descriptor.officialBaseUrl).trim();
      const parsed = validateCustomEndpointUrl(rawUrl);
      normalizedBaseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }

    const id = randomId('key');
    const defaultModel = input.defaultModel?.trim() || descriptor.defaultModel;

    const metadata: ProviderKeyMetadata = {
      id,
      provider: input.provider,
      label: input.label?.trim() || descriptor.name,
      maskedKey:
        trimmedSecret.length > 0
          ? maskApiKey(trimmedSecret)
          : input.provider === 'ollama'
            ? normalizedBaseUrl?.replace(/^https?:\/\//, '') || 'localhost:11434'
            : 'No key',
      ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
      defaultModel,
      createdAt: Date.now(),
      ...(input.lastTestedAt ? { lastTestedAt: input.lastTestedAt } : {}),
    };

    const encrypted = await aesGcmEncrypt(
      masterKey,
      utf8Bytes(trimmedSecret),
      makeKeyAad(input.provider, id),
    );

    state.keys[id] = {
      metadata,
      ivB64: encrypted.ivB64,
      ctB64: encrypted.ctB64,
    };

    await this.saveVaultState(state);
    await this.touchActivity();
    return metadata;
  });

  updateKey = this.queue.wrap(async (
    id: string,
    patch: {
      label?: string;
      defaultModel?: string;
      lastTestedAt?: number;
    },
  ): Promise<ProviderKeyMetadata> => {
    const { state } = await this.requireUnlocked('Unlock Minnow to update keys.');
    const record = state.keys[id];
    if (!record) {
      throw new MinnowError('NO_PROVIDER_CONFIGURED', 'Key not found.');
    }

    if (patch.label !== undefined && patch.label.trim()) {
      record.metadata.label = patch.label.trim();
    }
    if (patch.defaultModel !== undefined && patch.defaultModel.trim()) {
      record.metadata.defaultModel = patch.defaultModel.trim();
    }
    if (patch.lastTestedAt !== undefined) {
      record.metadata.lastTestedAt = patch.lastTestedAt;
    }

    await this.saveVaultState(state);
    await this.touchActivity();
    return record.metadata;
  });

  removeKey = this.queue.wrap(async (id: string): Promise<void> => {
    const state = await this.loadVaultState();
    if (!state) return;
    if (!(await this.getActiveMasterKey(state))) {
      throw new MinnowError('WALLET_LOCKED', 'Unlock Minnow to remove a key.');
    }
    delete state.keys[id];
    await this.saveVaultState(state);
    await this.touchActivity();
  });

  async listKeyMetadata(): Promise<ProviderKeyMetadata[]> {
    const state = await this.loadVaultState();
    if (!state) return [];
    return Object.values(state.keys)
      .map((rec) => rec.metadata)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async getKeyMetadata(id: string): Promise<ProviderKeyMetadata | null> {
    const state = await this.loadVaultState();
    return state?.keys[id]?.metadata ?? null;
  }

  getDecryptedSecret = this.queue.wrap(async (id: string): Promise<{ metadata: ProviderKeyMetadata; apiKey: string }> => {
    const { state, masterKey } = await this.requireUnlocked('Minnow wallet is locked.');
    const record = state.keys[id];
    if (!record) {
      throw new MinnowError('NO_PROVIDER_CONFIGURED', 'Selected API key no longer exists.');
    }

    let apiKey: string;
    try {
      apiKey = await decryptKeyRecord(masterKey, record);
    } catch {
      throw new MinnowError(
        'PROVIDER_ERROR',
        'Failed to decrypt stored key (integrity verification failed).',
      );
    }
    await this.touchActivity();
    return { metadata: record.metadata, apiKey };
  });

  getAllSecretValuesForRedaction = this.queue.wrap(async (): Promise<string[]> => {
    const state = await this.loadVaultState();
    if (!state) return [];
    const masterKey = await this.getActiveMasterKey(state);
    if (!masterKey) return [];

    const secrets: string[] = [];
    for (const record of Object.values(state.keys)) {
      try {
        const value = (await decryptKeyRecord(masterKey, record)).trim();
        if (value.length >= 6) secrets.push(value);
      } catch {
        // Ignore corrupted entries during redaction lookup
      }
    }
    return secrets;
  });
}
