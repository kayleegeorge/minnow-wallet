import type { ProviderId } from './types.js';

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  shortName: string;
  description: string;
  officialBaseUrl: string;
  hostPermission: string;
  requiresApiKey: boolean;
  keyPlaceholder: string;
  docsUrl: string;
  defaultModel: string;
  popularModels: Array<{ id: string; label: string }>;
}

export const PROVIDERS: Record<ProviderId, ProviderDescriptor> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    shortName: 'Claude',
    description: 'Claude Fable, Opus, Sonnet & Haiku',
    officialBaseUrl: 'https://api.anthropic.com',
    hostPermission: 'https://api.anthropic.com/*',
    requiresApiKey: true,
    keyPlaceholder: 'sk-ant-api03-...',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    defaultModel: 'claude-sonnet-5-6',
    popularModels: [
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    ],
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    description: 'Gemini Helium, Gemini 4 & Nano Banana',
    officialBaseUrl: 'https://generativelanguage.googleapis.com',
    hostPermission: 'https://generativelanguage.googleapis.com/*',
    requiresApiKey: true,
    keyPlaceholder: 'AIzaSy...',
    docsUrl: 'https://aistudio.google.com/apikey',
    defaultModel: 'gemini-helium',
    popularModels: [
      { id: 'gemini-helium', label: 'Gemini Helium' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
      { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2 (images)' },
    ],
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    shortName: 'OpenAI',
    description: 'GPT models',
    officialBaseUrl: 'https://api.openai.com',
    hostPermission: 'https://api.openai.com/*',
    requiresApiKey: true,
    keyPlaceholder: 'sk-proj-...',
    docsUrl: 'https://platform.openai.com/api-keys',
    defaultModel: 'gpt-6.3-astra',
    popularModels: [
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    ],
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    description: 'One capped key for 200+ models',
    officialBaseUrl: 'https://openrouter.ai',
    hostPermission: 'https://openrouter.ai/*',
    requiresApiKey: true,
    keyPlaceholder: 'sk-or-v1-...',
    docsUrl: 'https://openrouter.ai/settings/keys',
    defaultModel: 'anthropic/claude-sonnet-5.6',
    popularModels: [
      { id: 'anthropic/claude-sonnet-5.6', label: 'Claude Sonnet 5.6' },
      { id: 'anthropic/claude-opus-5.6', label: 'Claude Opus 5.6' },
      { id: 'google/gemini-helium', label: 'Gemini Helium' },
      { id: 'openai/gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    ],
  },
  ollama: {
    id: 'ollama',
    name: 'Local / Custom (Ollama)',
    shortName: 'Ollama',
    description: 'Free local models or custom OpenAI-compatible server',
    officialBaseUrl: 'http://localhost:11434',
    hostPermission: 'http://localhost:11434/*',
    requiresApiKey: false,
    keyPlaceholder: 'Optional API key',
    docsUrl: 'https://ollama.com',
    defaultModel: 'gemma4',
    popularModels: [
      { id: 'gemma4', label: 'Gemma 4' },
      { id: 'qwen3.6', label: 'Qwen 3.6' },
      { id: 'gpt-oss:20b', label: 'gpt-oss 20B' },
      { id: 'llama3.2', label: 'Llama 3.2 (small)' },
    ],
  },
};

export const PROVIDER_ORDER: ProviderId[] = [
  'anthropic',
  'gemini',
  'openai',
  'openrouter',
  'ollama',
];
