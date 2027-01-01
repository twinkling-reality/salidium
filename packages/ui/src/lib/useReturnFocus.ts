import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

const CONTROL =
  'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * The control the last click landed on, until a key is pressed or something else gets the keyboard.
 *
 * Safari does not focus a button that is clicked, so `document.activeElement` cannot name the
 * opener there. Pressing Enter or Space on a control sends a click too, so what is left for
 * `activeElement` is a shortcut, where the opener is whatever held the keyboard, and a screen
 * reader, which moves the keyboard without a key or a click that the page gets to see.
 */
let clicked: HTMLElement | null = null;
/** Whether the reader has done anything yet. A page that loads with a sheet open has no opener. */
let acted = false;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (event) => {
      acted = true;
      clicked = event.target instanceof Element ? event.target.closest<HTMLElement>(CONTROL) : null;
    },
    true,
  );
  document.addEventListener(
    'focusin',
    (event) => {
      if (!(event.target instanceof Node && clicked?.contains(event.target))) clicked = null;
    },
    true,
  );
  document.addEventListener(
    'keydown',
    () => {
      acted = true;
      clicked = null;
    },
    true,
  );
}

/**
 * Whether the last thing the reader did was a press in here. Safari gives the keyboard to what lies
 * around a pressed button, so there it can be outside although the reader never left.
 */
export const isPressedIn = (surface: Element | null): boolean =>
  clicked !== null && surface?.contains(clicked) === true;

function canTakeFocus(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !element.matches(':disabled') &&
    !element.closest('[inert], [hidden]') &&
    element.getClientRects().length > 0
  );
}

/** The control itself, or the button of the menu it stood in once that menu has closed. */
function returnTarget(element: HTMLElement | null): HTMLElement | undefined {
  if (!element) return undefined;
  if (canTakeFocus(element)) return element;
  const menuButton = element.closest('.pop')?.querySelector<HTMLElement>('button[aria-expanded]');
  return menuButton && canTakeFocus(menuButton) ? menuButton : undefined;
}

/**
 * Brings the keyboard to a surface that is not modal when the reader opens it, so the next Tab
 * reaches what is in it and a screen reader says its name. A surface that puts focus on a field of
 * its own keeps that. Give the surface `tabIndex={-1}`.
 */
export function useTakeFocus(
  open: boolean,
  surfaceRef: RefObject<HTMLElement | null>,
  view = '',
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `view` is the signal that the surface now shows something else.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!open || !acted || !surface || surface.contains(document.activeElement)) return;
    surface.focus({ preventScroll: true });
  }, [open, view, surfaceRef]);
}

/**
 * Hands the keyboard back when a surface that is not modal closes.
 *
 * Focus only moves when closing would otherwise lose it, which is when it is inside the surface
 * or already on the page body. A reader who has moved on to another control keeps their place.
 * Modal surfaces use `useModalFocus`, which also contains the keyboard while they are open.
 *
 * `view` names what the surface shows. When a control outside switches it, that control becomes
 * the one to go back to.
 */
export function useReturnFocus(
  open: boolean,
  surfaceRef: RefObject<HTMLElement | null>,
  view = '',
): void {
  const opener = useRef<HTMLElement | null>(null);
  const lastOutside = useRef<HTMLElement | null>(null);
  const openings = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `view` is the signal that the surface was switched, so whatever switched it has to be read again.
  useLayoutEffect(() => {
    if (!open) return;
    const from = clicked?.isConnected ? clicked : document.activeElement;
    if (!(from instanceof HTMLElement) || from === document.body) return;
    if (!surfaceRef.current?.contains(from)) opener.current = from;
  }, [open, view, surfaceRef]);

  useLayoutEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    const opening = ++openings.current;
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && !surface?.contains(event.target))
        lastOutside.current = event.target;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      // React puts focus back where it was at the end of a commit, so this waits for the commit.
      queueMicrotask(() => {
        if (openings.current !== opening) return;
        const at = document.activeElement;
        if (at && at !== document.body && !surface?.contains(at) && !isPressedIn(surface)) return;
        const target = returnTarget(opener.current) ?? returnTarget(lastOutside.current);
        opener.current = null;
        lastOutside.current = null;
        target?.focus();
      });
    };
  }, [open, surfaceRef]);
}
