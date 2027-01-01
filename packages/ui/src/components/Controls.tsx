import { useLayoutEffect, useRef } from 'react';
import { isPressedIn } from '../lib/useReturnFocus.ts';

/** Where the documentation is, named once because the settings and the first page both lead to it. */
export const DOCS = 'https://salidium.com/docs';

/**
 * Keeps an open popover on the screen: it gets the height that is left below its top edge and
 * scrolls inside that. In a part of the page that scrolls, the page itself brings the rest up.
 */
function fitToScreen(panel: HTMLElement): void {
  const anchor = panel.offsetParent;
  if (!anchor) return;
  let floor = window.innerHeight;
  for (let el = panel.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') return;
    if (overflowY !== 'visible') floor = Math.min(floor, el.getBoundingClientRect().bottom);
  }
  // Not the panel's own box, which is still moving into place.
  const top = anchor.getBoundingClientRect().top + anchor.clientTop + panel.offsetTop;
  panel.style.maxHeight = `${Math.max(96, floor - top - 8)}px`;
}

/** The item an arrow key leads to in a menu, which goes round at both ends. */
export function itemAfterKey(key: string, current: number, count: number): number | undefined {
  if (count === 0) return undefined;
  if (key === 'ArrowDown') return (current + 1) % count;
  if (key === 'ArrowUp') return current < 0 ? count - 1 : (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
}

/**
 * What a popover owes the reader. It closes on Escape, on a pointer landing anywhere outside and
 * when the keyboard moves on. Focus goes back to its button when closing would lose it. When the
 * panel is a `role="menu"`, it opens on its first item and the arrow keys walk through the rest.
 */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useLayoutEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    const menu = root.querySelector<HTMLElement>('[role="menu"]');
    // What this window does not show would swallow the arrow that leads to it.
    const items = () =>
      Array.from(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []).filter(
        (one) => one.offsetParent !== null,
      );
    let movedOn = false;
    /** Safari takes the keyboard out of here for a press in here, because it gives it to no button. */
    let isPressing = false;

    const onDown = (e: PointerEvent) => {
      isPressing = root.contains(e.target as Node);
      if (!isPressing) closeRef.current();
    };
    const onUp = () => {
      isPressing = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Answered here, so the sheet a popover stands in stays open.
      e.preventDefault();
      closeRef.current();
    };
    const onMenuKey = (e: KeyboardEvent) => {
      const all = items();
      const next = itemAfterKey(e.key, all.indexOf(e.target as HTMLElement), all.length);
      if (next === undefined) return;
      e.preventDefault();
      all[next]?.focus();
    };
    const onFocusOut = (e: FocusEvent) => {
      // Null is the whole window losing focus, or a click on nothing.
      if (isPressing || !(e.relatedTarget instanceof Node) || root.contains(e.relatedTarget))
        return;
      movedOn = true;
      closeRef.current();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
    document.addEventListener('keydown', onKey);
    root.addEventListener('focusout', onFocusOut);
    menu?.addEventListener('keydown', onMenuKey);
    items()[0]?.focus();
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      document.removeEventListener('keydown', onKey);
      root.removeEventListener('focusout', onFocusOut);
      menu?.removeEventListener('keydown', onMenuKey);
      // React puts focus back where it was at the end of a commit, so this waits for the commit.
      queueMicrotask(() => {
        const at = document.activeElement;
        const isOutside = at && at !== document.body && !root.contains(at);
        if (movedOn || (isOutside && !isPressedIn(root))) return;
        root.querySelector<HTMLElement>('button[aria-expanded]')?.focus();
      });
    };
  }, [open]);

  useLayoutEffect(() => {
    const panel = ref.current?.querySelector<HTMLElement>('.sp-pop');
    if (!open || !panel) return;
    const fit = () => fitToScreen(panel);
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [open]);
  return ref;
}
