import { createContext, useContext, useRef } from 'react';
import { type Notice, placeOf, useEscape } from './parts.tsx';

const NoticeContext = createContext<{ notice?: Notice; close(): void }>({ close: () => undefined });
export const Noticed = NoticeContext.Provider;

/**
 * A word at the edge of the window after a press, with one press beside it. In the document it stands
 * right before the page, so that one Shift and Tab leads there. It comes and goes with its page. Those
 * who hear it are told by a line that stays.
 */
export function NoticeLine() {
  const { notice, close } = useContext(NoticeContext);
  const press = useRef<HTMLButtonElement>(null);
  const end = () => {
    // The press goes with the line, and the keyboard goes on at the page.
    if (press.current && document.activeElement === press.current)
      document.querySelector<HTMLElement>('.sp-main')?.focus({ preventScroll: true });
    close();
  };
  useEscape(notice !== undefined, end);
  if (!notice) return null;
  const { text, act } = notice;
  return (
    <div className="sp-notice">
      <span id={placeOf.notice}>{text}</span>{' '}
      {act && (
        <button
          ref={press}
          type="button"
          aria-describedby={placeOf.notice}
          onClick={() => {
            act.run();
            end();
          }}
        >
          {act.label}
        </button>
      )}
    </div>
  );
}
