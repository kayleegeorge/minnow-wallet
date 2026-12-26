import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { PROVIDERS, type ProviderKeyMetadata } from '@minnow/protocol';
import { sendUiRpc } from '../../shared/rpc.js';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.js';

interface Props {
  keyMeta: ProviderKeyMetadata;
  onSaved: (updated: ProviderKeyMetadata) => void;
  /** Where the model list opens; "up" when the form sits near the bottom of the popup. */
  placement?: 'up' | 'down';
}

/** Change a saved key's default model and nickname. The secret itself is never editable here. */
export function KeyEditForm({ keyMeta, onSaved, placement = 'down' }: Props): React.ReactElement {
  const [label, setLabel] = useState(keyMeta.label);
  const [model, setModel] = useState(keyMeta.defaultModel);
  const [models, setModels] = useState<Array<{ id: string; label: string }> | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    sendUiRpc({ type: 'LIST_MODELS', keyId: keyMeta.id })
      .then((list) => !cancelled && list.length && setModels(list))
      .catch(() => {})
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [keyMeta.id]);

  const source = models ?? PROVIDERS[keyMeta.provider].popularModels.map((m) => ({ id: m.id, label: m.label }));
  const options: SelectMenuOption[] = source.map((m) => ({
    value: m.id,
    label: m.label,
    ...(m.label !== m.id ? { subtitle: m.id } : {}),
  }));
  if (!options.some((o) => o.value === model)) options.unshift({ value: model, label: model });

  const changed = label.trim() !== keyMeta.label || model !== keyMeta.defaultModel;

  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await sendUiRpc({
        type: 'UPDATE_KEY',
        keyId: keyMeta.id,
        ...(label.trim() && label.trim() !== keyMeta.label ? { label: label.trim() } : {}),
        ...(model !== keyMeta.defaultModel ? { defaultModel: model } : {}),
      });
      onSaved(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  return (
    // Fields sit on a gray card, so they use the page color to stand out.
    <div className="space-y-2.5 [&_button[aria-haspopup]]:bg-bg [&_input]:bg-bg">
      <div className="space-y-1">
        <label className="pl-0.5 text-[12px] font-medium text-fg-2">Default model</label>
        <SelectMenu value={model} options={options} onChange={setModel} compact placement={placement} loading={loading && !models} />
      </div>
      <div className="space-y-1">
        <label className="pl-0.5 text-[12px] font-medium text-fg-2">Nickname</label>
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={PROVIDERS[keyMeta.provider].name}
          className="input h-9 rounded-lg text-[13px]"
        />
      </div>
      {error && <p className="text-[12px] text-danger">{error}</p>}
      <button type="button" onClick={() => void save()} disabled={!changed || saving} className="btn-primary h-8 w-full text-[13px] disabled:opacity-40">
        {saving ? <Loader2 size={14} className="animate-spin" /> : null}
        Save changes
      </button>
    </div>
  );
}
