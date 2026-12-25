import { createContext, Fragment, type ReactNode, useContext, useEffect, useState } from 'react';
import type { PageClient } from '../../api/pageClient.ts';
import { copyText } from '../../lib/copy.ts';

/** What the new pages get from outside. */
interface Around {
  client: PageClient;
  /** The address of a session, or of the list. */
  to(session?: string): string;
}

const AroundContext = createContext<Around | undefined>(undefined);
export const AroundPages = AroundContext.Provider;

export function useAround(): Around {
  const around = useContext(AroundContext);
  if (!around) throw new Error('a part of the new pages stands outside of them');
  return around;
}

/** The small line that says who wrote what follows, and when. */
export function Who({ children }: { children: ReactNode }) {
  return <p className="sp-who">{children}</p>;
}

/** The shaded ground. Only what Salidium recorded stands on it. */
export function Recorded({
  className = '',
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={`sp-recorded ${className}`.trim()}>{children}</div>;
}

/** Opens on a press. Closed, it says what is inside and how much. */
export function Fold({
  id,
  className = '',
  summary,
  onOpen,
  children,
}: {
  id?: string;
  className?: string;
  summary: ReactNode;
  /** Loads what is inside, when it does not stand in the page yet. */
  onOpen?: () => void;
  children: ReactNode;
}) {
  return (
    <details
      id={id}
      className={`sp-fold ${className}`.trim()}
      onToggle={onOpen && ((event) => event.currentTarget.open && onOpen())}
    >
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** Where a long name may break: behind / : and . and, in what is still long, behind _ - and before a capital letter. */
const pieces = (name: string): string[] =>
  name
    .split(/(?<=\w\/)|(?<=\w:)(?=\w)|(?<=\w\.)(?=\w{6})/)
    .flatMap((piece) =>
      piece.length < 23
        ? piece
        : piece.split(/(?<=\w[_-])(?=[\w.[({])|(?<=[a-z0-9])(?=[A-Z][a-z])/),
    );

/** Text in which a long name breaks at its joints, and a short one stays in one piece. */
export function Soft({ text }: { text: string }) {
  return text
    .split(/(\s+)/)
    .flatMap((word) => {
      if (word.length > 22)
        return pieces(word).map((piece, at) => ({ piece, breaks: at > 0, name: /\w/.test(piece) }));
      return { piece: word, breaks: false, name: /\w[/_-]|[a-z][A-Z]/.test(word) };
    })
    .map(({ piece, breaks, name }, at) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text have no name but their place.
      <Fragment key={at}>
        {breaks && <wbr />}
        {name && piece.length < 23 ? <span className="sp-whole">{piece}</span> : piece}
      </Fragment>
    ));
}

/** A file: its name first, then its folder. */
export function Path({ path }: { path: string }) {
  const cut = path.lastIndexOf('/');
  return (
    <span className="sp-path">
      <b>
        <Soft text={path.slice(cut + 1)} />
      </b>
      {cut > 0 && (
        <>
          {' '}
          <span>
            <Soft text={path.slice(0, cut)} />
          </span>
        </>
      )}
    </span>
  );
}

/** A moment, as the sentences write it. */
export function Time({ at, children }: { at: string; children: ReactNode }) {
  return <time dateTime={at}>{children}</time>;
}

/**
 * Copies a text. It says "Copied" only when that happened, and only for a moment. When the browser
 * refuses, `refused` and the text itself stand there, to be copied by hand.
 */
export function CopyPress({
  text,
  refused,
  className = 'sp-btn',
  children,
}: {
  text: string;
  refused: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [end, setEnd] = useState<'copied' | 'refused'>();
  useEffect(() => {
    if (end !== 'copied') return;
    const timer = setTimeout(() => setEnd(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [end]);
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => {
          void copyText(text).then(setEnd);
        }}
      >
        <span aria-live="polite">{end === 'copied' ? 'Copied' : children}</span>
      </button>
      {end === 'refused' && (
        <div className="sp-byhand">
          <p className="sp-note">{refused}</p>
          <textarea
            readOnly
            rows={6}
            value={text}
            aria-label="The text to copy"
            ref={(field) => {
              field?.focus();
              field?.select();
            }}
          />
        </div>
      )}
    </>
  );
}
