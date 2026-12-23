/**
 * Tactile squircle action chip designed to sit seamlessly inline inside plain-English
 * cue sentences (lowercase inline) or standalone rows (sentence case).
 *
 * Uses Salidium's bespoke hairline SVG icons (zero crude bullet dots), calibrated optical
 * height/baseline alignment, and a calm hover / keyboard-focus 1-line explanation tooltip.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Icon, type IconName } from '../Icon.tsx';

export type ActionSquircleTone = 'spatial' | 'change' | 'live' | 'neutral';

export interface ActionSquircleProps {
  label: string;
  explanation: string;
  tone: ActionSquircleTone;
  icon?: IconName;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
  count?: number;
  size?: 'inline' | 'standalone';
  onClick: () => void;
  testId?: string;
}

const DEFAULT_ICON_BY_TONE: Record<ActionSquircleTone, IconName> = {
  spatial: 'flow',
  change: 'diff',
  live: 'pulse',
  neutral: 'map',
};

export function ActionSquircle({
  label,
  explanation,
  tone,
  icon,
  shortcut,
  active = false,
  disabled = false,
  count,
  size = 'inline',
  onClick,
  testId,
}: ActionSquircleProps) {
  const tipId = useId();
  const [open, setOpen] = useState(false);
  const [align, setAlign] = useState<'center' | 'left' | 'right'>('center');
  const wrapRef = useRef<HTMLSpanElement>(null);

  const updateAlign = useCallback(() => {
    const el = wrapRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const halfTip = 136;
    if (rect.left + rect.width / 2 < halfTip + 12) {
      setAlign('left');
    } else if (window.innerWidth - (rect.left + rect.width / 2) < halfTip + 12) {
      setAlign('right');
    } else {
      setAlign('center');
    }
  }, []);

  const show = useCallback(() => {
    updateAlign();
    setOpen(true);
  }, [updateAlign]);

  const hide = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const resolvedIcon = icon ?? DEFAULT_ICON_BY_TONE[tone];

  return (
    <span ref={wrapRef} className={`ex-squircle-wrap ex-squircle-wrap--${size}`}>
      <button
        type="button"
        className={`ex-squircle ex-squircle--${tone} ex-squircle--${size} ${active ? 'is-active' : ''}`}
        onClick={() => {
          setOpen(false);
          onClick();
        }}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        disabled={disabled}
        aria-pressed={active || undefined}
        aria-describedby={open ? tipId : undefined}
        data-testid={testId}
      >
        <span className="ex-squircle-ico" aria-hidden="true">
          <Icon name={resolvedIcon} />
        </span>
        <span className="ex-squircle-label">{label}</span>
        {typeof count === 'number' && count > 0 && (
          <span className="ex-squircle-count mono">{count}</span>
        )}
      </button>

      <span
        id={tipId}
        role="tooltip"
        aria-hidden={!open}
        className={`ex-squircle-tip ex-squircle-tip--${align} ${open ? 'is-open' : ''}`}
      >
        <span className="ex-squircle-tip-text">{explanation}</span>
        {shortcut && <kbd className="ex-squircle-kbd mono">{shortcut}</kbd>}
      </span>
    </span>
  );
}
