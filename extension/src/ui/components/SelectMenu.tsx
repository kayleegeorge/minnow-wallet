import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, Search } from 'lucide-react';

export interface SelectMenuOption {
  value: string;
  label: string;
  subtitle?: string;
  badge?: string;
}

interface SelectMenuProps {
  value: string;
  options: SelectMenuOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  placement?: 'down' | 'up';
  compact?: boolean;
  align?: 'left' | 'right';
  /** Shows a spinner row while options are still being fetched. */
  loading?: boolean;
}

export function SelectMenu({
  value,
  options,
  onChange,
  placeholder = 'Select…',
  placement = 'down',
  compact = false,
  align = 'left',
  loading = false,
}: SelectMenuProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // Long lists (live model catalogs run into the hundreds) get a search box.
  const searchable = options.length > 10;
  const q = query.trim().toLowerCase();
  const shown = q
    ? options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q))
    : options;
  const containerRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`flex w-full items-center justify-between gap-2 bg-surface text-left font-medium text-fg ring-1 ring-inset transition ${
          compact ? 'h-9 rounded-lg px-3 text-[13px]' : 'h-11 rounded-xl px-3.5 text-[14px]'
        } ${open ? 'ring-accent/70' : 'ring-transparent hover:bg-surface-2'}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{selected?.label ?? placeholder}</span>
          {selected?.badge && !compact && <span className="shrink-0 text-[12px] font-normal text-fg-3">{selected.badge}</span>}
        </span>
        <ChevronDown size={compact ? 14 : 16} className={`shrink-0 text-fg-3 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          role="listbox"
          className={`animate-sheet-in absolute z-50 max-h-72 w-full min-w-[220px] overflow-y-auto rounded-xl bg-bg p-1 shadow-[0_0_0_1px_var(--line),0_12px_32px_-8px_rgba(0,0,0,0.25)] ${
            placement === 'up' ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
          } ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {searchable && (
            <div className="sticky top-0 z-10 -mx-1 -mt-1 mb-1 bg-bg p-1">
              <div className="flex items-center gap-2 rounded-lg bg-surface px-2.5">
                <Search size={13} className="shrink-0 text-fg-3" />
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${options.length} models`}
                  className="h-8 min-w-0 flex-1 bg-transparent text-[13px] text-fg placeholder:text-fg-3 focus:outline-none"
                />
              </div>
            </div>
          )}
          {loading && (
            <div className="flex items-center gap-2 px-2.5 py-2 text-[12.5px] text-fg-3">
              <Loader2 size={13} className="animate-spin" /> Getting the latest models…
            </div>
          )}
          {shown.length === 0 && !loading && <div className="px-2.5 py-2 text-[12.5px] text-fg-3">No matches</div>}
          {shown.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-fg">{opt.label}</span>
                    {opt.badge && <span className="shrink-0 text-[11.5px] text-fg-3">{opt.badge}</span>}
                  </div>
                  {opt.subtitle && <div className="mt-0.5 truncate font-mono text-[11px] text-fg-3">{opt.subtitle}</div>}
                </div>
                {active && <Check size={15} className="shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
