import type { Epistemic, Facet, SemanticChange } from '@salidium/protocol';
import { useState } from 'react';
import { ALL_FACETS, useAppStore } from '../store/appStore.ts';
import { useDismiss } from './Controls.tsx';
import { Icon } from './Icon.tsx';

export const FACET_LABEL: Record<Facet, string> = {
  status: 'Status',
  what: 'Action',
  why: 'Reason',
  how: 'Approach',
  verified: 'Check',
  left: 'Plan',
  review: 'Warning',
};

/** Derives an accurate plain-English event label so shell commands are not mislabeled as edits. */
export function historyEventLabel(change: Pick<SemanticChange, 'facet' | 'summary'>): string {
  if (change.facet !== 'what') return FACET_LABEL[change.facet];
  const s = change.summary.trim();
  if (/^(?:Ran |Command |Shell )/i.test(s)) return 'Command';
  if (/^(?:Read |Searched |Listed |Glob |Grep )/i.test(s)) return 'Read';
  if (/^(?:Edited |Wrote |Created |Updated |Deleted |Removed |Renamed |Patched )/i.test(s)) {
    return 'Edit';
  }
  return 'Action';
}

export const KEY_FACETS: readonly Facet[] = ['why', 'what', 'verified', 'review', 'left'];

export function sourceLabel(
  change: Pick<SemanticChange, 'epistemic' | 'detail'>,
): { label: string; title: string } | undefined {
  const epistemic: Epistemic = change.epistemic;
  if (epistemic === 'observed') return undefined;
  if (change.detail?.author === 'user') return { label: 'You', title: 'Written by you' };
  if (epistemic === 'reported') {
    return {
      label: 'Agent note',
      title: 'Stated by the agent rather than directly observed by Salidium',
    };
  }
  if (epistemic === 'explained') {
    return {
      label: 'Summary',
      title: 'Written by an explanation model',
    };
  }
  return {
    label: 'Estimated',
    title: 'Inferred by Salidium from surrounding activity',
  };
}

export type HistoryPreset = 'key' | 'all' | 'edits' | 'checks' | 'warnings' | 'custom';

export function presetForFacets(facets: readonly Facet[]): HistoryPreset {
  const set = new Set(facets);
  if (set.size === ALL_FACETS.length) return 'all';
  if (set.size === KEY_FACETS.length && KEY_FACETS.every((f) => set.has(f))) return 'key';
  if (set.size === 1 && set.has('what')) return 'edits';
  if (set.size === 1 && set.has('verified')) return 'checks';
  if (set.size === 1 && set.has('review')) return 'warnings';
  return 'custom';
}

export function facetsForPreset(preset: Exclude<HistoryPreset, 'custom'>): Facet[] {
  if (preset === 'all') return [...ALL_FACETS];
  if (preset === 'key') return [...KEY_FACETS];
  if (preset === 'edits') return ['what'];
  if (preset === 'checks') return ['verified'];
  return ['review'];
}

/**
 * Fine-grained facet picker popover shared by History sheet and full-width activity view.
 */
export function HistoryFilter() {
  const kinds = useAppStore((s) => s.historyKinds);
  const setKinds = useAppStore((s) => s.setHistoryKinds);
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const on = new Set(kinds);
  const allOn = on.size === ALL_FACETS.length;
  const toggle = (f: Facet) => {
    const next = on.has(f) ? kinds.filter((k) => k !== f) : [...kinds, f];
    if (next.length > 0) setKinds(next);
  };

  return (
    <div className="pop" ref={ref}>
      <button
        type="button"
        className={`hist-filter-btn ${open ? 'is-on' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title="Choose specific event categories"
      >
        <Icon name="filter" />
        <span>Categories</span>
        {!allOn && (
          <span className="hist-filter-count num">
            {on.size}/{ALL_FACETS.length}
          </span>
        )}
      </button>
      <div
        className={`pop-panel is-narrow arrives ${open ? 'is-open' : ''}`}
        aria-hidden={!open || undefined}
        inert={!open}
      >
        <div className="pop-head">
          <span>Event categories</span>
          {!allOn && (
            <button
              type="button"
              className="pop-help"
              onClick={() => setKinds([...ALL_FACETS])}
              title="Show all categories"
            >
              <Icon name="reset" />
              <span className="sr-only">Show all categories</span>
            </button>
          )}
        </div>
        <fieldset className="opts">
          <legend className="sr-only">Event categories to show</legend>
          {ALL_FACETS.map((f) => (
            <label className={`opt is-tight ${on.has(f) ? 'is-on' : ''}`} key={f}>
              <input
                className="sr-only"
                type="checkbox"
                checked={on.has(f)}
                onChange={() => toggle(f)}
              />
              <span className={`opt-swatch facet-${f}`} aria-hidden="true" />
              <span className="opt-name">{FACET_LABEL[f]}</span>
            </label>
          ))}
        </fieldset>
      </div>
    </div>
  );
}
