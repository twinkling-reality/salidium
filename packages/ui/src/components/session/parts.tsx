import { inOneLine, LABELS, type Mark, type NotDone, wordsIn } from '@salidium/core/facts';
import type { Run, Words } from '@salidium/protocol';
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { create } from 'zustand';
import { ApiError } from '../../api/client.ts';
import type { PageClient } from '../../api/pageClient.ts';
import { copyText } from '../../lib/copy.ts';
import { useScrolls } from '../../lib/useScrolls.ts';
import { useAppStore } from '../../store/appStore.ts';
import { NAMES } from '../names.ts';
import {
  bringIntoSight,
  isFold,
  showLine,
  steady,
  turn,
  useRecordFold,
  wentInto,
} from './moves.ts';

/** All sentences of Salidium, with the times of this computer. No component writes one. */
export const say = wordsIn(undefined, Date.now());

/** Says that a press brought nothing, and why. */
export function notDone(what: NotDone, error: unknown): string {
  const status = error instanceof ApiError ? error.status : undefined;
  // A part of a page or a search can be missing while the session is there.
  const isGone = status === 404 && what !== 'part' && what !== 'search';
  return say.notDone(what, status === 0 ? 'offline' : isGone ? 'gone' : 'error');
}

/** A word after a press, with one press that takes it back. */
export interface Notice {
  text: string;
  act?: { label: string; run(): void };
}

/** What the new pages get from outside. */
interface Around {
  client: PageClient;
  /** The address of a session, or of the list. */
  to(session?: string): string;
  /** The session that the address names at this moment. Its page comes a little later. */
  at(): string | undefined;
  tell(notice: Notice): void;
}

const AroundContext = createContext<Around | undefined>(undefined);
export const AroundPages = AroundContext.Provider;
/**
 * Which titles stand over what was said, and inside of it. Below a title that has several of them
 * under it both are one step lower.
 */
const TitlesContext = createContext({ over: 'h2', inside: 'h3' } as {
  over: 'h2' | 'h3';
  inside: 'h3' | 'h4';
});
export const useTitles = () => useContext(TitlesContext);
const LOWER = { over: 'h3', inside: 'h4' } as const;
export const OneLower = ({ children }: { children: ReactNode }) => (
  <TitlesContext value={LOWER}>{children}</TitlesContext>
);
/** The session whose page this is. */
const SessionContext = createContext<string | undefined>(undefined);
export const OfSession = SessionContext.Provider;

export function useAround(): Around {
  const around = useContext(AroundContext);
  if (!around) throw new Error('a part of the new pages stands outside of them');
  return around;
}

/** The address of a session, or of the list. The page of a project asks for it wherever it stands. */
export const addressOf = (session?: string) =>
  `#/${session ? `s/${encodeURIComponent(session)}` : ''}`;

/** What is open and closes with Esc, the last one first. */
const open: Array<() => void> = [];

export function useEscape(isOpen: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!isOpen) return;
    const one = () => latest.current();
    open.push(one);
    return () => {
      open.splice(open.indexOf(one), 1);
    };
  }, [isOpen]);
}

export function closeLast(): boolean {
  const last = open.at(-1);
  last?.();
  return last !== undefined;
}

/** The names of the places on the page: a press leads there, or a title names what it stands over. */
export const placeOf = {
  part: (at: number) => `part-${at}`,
  file: (path: string) => `file-${encodeURIComponent(path)}`,
  step: (id: string) => `step-${encodeURIComponent(id)}`,
  run: ({ at, check }: Run) => `run-${encodeURIComponent(`${at} ${check}`)}`,
  session: 'session',
  facts: 'recorded',
  earlier: 'earlier',
  changed: 'changed',
  way: 'way',
  ask: 'ask',
  asked: 'asked',
  notice: 'notice',
};

/** All steps of the session, which the record holds folded away until the menu brings them. */
export const allSteps = () =>
  document.getElementById(placeOf.way)?.querySelector<HTMLDetailsElement>(':scope > details') ??
  undefined;

/**
 * Opens everything around a place and goes there. False: it is not on the page. `from`: what was
 * pressed for it, which stays where it is. With the mouse the keyboard stays there too.
 */
export function goTo(place: string, from?: { pressed: Element; stay: boolean }): boolean {
  const target = document.getElementById(place);
  if (!target) return false;
  if (target.closest('.sp-track[hidden]')) flushSync(() => useRecordFold.setState({ open: true }));
  // All steps stand in the place of the other lines, so they go for the one that is sought.
  const steps = allSteps();
  if (steps?.open && !steps.parentElement?.contains(target) && target.closest('.sp-track'))
    steady(() => {
      steps.open = false;
    }, from?.pressed);
  const fold = isFold(target) ? target : undefined;
  const inside = fold ?? target.querySelector<HTMLDetailsElement>(':scope > details');
  if (inside) turn(inside, true, from?.pressed);
  else
    steady(() => {
      for (let at = target.parentElement; at; at = at.parentElement) if (isFold(at)) at.open = true;
    }, from?.pressed);
  if (fold) showLine(fold);
  else if (place === placeOf.asked) bringIntoSight(target);
  else target.scrollIntoView({ block: 'start' });
  if (from?.stay) return true;
  const stop = fold ? fold.querySelector('summary') : target;
  if (stop && stop.tabIndex < 0) stop.tabIndex = -1;
  stop?.focus({ preventScroll: true });
  if (fold && from) wentInto(fold, from.pressed);
  return true;
}

/** For those who hear the page. Nobody sees it, and who marks the words around it does not copy it. */
export const Unseen = ({ children }: { children: string }) => (
  <span className="sr-only sp-unseen">{children}</span>
);

/** Behind the words of a press: where it leads, or what it closes. */
export const Ending = ({ children }: { children: string }) => <Unseen>{`, ${children}`}</Unseen>;

const isFile = (place: string) => place.startsWith(placeOf.file(''));

function endingOf(place: string): string {
  if (place === placeOf.way) return LABELS.toWay;
  if (place === placeOf.changed) return LABELS.toFiles;
  if (place === placeOf.earlier) return LABELS.toEarlier;
  return isFile(place) ? LABELS.toFile : LABELS.toPart;
}

/** A file to which a press leads and that the page left out. The list of files loads it and goes on. */
export const useSought = create<{ place?: string }>(() => ({}));

/** Goes to a place, and to one that is not there yet as far as it can. */
export function lead(to: string, from?: Parameters<typeof goTo>[1]): void {
  if (goTo(to, from) || !isFile(to)) return;
  goTo(placeOf.changed);
  useSought.setState({ place: to });
}

/** A press that leads to another place on the page. `down`: an arrow shows that it stands below. */
export function Go({
  to,
  down = false,
  children,
}: {
  to: string;
  down?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" className="sp-go" onClick={() => lead(to)}>
      {children}
      {down && <i aria-hidden="true">{'\u00a0↓'}</i>}
      <Ending>{endingOf(to)}</Ending>
    </button>
  );
}

/** The way to the raw record of one entry. */
export function Raw({ id }: { id?: string }) {
  const session = useContext(SessionContext);
  const openRaw = useAppStore((s) => s.openRaw);
  if (!id || !session) return null;
  return (
    <button type="button" className="sp-press" onClick={() => openRaw(session, id)}>
      {NAMES.rawRecord}
    </button>
  );
}

/** A hole in a recorded text: how much is missing, and the record that still holds it. */
export function Gap({ gap, left }: { gap: NonNullable<Words['gap']>; left?: number }) {
  return (
    <>
      <p className="sp-note">{say.gap(gap, left)}</p>
      <Raw id={gap.raw} />
    </>
  );
}

/**
 * What the page did not take along of a text. It comes on a press. `data-once`: with that the press
 * itself goes, and the keyboard goes on at the text that came.
 */
export function Left({ words, load }: { words?: Words; load: () => void }) {
  const more = words && say.left(words);
  if (!more) return null;
  return (
    <button type="button" className="sp-press" onClick={load} data-once>
      {more}
    </button>
  );
}

/** Recorded text as it stands. A long one is scrolled, with the keyboard too. Then it has a name. */
export function Printed({
  text,
  name = LABELS.output,
  className,
}: {
  text: string;
  name?: string;
  className?: string;
}) {
  const [box, scrolls] = useScrolls<HTMLPreElement>(text);
  return (
    <pre
      className={className}
      ref={box}
      {...(scrolls && { tabIndex: 0, role: 'group', 'aria-label': name })}
    >
      {text}
    </pre>
  );
}

/** Marks, with a comma between them. The one colour of the page: what a run printed as failed. */
export function Marks({ list, between = ', ' }: { list: readonly Mark[]; between?: string }) {
  return list.map(({ text, bad }, at) => (
    <Fragment key={text}>
      {at > 0 && between}
      {bad ? <b className="sp-bad">{text}</b> : text}
    </Fragment>
  ));
}

/** The small line that says who wrote what follows, and when. The main ones are titles of the page. */
export function Who({ title = false, children }: { title?: boolean; children: ReactNode }) {
  const { over } = useTitles();
  const Element = title ? over : 'p';
  return <Element className="sp-who">{children}</Element>;
}

/**
 * The shaded ground. Only what Salidium recorded stands on it. Those who hear the page do not see the
 * ground, so for them it is a group with a name.
 */
export function Recorded({
  as: Element = 'div',
  className = '',
  of,
  by,
  children,
}: {
  /** 'aside' for the box that stands beside the words. */
  as?: 'div' | 'aside';
  className?: string;
  /** What it is a record of, as the path of a file. */
  of?: string;
  /** The title in it that names it. */
  by?: string;
  children: ReactNode;
}) {
  return (
    <Element
      role={Element === 'div' ? 'group' : undefined}
      aria-label={by ? undefined : [LABELS.recorded, of].filter(Boolean).join(': ')}
      aria-labelledby={by}
      className={`sp-recorded ${className}`.trim()}
    >
      {children}
    </Element>
  );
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

/** A longer word may break. Any other goes to the next line as a whole. */
const LONG = 24;

/** Behind these signs a browser breaks also a word that would fit into the next line. */
const LOOSE = /[/-]\w/;

/** Where a long name may break: behind / : and . and, in what is still long, behind _ - and before a capital letter. */
const pieces = (name: string): string[] =>
  name
    .split(/(?<=\w\/)|(?<=\w:)(?=\w)|(?<=\w\.)(?=\w{6})/)
    .flatMap((piece) =>
      piece.length > LONG
        ? piece.split(/(?<=\w[_-])(?=[\w.[({])|(?<=[a-z0-9])(?=[A-Z][a-z])/)
        : piece,
    );

/**
 * One line of text in which a long name breaks at its joints, and a short one stays in one piece.
 * Plain words are one text, because some readers of the screen stop at each piece. Hidden signs are
 * shown, and a line break in a command or in a name too.
 */
export function Soft({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const add = (piece: string) => {
    if (piece.length <= LONG && LOOSE.test(piece))
      out.push(
        <span className="sp-whole" key={out.length}>
          {piece}
        </span>,
      );
    else out.push(typeof out.at(-1) === 'string' ? `${out.pop()}${piece}` : piece);
  };
  for (const word of inOneLine(text).split(/(\s+)/))
    (word.length > LONG ? pieces(word) : [word]).forEach((piece, at) => {
      if (at > 0) out.push(<wbr key={out.length} />);
      add(piece);
    });
  return out;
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

/** Entries with a key each, also when two of them have the same name: what is open stays at its own. */
export function keyed<T>(list: readonly T[], nameOf: (one: T) => string): Array<[string, T]> {
  const seen = new Map<string, number>();
  return list.map((one) => {
    const name = nameOf(one);
    const before = seen.get(name) ?? 0;
    seen.set(name, before + 1);
    return [`${name} ${before}`, one];
  });
}

/** The first of a list. The rest is one press away, and the press says how many there are. */
export function Some<T>({
  list,
  most,
  less = 0,
  more,
  children,
}: {
  list: readonly T[];
  most: number;
  /** So many more are not on the page at all. */
  less?: number;
  /** What stands on the press for so many more. */
  more(n: number): ReactNode;
  children(list: readonly T[]): ReactNode;
}) {
  const rest = list.slice(most);
  const absent = less > 0 && <p className="sp-note">{more(less)}</p>;
  return (
    <>
      {children(list.slice(0, most))}
      {rest.length > 0 ? (
        <Fold className="sp-others" summary={more(rest.length + less)}>
          {children(rest)}
          {absent}
        </Fold>
      ) : (
        absent
      )}
    </>
  );
}

/** So many more of a list are not on the page. */
export function Absent({ n = 0, what }: { n?: number; what: Parameters<typeof say.andMore>[1] }) {
  const more = say.andMore(n, what);
  return more && <p className="sp-note">{more}</p>;
}

/** A moment, as the sentences write it. */
export function Time({ at, children }: { at: string; children: ReactNode }) {
  return <time dateTime={at}>{children}</time>;
}

/**
 * Copies a text, or one that is still made. It says "Copied" only when that happened, and only for
 * a moment. When the browser refuses, the text stands there, to be copied by hand.
 */
export function CopyPress({
  text,
  className = 'sp-btn',
  children,
}: {
  text: string | (() => string | Promise<string>);
  className?: string;
  children: ReactNode;
}) {
  const { tell } = useAround();
  const [copied, setCopied] = useState(false);
  const [byHand, setByHand] = useState<string>();
  const press = useRef<HTMLButtonElement>(null);
  useEscape(byHand !== undefined, () => {
    setByHand(undefined);
    press.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    const words = typeof text === 'string' ? text : await text();
    const done = (await copyText(words)) === 'copied';
    setCopied(done);
    setByHand(done ? undefined : words);
  };
  return (
    <>
      <button
        ref={press}
        type="button"
        className={className}
        onClick={() => {
          copy().catch((error) => tell({ text: notDone('part', error) }));
        }}
      >
        <span className={copied ? 'sr-only' : undefined}>{children}</span>
        {copied && <span aria-hidden="true">{LABELS.copied}</span>}
      </button>
      <span className="sr-only" aria-live="polite">
        {copied ? LABELS.copied : ''}
      </span>
      {byHand !== undefined && (
        <ByHand
          text={byHand}
          onClose={() => {
            setByHand(undefined);
            press.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

/** A text that the browser did not copy, marked, so that the keyboard can. */
export function ByHand({ text, onClose }: { text: string; onClose?: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  return (
    <div className="sp-byhand">
      <div className="sp-byhand-head">
        <p className="sp-note">{say.notCopied()}</p>
        {onClose && (
          <button type="button" className="sp-press" onClick={onClose}>
            Close
          </button>
        )}
      </div>
      <textarea ref={field} readOnly rows={6} value={text} aria-label={LABELS.toCopy} />
    </div>
  );
}
