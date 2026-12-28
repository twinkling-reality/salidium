import { type RefObject, useEffect } from 'react';

/** What can have the keyboard, or was made to take it. */
export const STOPS = 'a[href], button, summary, textarea, [tabindex]';

/** What has the keyboard, and what stood around it at that moment. */
interface Held {
  at: HTMLElement;
  /** From the inside to the outside. */
  around: HTMLElement[];
  /** The last words before it. What a press brings goes on from there. */
  before?: Element | null;
  /** What follows it, the nearest first. */
  behind: Element[];
}

function heldBy(at: HTMLElement, frame: HTMLElement): Held {
  const around: HTMLElement[] = [];
  for (let one = at.parentElement; one && frame.contains(one); one = one.parentElement)
    around.push(one);
  const before = at.previousElementSibling;
  return {
    at,
    around,
    before: Array.from(before?.querySelectorAll('p, pre') ?? []).at(-1) ?? before,
    behind: [at, ...around].flatMap((one) => one.nextElementSibling ?? []),
  };
}

/** The same thing in a new page: of the same kind and with the same words, the nearest one. */
function sameThing(gone: HTMLElement, around: readonly HTMLElement[]): Element | undefined {
  for (const place of around)
    for (const one of place.querySelectorAll(gone.tagName))
      if (one.className === gone.className && one.textContent === gone.textContent) return one;
  return undefined;
}

/** Where the keyboard goes on when what had it is gone. Undefined: nowhere in particular. */
function nextOf({ at, around, before, behind }: Held): Element | null | undefined {
  // It has done its work: the text is there, or the note was read.
  if (at.matches('[data-once]'))
    return [before, around[0], ...behind].find((one) => one?.isConnected);
  const left = around.filter((one) => one.isConnected);
  // The question to another agent stays in its place, whatever becomes of it.
  const asked = left.find((one) => one.matches('.sp-ask'));
  return sameThing(at, left) ?? asked?.querySelector(STOPS);
}

/**
 * The keyboard never falls out of the page, or out of a panel. What had it can go by its own press,
 * or because something new came. Then it goes on in the nearest place that makes sense, at the least
 * at the whole page. `around` is what is watched, the page with what stands beside it. The bar is
 * left out: its menu gives the keyboard back by itself.
 */
export function useKeyboardStays(
  main: RefObject<HTMLElement | null>,
  around: 'beside' | 'alone' = 'beside',
): void {
  useEffect(() => {
    const page = main.current;
    const frame =
      around === 'alone' ? page : (page?.closest<HTMLElement>('.sp-shell') ?? page?.parentElement);
    if (!page || !frame) return;
    let held: Held | undefined;
    const onFocus = ({ target }: FocusEvent) => {
      held = target instanceof HTMLElement && target !== page ? heldBy(target, frame) : undefined;
    };
    const leadOn = () => {
      if (!held || held.at.isConnected) return;
      const next = nextOf(held);
      held = undefined;
      const now = document.activeElement;
      if (now && now !== document.body) return;
      const stop = next instanceof HTMLElement ? next : page;
      if (stop.tabIndex < 0) stop.tabIndex = -1;
      stop.focus({ preventScroll: true });
    };
    // Whoever closes something and knows from where the keyboard came gives it back first.
    const watch = new MutationObserver(() => queueMicrotask(leadOn));
    frame.addEventListener('focusin', onFocus);
    watch.observe(frame, { childList: true, subtree: true });
    return () => {
      frame.removeEventListener('focusin', onFocus);
      watch.disconnect();
    };
  }, [main, around]);
}
