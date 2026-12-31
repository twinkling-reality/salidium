import { type RefObject, useCallback, useEffect, useRef } from 'react';
import { isFold, steady } from './moves.ts';

/** The words and the record. The list beside them has folds of its own. */
const PARTS = ':is(.sp-main, .sp-record)';

/**
 * Opens everything on the page, also what a part brings only once it is open, or closes all of it
 * when nothing is closed. What comes later opens too, until something is closed or another request
 * stands there.
 */
export function useOpenAll(shell: RefObject<HTMLElement | null>, turn: string | undefined) {
  const watch = useRef<MutationObserver>(undefined);
  const end = useCallback(() => watch.current?.disconnect(), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another request begins as every page does.
  useEffect(() => end, [end, turn]);
  useEffect(() => {
    const page = shell.current;
    const onToggle = ({ target }: Event) => {
      const fold = target as Element;
      if (isFold(fold) && !fold.open && fold.closest(PARTS)) end();
    };
    // This event does not rise.
    page?.addEventListener('toggle', onToggle, true);
    return () => page?.removeEventListener('toggle', onToggle, true);
  }, [shell, end]);

  return useCallback(() => {
    const page = shell.current;
    if (!page) return;
    end();
    const folds = Array.from(page.querySelectorAll<HTMLDetailsElement>(`${PARTS} details`));
    const open = folds.some((one) => !one.open);
    steady(() => {
      for (const one of folds) one.open = open;
    });
    if (open) {
      watch.current = new MutationObserver((changes) => {
        for (const { addedNodes } of changes)
          for (const node of addedNodes) {
            if (!(node instanceof HTMLElement) || !node.closest(PARTS)) continue;
            if (isFold(node)) node.open = true;
            for (const one of node.querySelectorAll('details')) one.open = true;
          }
      });
      watch.current.observe(page, { childList: true, subtree: true });
      return;
    }
    // The keyboard goes to the line behind which it would be hidden now.
    const outer = folds.find((one) => one.contains(document.activeElement));
    outer?.querySelector('summary')?.focus({ preventScroll: true });
  }, [shell, end]);
}
