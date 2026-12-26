import React from 'react';
import type { MinnowBadgeColor } from '@minnow/protocol';
import { BADGE_COLOR_STYLES } from '../lib/format.js';

const BODY = 'M7 32 C14 25.2 30 23.8 44 30 L44 34 C30 40.2 14 38.8 7 32 Z';
const INK = '#1B2A44';

/**
 * A white cloud minnow, painted: silvery body with a gold-and-blue lateral stripe,
 * red tail with its dark spot, warm fins, on one flat navy tile with a faint grain.
 * Source art: public/icons/minnow.svg (the toolbar PNGs are exported from it).
 */
export function MinnowMark({
  size = 24,
}: {
  size?: number;
  color?: string;
}): React.ReactElement {
  const uid = React.useId().replace(/:/g, '');
  const id = (name: string) => `minnow-${name}-${uid}`;
  const url = (name: string) => `url(#${id(name)})`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0" aria-label="Minnow">
      <defs>
        <filter id={id('grain')} x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="1.6" numOctaves={2} seed={3} />
          <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .1 0" />
          <feComposite in2="SourceGraphic" operator="in" />
        </filter>
        <filter id={id('brush')}>
          <feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves={1} seed={7} />
          <feDisplacementMap in="SourceGraphic" scale={0.7} />
        </filter>
        <linearGradient id={id('body')} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#B9CCE0" />
          <stop offset=".42" stopColor="#E6EEF6" />
          <stop offset=".62" stopColor="#F4E4E2" />
          <stop offset="1" stopColor="#FBF4EE" />
        </linearGradient>
        <linearGradient id={id('sheen')} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#E9C979" stopOpacity="0" />
          <stop offset=".5" stopColor="#E9C979" stopOpacity=".55" />
          <stop offset="1" stopColor="#F08A4B" stopOpacity=".6" />
        </linearGradient>
        <linearGradient id={id('stripe')} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#7FB8FF" />
          <stop offset=".6" stopColor="#3D6FF0" />
          <stop offset="1" stopColor="#7A5CF0" />
        </linearGradient>
        <linearGradient id={id('tail')} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#E8432F" />
          <stop offset=".6" stopColor="#F26B3A" />
          <stop offset="1" stopColor="#FFD2B0" stopOpacity=".75" />
        </linearGradient>
        <linearGradient id={id('fin')} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#F0563A" />
          <stop offset="1" stopColor="#FFC24D" />
        </linearGradient>
        <linearGradient id={id('fin2')} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFD36B" />
          <stop offset="1" stopColor="#F0563A" />
        </linearGradient>
        <clipPath id={id('clip')}>
          <path d={BODY} />
        </clipPath>
      </defs>

      <rect x="1" y="1" width="62" height="62" rx="14" fill="#16233F" />
      <rect x="1" y="1" width="62" height="62" rx="14" fill="#fff" filter={url('grain')} />

      {/* Stretched long and slim, the way a minnow is. */}
      <g transform="translate(32 32) scale(1.13 0.9) translate(-31 -32)">
      <g filter={url('brush')} strokeLinecap="round" strokeLinejoin="round">
        <path d="M23 26.4 Q28 18.8 36 27.4 Z" fill={url('fin')} stroke={INK} strokeWidth=".7" />
        <path d="M27 37.6 Q30 43.5 35.5 36.4 Z" fill={url('fin2')} stroke={INK} strokeWidth=".7" />
        <path d="M44 30 L55 23 Q51.5 32 55 41 L44 34 Z" fill={url('tail')} stroke={INK} strokeWidth=".7" />
        <path d="M46 30.4 L53.5 25.5 M46 33.6 L53.5 38.5 M46.5 32 L52.5 32" stroke="#B8321F" strokeWidth=".45" opacity=".7" />
        <path d={BODY} fill={url('body')} />
        <g clipPath={url('clip')}>
          <path d="M10 25 H46 V30.2 Q30 27.8 10 30.6Z" fill={url('sheen')} />
          <path d="M11 31.1 Q26 29.4 44.5 31.2" stroke="#F3D488" strokeWidth="1.1" />
          <path d="M11.5 32.5 Q26 30.9 44.5 32.6" stroke={url('stripe')} strokeWidth="1.5" />
          <path d="M14 35.4 Q18 37.4 23 36.6" stroke="#E7A3B4" strokeWidth="1.6" opacity=".55" />
        </g>
        <ellipse cx="44.3" cy="32" rx="1.2" ry="1.5" fill={INK} />
        <path d={BODY} stroke={INK} strokeWidth=".8" />
        <path d="M16.5 27.8Q19 32 16.5 36.2" stroke={INK} strokeWidth=".55" opacity=".55" />
        <circle cx="12.6" cy="30.9" r="2.1" fill="#F6F1E6" stroke={INK} strokeWidth=".6" />
        <circle cx="12.6" cy="30.9" r="1.05" fill="#111827" />
        <circle cx="12.2" cy="30.5" r=".35" fill="#fff" />
      </g>
      </g>
    </svg>
  );
}

export function PersonalAntiSpoofBadge({ badgeColor = 'teal' }: { badgeColor?: MinnowBadgeColor }): React.ReactElement {
  return (
    <span className="chip bg-surface py-1 pl-1.5 pr-2.5 text-[11.5px] text-fg-2" title="This is a real Minnow extension window">
      <span className="h-2 w-2 rounded-full" style={{ background: BADGE_COLOR_STYLES[badgeColor].hex }} />
      Minnow window
    </span>
  );
}
