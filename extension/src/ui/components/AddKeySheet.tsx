import { useModelList } from '../lib/useModelList.js';
import React, { useState } from 'react';
import { ArrowLeft, Check, ChevronRight, ExternalLink, Eye, EyeOff, Loader2 } from 'lucide-react';
import { PROVIDERS, PROVIDER_ORDER, type ProviderId, type ProviderKeyMetadata } from '@minnow/protocol';
import { sendUiRpc } from '../../shared/rpc.js';
import { ProviderIcon } from './ProviderBadge.js';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.js';

interface Props {
  initialProvider?: ProviderId;
  onCancel: () => void;
  onSaved: (key: ProviderKeyMetadata) => void;
}

function SheetHeader({ title, onBack, right }: { title: string; onBack: () => void; right?: React.ReactNode }) {
  return (
    <header className="relative flex h-14 shrink-0 items-center justify-center px-4">
      <button type="button" onClick={onBack} className="icon-btn absolute left-3" aria-label="Back">
        <ArrowLeft size={18} />
      </button>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {right && <div className="absolute right-4">{right}</div>}
    </header>
  );
}

export function AddKeySheet({ initialProvider, onCancel, onSaved }: Props): React.ReactElement {
  const [step, setStep] = useState<'pick' | 'form'>(initialProvider ? 'form' : 'pick');
  const [provider, setProvider] = useState<ProviderId>(initialProvider ?? 'anthropic');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [baseUrl, setBaseUrl] = useState('http://localhost:11434');
  const [defaultModel, setDefaultModel] = useState(PROVIDERS[initialProvider ?? 'anthropic'].defaultModel);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const descriptor = PROVIDERS[provider];

  const { models: liveModels, loading: loadingModels, failed: modelError, load, reset } = useModelList();

  const choose = (next: ProviderId) => {
    reset();
    setProvider(next);
    setDefaultModel(PROVIDERS[next].defaultModel);
    setApiKey('');
    setShowKey(false);
    setLabel('');
    setError(null);
    setVerified(false);
    setStep('form');
  };

  const modelOptions: SelectMenuOption[] = liveModels
    ? liveModels.map((m) => ({ value: m.id, label: m.label, ...(m.label !== m.id ? { subtitle: m.id } : {}) }))
    : descriptor.popularModels.map((m) => ({
        value: m.id,
        label: m.label.replace(/\s*\([^)]*\)\s*$/, ''),
        subtitle: m.id,
      }));
  if (!modelOptions.some((o) => o.value === defaultModel)) {
    modelOptions.push({ value: defaultModel, label: defaultModel });
  }

  const submit = async (skipTest: boolean) => {
    setError(null);
    if (descriptor.requiresApiKey && !apiKey.trim()) {
      setError(`Paste your ${descriptor.shortName} API key first.`);
      return;
    }
    setBusy(true);
    try {
      const saved = await sendUiRpc({
        type: 'TEST_AND_ADD_KEY',
        provider,
        apiKey: apiKey.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(provider === 'ollama' ? { baseUrl: baseUrl.trim() } : {}),
        defaultModel: defaultModel.trim() || descriptor.defaultModel,
        skipTest,
      });
      setVerified(true);
      setTimeout(() => onSaved(saved), 350);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Key verification failed.');
    } finally {
      setBusy(false);
    }
  };

  if (step === 'pick') {
    return (
      <div className="animate-sheet-in flex h-full flex-col bg-bg">
        <SheetHeader title="Add a key" onBack={onCancel} />
        <div className="flex-1 overflow-y-auto px-2 pb-4">
          {PROVIDER_ORDER.map((id) => {
            const p = PROVIDERS[id];
            return (
              <button key={id} type="button" onClick={() => choose(id)} className="row group">
                <ProviderIcon provider={id} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[14px] font-medium">{p.name}</span>
                    {id === 'ollama' && <span className="chip bg-success/15 text-success">Custom</span>}
                  </div>
                  <div className="mt-0.5 truncate text-[12.5px] text-fg-2">{p.description}</div>
                </div>
                <ChevronRight size={16} className="shrink-0 text-fg-3 transition group-hover:translate-x-0.5 group-hover:text-fg-2" />
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="animate-sheet-in flex h-full flex-col bg-bg">
      <SheetHeader
        title={descriptor.shortName}
        onBack={() => (initialProvider ? onCancel() : setStep('pick'))}
        right={
          <a href={descriptor.docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline">
            Get a key <ExternalLink size={12} />
          </a>
        }
      />

      <div className="flex-1 space-y-5 overflow-y-auto px-5 pb-4 pt-2">
        <div className="flex flex-col items-center pb-1 text-center">
          <ProviderIcon provider={provider} size="lg" />
          <p className="mt-3 max-w-[260px] text-[13px] leading-relaxed text-fg-2">
            {descriptor.requiresApiKey
              ? 'Encrypted on this device. Apps you connect never see it.'
              : 'This server receives your prompts and any key you enter. Only use a key issued for this server.'}
          </p>
        </div>

        {provider === 'ollama' && (
          <div className="space-y-1.5">
            <label className="pl-1 text-[12.5px] font-medium text-fg-2">Endpoint</label>
            <input type="url" value={baseUrl} onChange={(e) => {
              reset();
              setBaseUrl(e.target.value);
              setApiKey('');
              setError(null);
            }} placeholder="http://localhost:11434" className="input font-mono text-[13px]" />
          </div>
        )}

        <div className="space-y-1.5">
          <label className="pl-1 text-[12.5px] font-medium text-fg-2">{descriptor.requiresApiKey ? 'API key' : 'API key (optional)'}</label>
          <div className="relative">
            <input
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => {
                reset();
                setApiKey(e.target.value);
                setError(null);
              }}
              placeholder={descriptor.keyPlaceholder}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="input pr-11 font-mono text-[13px]"
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              className="icon-btn absolute right-1.5 top-1/2 -translate-y-1/2"
              aria-label={showKey ? 'Hide key' : 'Show key'}
            >
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <label className="text-[12.5px] font-medium text-fg-2">Default model</label>
            {!liveModels && (
              <button type="button" className="text-[12px] font-semibold text-accent disabled:opacity-50"
                disabled={busy || loadingModels || (descriptor.requiresApiKey ? !apiKey.trim() : !baseUrl.trim())}
                onClick={() => void load({
                  type: 'LIST_MODELS', provider, apiKey: apiKey.trim(),
                  ...(provider === 'ollama' ? { baseUrl: baseUrl.trim() } : {}),
                })}>
                Load from provider
              </button>
            )}
          </div>
          {modelError && <p className="text-[12px] text-fg-2">Couldn’t load models. Showing built-in suggestions.</p>}
          <SelectMenu value={defaultModel} options={modelOptions} onChange={setDefaultModel} placement="up" loading={loadingModels} />
          {provider === 'ollama' && (
            <input
              type="text"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
              placeholder="Or type a model name, e.g. gemma4"
              className="input mt-2 h-9 rounded-lg font-mono text-[12.5px]"
            />
          )}
        </div>

        <div className="space-y-1.5">
          <label className="pl-1 text-[12.5px] font-medium text-fg-2">Nickname (optional)</label>
          <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={descriptor.name} className="input" />
        </div>

        {error && (
          <div className="space-y-1.5 rounded-xl bg-danger/10 px-3.5 py-3">
            <p className="break-words text-[13px] leading-relaxed text-danger">{error}</p>
            <button type="button" onClick={() => void submit(true)} disabled={busy || verified} className="text-[12.5px] font-semibold text-danger hover:underline">
              Save without testing
            </button>
          </div>
        )}
      </div>

      <div className="shrink-0 px-5 pb-5 pt-2">
        <button type="button" onClick={() => void submit(false)} disabled={busy || verified || (descriptor.requiresApiKey && !apiKey.trim())} className="btn-primary w-full">
          {verified ? (
            <>
              <Check size={16} strokeWidth={2.5} /> Saved
            </>
          ) : busy ? (
            <>
              <Loader2 size={15} className="animate-spin" /> Checking key…
            </>
          ) : (
            'Test & save'
          )}
        </button>
      </div>
    </div>
  );
}
