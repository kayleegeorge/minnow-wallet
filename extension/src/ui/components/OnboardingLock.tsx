import { MIN_PASSPHRASE_LENGTH, validNewPassphrase } from '../../shared/passphrase.js';
import React, { useState } from 'react';
import { Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import type { MinnowBadgeColor, WalletStatus } from '@minnow/protocol';
import { sendUiRpc } from '../../shared/rpc.js';
import { MinnowMark } from './MinnowLogo.js';
import { ToggleSwitch } from './ToggleSwitch.js';

interface Props {
  initialized: boolean;
  badgeColor?: MinnowBadgeColor;
  onUnlocked: (status: WalletStatus) => void;
  compact?: boolean;
}

export function OnboardingLock({ initialized, onUnlocked, compact = false }: Props): React.ReactElement {
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [stayUnlocked, setStayUnlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!validNewPassphrase(passphrase)) {
      setError(`Use at least ${MIN_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase !== confirm) {
      setError('Passphrases don’t match.');
      return;
    }
    setBusy(true);
    try {
      onUnlocked(await sendUiRpc({ type: 'INIT_VAULT', passphrase, badgeColor: 'teal', stayUnlocked }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create vault.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      onUnlocked(await sendUiRpc({ type: 'UNLOCK_VAULT', passphrase }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Incorrect passphrase.');
    } finally {
      setBusy(false);
    }
  };

  const passwordField = (value: string, onChange: (v: string) => void, placeholder: string, autoFocus = false) => (
    <div className="relative">
      <input
        type={show ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        className="input pr-11"
      />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 icon-btn"
        aria-label={show ? 'Hide passphrase' : 'Show passphrase'}
      >
        {show ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );

  if (!initialized) {
    return (
      <form onSubmit={handleSetup} className={`flex h-full flex-col bg-bg ${compact ? 'p-5' : 'p-6'}`}>
        <div className="flex flex-1 flex-col items-center justify-center text-center">
          <MinnowMark size={64} />
          <h1 className="mt-5 text-[22px] font-semibold tracking-[-0.02em]">Create your wallet</h1>
          <p className="mt-2 max-w-[260px] text-[14px] leading-relaxed text-fg-2">
            Keep AI keys on this device and give apps a spending limit, not your key.
          </p>
        </div>

        <div className="space-y-2.5">
          {passwordField(passphrase, setPassphrase, `Passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters)`, true)}
          {passwordField(confirm, setConfirm, 'Confirm passphrase')}
          <label className="flex items-center justify-between px-1 py-1.5">
            <span className="text-[13px] text-fg-2">Stay unlocked on this device</span>
            <ToggleSwitch checked={stayUnlocked} onChange={setStayUnlocked} ariaLabel="Stay unlocked on this device" />
          </label>
          {stayUnlocked && (
            <p className="px-1 text-[12px] text-fg-2">
              Auto-lock will be off. Anyone with access to your browser profile can use your keys without your passphrase.
            </p>
          )}
          {error && <p className="px-1 text-[13px] text-danger">{error}</p>}
          <button type="submit" disabled={busy || !passphrase || !confirm} className="btn-primary w-full">
            {busy ? 'Creating…' : 'Create wallet'}
          </button>
          <p className="flex items-center justify-center gap-1.5 pt-1 text-[12px] text-fg-3">
            <ShieldCheck size={13} />
            Encrypted on this device. Never synced.
          </p>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={handleUnlock} className={`flex h-full flex-col bg-bg ${compact ? 'p-5' : 'p-6'}`}>
      <div className="flex flex-1 flex-col items-center justify-center text-center">
        <div className="relative">
          <MinnowMark size={64} />
          <span className="absolute -bottom-1.5 -right-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-bg ring-1 ring-line">
            <Lock size={13} className="text-fg-2" />
          </span>
        </div>
        <h1 className="mt-5 text-[22px] font-semibold tracking-[-0.02em]">Welcome back</h1>
        <p className="mt-2 text-[14px] text-fg-2">Enter your passphrase to unlock.</p>
      </div>

      <div className="space-y-2.5">
        {passwordField(passphrase, setPassphrase, 'Passphrase', true)}
        {error && <p className="px-1 text-[13px] text-danger">{error}</p>}
        <button type="submit" disabled={busy || !passphrase} className="btn-primary w-full">
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </div>
    </form>
  );
}
