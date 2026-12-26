import React from 'react';
import type { ProviderId } from '@minnow/protocol';

const SIZES = { sm: 28, md: 36, lg: 52 } as const;

function Glyph({ provider }: { provider: ProviderId }): React.ReactElement {
  switch (provider) {
    case 'anthropic':
      return (
        <g stroke="#fff" strokeWidth="2.1" strokeLinecap="round">
          {[0, 45, 90, 135].map((deg) => (
            <line key={deg} x1="12" y1="5.5" x2="12" y2="18.5" transform={`rotate(${deg} 12 12)`} />
          ))}
        </g>
      );
    case 'openai':
      return (
        <g fill="none" stroke="#fff" strokeWidth="1.5">
          {[0, 60, 120].map((deg) => (
            <rect key={deg} x="8.4" y="5.2" width="7.2" height="13.6" rx="3.6" transform={`rotate(${deg} 12 12)`} />
          ))}
        </g>
      );
    case 'gemini':
      return (
        <>
          <defs>
            <linearGradient id="gem-grad" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#1C7DFF" />
              <stop offset="0.55" stopColor="#8E75FF" />
              <stop offset="1" stopColor="#E3657A" />
            </linearGradient>
          </defs>
          <path d="M12 3.5c.6 4.6 3.9 7.9 8.5 8.5-4.6.6-7.9 3.9-8.5 8.5-.6-4.6-3.9-7.9-8.5-8.5 4.6-.6 7.9-3.9 8.5-8.5Z" fill="url(#gem-grad)" />
        </>
      );
    case 'openrouter':
      return (
        <g fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12h4.5c2 0 2.6-4.5 5-4.5H19" />
          <path d="M9.5 12c2 0 2.6 4.5 5 4.5H19" />
          <path d="m16.5 5 2.5 2.5-2.5 2.5M16.5 14l2.5 2.5-2.5 2.5" />
        </g>
      );
    default:
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="m7 9 3 3-3 3" />
          <path d="M12.5 15.5H17" />
        </g>
      );
  }
}

const BACKGROUND: Record<ProviderId, string> = {
  anthropic: 'bg-[#D97757]',
  openai: 'bg-[#0D0D0D] ring-1 ring-inset ring-white/10',
  gemini: 'bg-white ring-1 ring-inset ring-black/[0.06]',
  openrouter: 'bg-[#5B5FEF]',
  ollama: 'bg-surface-2 text-fg',
};

export function ProviderIcon({
  provider,
  size = 'md',
}: {
  provider: ProviderId;
  size?: keyof typeof SIZES;
}): React.ReactElement {
  const px = SIZES[size];
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${size === 'lg' ? 'rounded-2xl' : 'rounded-full'} ${BACKGROUND[provider]}`}
      style={{ width: px, height: px }}
    >
      <svg width={px * 0.62} height={px * 0.62} viewBox="0 0 24 24" aria-hidden>
        <Glyph provider={provider} />
      </svg>
    </span>
  );
}

const AVATAR_TONES = ['#0EA5A4', '#6366F1', '#F97316', '#EC4899', '#10B981', '#8B5CF6', '#0284C7', '#D97706'];

/** Letter avatar for a connected site (no favicon fetch, so no third-party requests). */
export function SiteAvatar({ origin, name, size = 36 }: { origin: string; name?: string; size?: number }): React.ReactElement {
  let host = origin;
  try {
    host = new URL(origin).hostname;
  } catch {
    // keep raw origin
  }
  const label = (name || host.replace(/^www\./, '')).trim();
  let h = 0;
  for (let i = 0; i < host.length; i += 1) h = (h * 31 + host.charCodeAt(i)) >>> 0;
  const tone = AVATAR_TONES[h % AVATAR_TONES.length]!;
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white"
      style={{ width: size, height: size, background: tone, fontSize: size * 0.42 }}
    >
      {label.charAt(0).toUpperCase() || '?'}
    </span>
  );
}
