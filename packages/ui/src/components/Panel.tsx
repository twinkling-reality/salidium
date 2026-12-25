import {
  createContext,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
} from 'react';
import '../styles/page.css';
import '../styles/panels.css';
import { useMedia } from '../lib/useMedia.ts';
import { useModalFocus } from '../lib/useModalFocus.ts';
import { useReturnFocus, useTakeFocus } from '../lib/useReturnFocus.ts';
import { useSkipCovered } from '../lib/useSkipCovered.ts';
import { closeLast, Ending, useEscape } from './session/parts.tsx';
import { useKeyboardStays } from './session/useKeyboardStays.ts';

const Leaving = createContext<{ leaving: boolean; onLeft: () => void }>({
  leaving: false,
  onLeft: () => {},
});

/**
 * Keeps a panel in the document while it leaves.
 *
 * Pass the panel, or null once it is closed. React takes away what it is no longer given, and then
 * nothing is left to move, so the last one is held until it says that it has left. After that
 * nothing of it remains: a closed panel draws nothing and reads nothing.
 */
export function PanelPresence({ children }: { children: ReactElement | null }) {
  const held = useRef<ReactElement | null>(null);
  const [, release] = useReducer((count: number) => count + 1, 0);
  const onLeft = useCallback(() => {
    held.current = null;
    release();
  }, []);
  if (children) held.current = children;
  if (!held.current) return null;
  return <Leaving value={{ leaving: children === null, onLeft }}>{held.current}</Leaving>;
}

/**
 * The one frame of Settings, the project map, the raw record and the question before a session is
 * deleted. It lies at the right edge, over what was recorded, and leaves the words in sight. In a
 * narrow window it covers everything, and then the keyboard stays in it as in a modal one.
 */
export function Panel({
  title,
  part,
  views,
  acts,
  modal = false,
  question,
  testId,
  onClose,
  children,
}: {
  title: string;
  /** What it shows now, when it can show several things. */
  part?: string;
  /** The presses that switch between them. */
  views?: ReactNode;
  /** Presses beside the one that closes it. */
  acts?: ReactNode;
  /** The page behind it is dimmed and cannot be used. */
  modal?: boolean;
  /** It asks something, in the words that have this name. Its answers close it, and one of them has the keyboard. */
  question?: string;
  testId?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { leaving, onLeft } = useContext(Leaving);
  const covers = useMedia('(max-width: 899px)') || modal;

  useReturnFocus(!leaving, box, part);
  useTakeFocus(!leaving && !covers, box, part);
  useSkipCovered(!leaving && !covers, box);
  useKeyboardStays(box, 'alone');
  useEscape(!leaving, onClose);
  useModalFocus({
    active: !leaving && covers,
    containerRef: box,
    onClose: closeLast,
    initialFocus: (all) => all.querySelector<HTMLElement>('[data-first]') ?? all,
    shouldRestoreFocus: () => false,
  });
  useEffect(() => {
    if (leaving || covers) return;
    const onKey = (event: KeyboardEvent) => {
      // A list or a field that was opened in it answers first.
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closeLast();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [leaving, covers]);

  useLayoutEffect(() => {
    if (!leaving) return;
    let current = true;
    // Asked of the element rather than timed, so that without motion it leaves at once.
    const motion = box.current?.getAnimations() ?? [];
    Promise.allSettled(motion.map((one) => one.finished)).then(() => {
      if (current) onLeft();
    });
    return () => {
      current = false;
    };
  }, [leaving, onLeft]);

  const role = question ? 'alertdialog' : 'dialog';
  const label = part ? `${title}: ${part}` : title;
  const panel = (
    <div
      ref={box}
      tabIndex={-1}
      {...(covers
        ? { role, 'aria-label': label, 'aria-modal': true }
        : { role: 'complementary', 'aria-label': label })}
      aria-describedby={question}
      className={`sp sp-panel ${question ? 'is-question' : ''} ${leaving ? 'is-leaving' : ''}`.trim()}
      data-testid={testId}
      // One that leaves is still painted, so it is out of reach for as long as that lasts.
      inert={leaving}
      aria-hidden={leaving || undefined}
    >
      <header className="sp-panel-head">
        <h2>{title}</h2>
        {acts}
        {!question && (
          <button type="button" className="sp-press" title="Esc" onClick={onClose}>
            Close<Ending>{title}</Ending>
          </button>
        )}
        {views}
      </header>
      <div className="sp-panel-body">{children}</div>
    </div>
  );
  if (!modal) return panel;
  const aside = (event: MouseEvent) => {
    if (event.target === event.currentTarget) onClose();
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only adds a way for the pointer. Esc and the press close it too.
    <div className={`sp-dim ${leaving ? 'is-leaving' : ''}`.trim()} onMouseDown={aside}>
      {panel}
    </div>
  );
}
