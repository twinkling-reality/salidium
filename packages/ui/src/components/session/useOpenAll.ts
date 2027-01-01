import { type RefObject, useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { foldRecord, isFold, isRecordOut, recordLine, steady, useRecordFold } from './moves.ts';
import { allSteps } from './parts.tsx';

/** The words and the record. The list beside them has folds of its own. */
const PARTS = ':is(.sp-main, .sp-record)';

/**
 * Whether a fold stands there now. All steps are asked for in the menu, and then they stand in the
 * place of the other lines of the record.
 */
function isThere(fold: Element): boolean {
  if (!fold.closest('.sp-record')) return fold.closest(PARTS) !== null;
  const steps = allSteps();
  return Boolean(steps?.open) === Boolean(steps?.contains(fold));
}

/**
 * Opens every fold that stands there, also what one brings only once it is open, or closes all of them
 * when nothing is closed. The record of a narrow window is a part like the others. What comes later
 * opens too, until something is closed or another request stands there.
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
    const folds = Array.from(page.querySelectorAll<HTMLDetailsElement>('details')).filter(isThere);
    const isIn = recordLine() !== undefined && !isRecordOut();
    const open = isIn || folds.some((one) => !one.open);
    if (isIn) flushSync(() => useRecordFold.setState({ open }));
    steady(() => {
      for (const one of folds) one.open = open;
    });
    if (open) {
      watch.current = new MutationObserver((changes) => {
        for (const { addedNodes } of changes)
          for (const node of addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            for (const one of [node, ...node.querySelectorAll('details')])
              if (isFold(one) && isThere(one)) one.open = true;
          }
      });
      watch.current.observe(page, { childList: true, subtree: true });
      return;
    }
    // The keyboard goes to the line behind which it would be hidden now.
    const outer = folds.find((one) => one.contains(document.activeElement));
    outer?.querySelector('summary')?.focus({ preventScroll: true });
    if (isRecordOut()) foldRecord();
  }, [shell, end]);
}
