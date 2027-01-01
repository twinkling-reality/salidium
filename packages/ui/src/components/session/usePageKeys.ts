import { useEffect, useRef } from 'react';
import { modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { closeFold } from './moves.ts';
import { closeLast } from './parts.tsx';

/** The keys that act by themselves, as Settings list them. */
export const KEYS: ReadonlyArray<readonly [key: string, what: string]> = [
  ['j', 'Next Session'],
  ['k', 'Previous Session'],
  ['l', 'Session List'],
  ['/', 'Search'],
  ['a', 'Expand All'],
  ['e', 'Archive'],
];

/** Esc closes what is open, the nearest first, and never leaves the page. */
function closeNearest(): void {
  if (!closeLast()) closeFold();
}

/** Runs what belongs to a key. Esc and the keys with Cmd or Ctrl cannot be switched off. */
export function usePageKeys(acts: {
  step(by: 1 | -1): void;
  list(): void;
  putAway(): void;
  openAll(): void;
  find(): void;
}): void {
  const latest = useRef(acts);
  latest.current = acts;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // A panel and a menu answer first, each for itself.
        if (event.defaultPrevented || modalIsOpen() || document.querySelector('.sp-panel')) return;
        closeNearest();
        return;
      }
      if (event.repeat || !singleKeyMayAct(event)) return;
      const { step, list, putAway, openAll, find } = latest.current;
      const act = {
        j: () => step(1),
        k: () => step(-1),
        l: list,
        // Its name until 0.10. It stands in no list of keys.
        '[': list,
        e: putAway,
        a: openAll,
        '/': find,
      }[event.key];
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
