import { LABELS } from '@salidium/core/facts';
import { type RefObject, useEffect, useRef } from 'react';
import { modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { closeLast } from './parts.tsx';

/** The keys of the page, as they stand at its end. */
export const KEYS: ReadonlyArray<[keys: string, what: string]> = [
  ['j k', LABELS.keyMove],
  ['l', LABELS.keyList],
  ['e', LABELS.keyAway],
  ['a', LABELS.keyOpenAll],
  ['/', LABELS.keyFind],
  ['Esc', LABELS.keyClose],
];

/** Esc closes what is open, the nearest first, and never leaves the page. */
function closeNearest(): void {
  if (closeLast()) return;
  const fold = document.activeElement?.closest<HTMLDetailsElement>('.sp-main details[open]');
  if (!fold) return;
  fold.open = false;
  fold.querySelector('summary')?.focus({ preventScroll: true });
}

function openAll(main: HTMLElement | null): void {
  const folds = Array.from(main?.querySelectorAll('details') ?? []);
  const open = folds.some((one) => !one.open);
  for (const one of folds) one.open = open;
  if (open) return;
  // The keyboard goes to the line behind which it would be hidden now.
  const outer = folds.find((one) => one.contains(document.activeElement));
  outer?.querySelector('summary')?.focus({ preventScroll: true });
}

/** Runs what belongs to a key. Esc and the keys with Cmd or Ctrl cannot be switched off. */
export function usePageKeys(
  main: RefObject<HTMLElement | null>,
  acts: { step(by: 1 | -1): void; list(): void; putAway(): void; find(): void },
): void {
  const latest = useRef(acts);
  latest.current = acts;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // A window, a sheet and a menu answer first, each for itself.
        if (event.defaultPrevented || modalIsOpen() || document.querySelector('.studio-sheet'))
          return;
        closeNearest();
        return;
      }
      if (event.repeat || !singleKeyMayAct(event)) return;
      const { step, list, putAway, find } = latest.current;
      const act = {
        j: () => step(1),
        k: () => step(-1),
        l: list,
        // Its name until 0.10. It stands in no list of keys.
        '[': list,
        e: putAway,
        a: () => openAll(main.current),
        '/': find,
      }[event.key];
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [main]);
}
