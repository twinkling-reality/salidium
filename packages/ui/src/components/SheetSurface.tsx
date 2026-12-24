import {
  createContext,
  type HTMLAttributes,
  type ReactElement,
  type RefObject,
  useCallback,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
} from 'react';
import { useReturnFocus, useTakeFocus } from '../lib/useReturnFocus.ts';
import { useSkipCovered } from '../lib/useSkipCovered.ts';

const SheetLeaving = createContext<{ leaving: boolean; onLeft: () => void }>({
  leaving: false,
  onLeft: () => {},
});

/**
 * Keeps a sheet in the document while it leaves.
 *
 * Pass the sheet, or null once it is closed. React deletes what it is no longer given, and a
 * deleted sheet has nothing left to animate, so the last one is held until its `SheetSurface`
 * says it has left. After that nothing of it remains: a closed sheet renders and subscribes to
 * nothing.
 */
export function SheetPresence({ children }: { children: ReactElement | null }) {
  const held = useRef<ReactElement | null>(null);
  const [, release] = useReducer((count: number) => count + 1, 0);
  const onLeft = useCallback(() => {
    held.current = null;
    release();
  }, []);
  if (children) held.current = children;
  if (!held.current) return null;
  return (
    <SheetLeaving.Provider value={{ leaving: children === null, onLeft }}>
      {held.current}
    </SheetLeaving.Provider>
  );
}

/** True while the sheet around this component is on its way out. */
export function useSheetLeaving(): boolean {
  return useContext(SheetLeaving).leaving;
}

/**
 * The box of every floating sheet: it slides in, slides out by the same distance, takes the
 * keyboard when it opens and gives it back to the control that opened it. A sheet that is leaving is still painted, so it is
 * inert for as long as that lasts.
 */
export function SheetSurface({
  as: Tag = 'aside',
  surfaceRef,
  modal = false,
  view,
  className,
  children,
  ...attributes
}: HTMLAttributes<HTMLElement> & {
  as?: 'aside' | 'div';
  surfaceRef?: RefObject<HTMLElement | null>;
  /** A modal sheet has `useModalFocus`, which already moves the keyboard. */
  modal?: boolean;
  /** What the sheet shows, when one sheet is switched between several things. */
  view?: string;
}) {
  const ownRef = useRef<HTMLElement | null>(null);
  const ref = surfaceRef ?? ownRef;
  const { leaving, onLeft } = useContext(SheetLeaving);

  useReturnFocus(!leaving && !modal, ref, view);
  useTakeFocus(!leaving && !modal, ref, view);
  useSkipCovered(!leaving && !modal, ref);

  useLayoutEffect(() => {
    if (!leaving) return;
    let current = true;
    // Asked of the element rather than timed, so reduced motion leaves at once.
    const motion = ref.current?.getAnimations() ?? [];
    Promise.allSettled(motion.map((animation) => animation.finished)).then(() => {
      if (current) onLeft();
    });
    return () => {
      current = false;
    };
  }, [leaving, onLeft, ref]);

  return (
    <Tag
      tabIndex={-1}
      {...attributes}
      ref={ref as RefObject<HTMLDivElement | null>}
      className={`studio-sheet ${leaving ? 'is-leaving' : ''} ${className ?? ''}`.trim()}
      inert={leaving}
      aria-hidden={leaving || undefined}
    >
      {children}
    </Tag>
  );
}
