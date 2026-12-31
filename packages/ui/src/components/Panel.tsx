import {
  createContext,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
} from 'react';
import '../styles/page.css';
import '../styles/panels.css';
import { useModalFocus } from '../lib/useModalFocus.ts';
import { useReturnFocus } from '../lib/useReturnFocus.ts';
import { Icon } from './Icon.tsx';
import { NAMES } from './names.ts';
import { closeLast, useEscape } from './session/parts.tsx';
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
 * deleted. It stands in the middle over the page, which cannot be used meanwhile. In a narrow window
 * it covers everything. Its head stays where it is, whatever comes below it.
 */
export function Panel({
  title,
  back,
  views,
  acts,
  wide = false,
  question,
  testId,
  onClose,
  children,
}: {
  title: string;
  /** The way to what it was opened from. Esc goes there too. */
  back?: { label: string; act(): void };
  /** The presses that switch between the things it can show. */
  views?: ReactNode;
  /** Presses beside the one that closes it. */
  acts?: ReactNode;
  /** It shows code or printed text. */
  wide?: boolean;
  /** It asks something, in the words that have this name. Its answers close it, and one of them has the keyboard. */
  question?: string;
  testId?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { leaving, onLeft } = useContext(Leaving);

  useReturnFocus(!leaving, box);
  useKeyboardStays(box, 'alone');
  useEscape(!leaving, onClose);
  useEscape(!leaving && back !== undefined, () => back?.act());
  useModalFocus({
    active: !leaving,
    containerRef: box,
    onClose: closeLast,
    initialFocus: (all) => all.querySelector<HTMLElement>('[data-first]') ?? all,
    shouldRestoreFocus: () => false,
  });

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

  const aside = (event: MouseEvent) => {
    if (event.target === event.currentTarget) onClose();
  };
  const kind = [question && 'is-question', wide && 'is-wide', leaving && 'is-leaving'];
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only adds a way for the pointer. Esc and the press close it too.
    <div className={`sp-dim ${leaving ? 'is-leaving' : ''}`.trim()} onMouseDown={aside}>
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: it is a dialog of one kind or the other. */}
      <div
        ref={box}
        tabIndex={-1}
        role={question ? 'alertdialog' : 'dialog'}
        aria-modal
        aria-label={back ? `${back.label}: ${title}` : title}
        aria-describedby={question}
        className={['sp sp-panel', ...kind].filter(Boolean).join(' ')}
        data-testid={testId}
        // One that leaves is still painted, so it is out of reach for as long as that lasts.
        inert={leaving}
        aria-hidden={leaving || undefined}
      >
        <div className="sp-panel-head">
          {back && (
            <button
              type="button"
              className="sp-icon sp-back"
              aria-label={back.label}
              title={back.label}
              onClick={back.act}
            >
              <Icon name="down" />
            </button>
          )}
          <h2>{title}</h2>
          {views}
          {acts}
          {!question && (
            <button
              type="button"
              className="sp-icon"
              aria-label={NAMES.close}
              title={NAMES.close}
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
        <div className="sp-panel-body">{children}</div>
      </div>
    </div>
  );
}
