import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react';
import { useReturnFocus, useTakeFocus } from '../lib/useReturnFocus.ts';
import { CopyPress, Recorded, Soft, say, Unseen, useEscape } from './session/parts.tsx';

/** A part of a panel, below its title. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** Names with what belongs to them. */
export const Pairs = ({ children }: { children: ReactNode }) => (
  <dl className="sp-pairs">{children}</dl>
);

export function Pair({
  name,
  note,
  children,
}: {
  name: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>
        {children}
        {note && <p className="sp-note">{note}</p>}
      </dd>
    </div>
  );
}

/** From when to when, with the day once where it is the same. */
export function between(from: string | null, to: string | null): string {
  const [first, last] = [from ?? to, to ?? from];
  if (!first || !last) return '';
  const start = say.moment(first);
  const end = say.moment(last, say.shownAt({ at: first }));
  if (!from) return `up to ${start}`;
  return !to || say.moment(last) === start ? `from ${start}` : `from ${start} to ${end}`;
}

/** Enter that is held presses again and again, which would undo what it did first. */
const onlyOnce = (event: KeyboardEvent<HTMLElement>) => {
  if (event.repeat && event.key === 'Enter') event.preventDefault();
};

/**
 * A press. One that cannot act just now keeps the keyboard, so it only says that it is off. A double
 * click counts as one, since after the first another question or another word may stand there.
 */
export function Press({
  off,
  first,
  className = 'sp-btn',
  act,
  onBlur,
  children,
}: {
  off?: boolean;
  /** It has the keyboard when a question opens. */
  first?: boolean;
  className?: string;
  act(): void;
  onBlur?(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={className}
      aria-disabled={off || undefined}
      data-first={first}
      onKeyDown={onlyOnce}
      onClick={(event) => {
        if (!off && event.detail < 2) act();
      }}
      onBlur={onBlur}
    >
      {children}
    </button>
  );
}

/** Presses side by side. */
export const Presses = ({ children }: { children: ReactNode }) => (
  <div className="sp-acts">{children}</div>
);

/**
 * A question in a panel, below what raised it. It takes the keyboard, since its answers do not stand
 * next to that, and gives it back. Esc decides against it.
 */
export function Question({
  text,
  onClose,
  children,
}: {
  text: ReactNode;
  onClose(): void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useReturnFocus(true, box);
  useTakeFocus(true, box);
  useEscape(true, onClose);
  useEffect(() => {
    // Newer versions of Chrome answer with a promise, which React must not get: it would call it.
    box.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <div
      ref={box}
      role="alertdialog"
      aria-label="Confirm"
      aria-describedby="sp-confirm-text"
      tabIndex={-1}
      className="sp-confirm"
    >
      <p id="sp-confirm-text">{text}</p>
      <Presses>{children}</Presses>
    </div>
  );
}

/** A reason that came from elsewhere, as a sentence. */
export const asSentence = (why: string) => (/[.!?]$/.test(why) ? why : `${why}.`);

/** Why something cannot be changed here. */
export const SET_BY_ENVIRONMENT = 'Set by an environment variable on this computer.';

const STEPS: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };

/** One of several, in a line. */
export function Choice<T extends string>({
  name,
  value,
  options,
  disabled,
  arrows,
  testId,
  choose,
}: {
  /** What is chosen, for those who hear it. */
  name: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  /** It is set elsewhere. */
  disabled?: boolean;
  /**
   * Left and Right go to the next one and choose it at once. That is only for the look: whoever wants
   * to scroll must not store anything by it, and Up and Down scroll everywhere.
   */
  arrows?: boolean;
  testId?: string;
  choose(value: NoInfer<T>): void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = STEPS[event.key];
    const at = options.findIndex((one) => one.value === value);
    // With another key an arrow belongs to the browser.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!step || at < 0) return;
    event.preventDefault();
    const to = (at + step + options.length) % options.length;
    const next = options[to];
    if (!next) return;
    choose(next.value);
    event.currentTarget.querySelectorAll('button')[to]?.focus();
  };
  return (
    <fieldset
      className="sp-view"
      aria-label={name}
      disabled={disabled}
      onKeyDown={arrows ? onKeyDown : undefined}
    >
      {options.map((one) => (
        <button
          key={one.value}
          type="button"
          aria-pressed={one.value === value}
          data-testid={testId && `${testId}-${one.value}`}
          onClick={() => choose(one.value)}
        >
          {one.label}
        </button>
      ))}
    </fieldset>
  );
}

/** On or off, with the mark that More has. */
export function Switch({
  label,
  note,
  on,
  off,
  testId,
  set,
}: {
  label: string;
  note?: ReactNode;
  on: boolean;
  off?: boolean;
  testId?: string;
  set(on: boolean): void;
}) {
  return (
    <div className="sp-switch">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-disabled={off || undefined}
        data-testid={testId}
        onKeyDown={onlyOnce}
        onClick={() => {
          if (!off) set(!on);
        }}
      >
        <span>{label}</span>
        <i aria-hidden="true">{on ? 'On ✓' : 'Off'}</i>
      </button>
      {note && <p className="sp-note">{note}</p>}
    </div>
  );
}

/** One of several from a list that opens. */
export function Pick<T extends string | number>({
  label,
  note,
  value,
  options,
  other,
  disabled,
  choose,
}: {
  label: string;
  note?: ReactNode;
  value: T;
  options: ReadonlyArray<readonly [value: T, label: string]>;
  /** The words of a value that is none of these. */
  other?(value: T): string;
  disabled?: boolean;
  choose(value: NoInfer<T>): void;
}) {
  const isOther = other !== undefined && !options.some(([one]) => one === value);
  const all = isOther ? [[value, other(value)] as const, ...options] : options;
  return (
    <label className="sp-pick">
      <span>
        {label}
        {note && <small> {note}</small>}
      </span>
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const chosen = all[event.target.selectedIndex];
          if (chosen) choose(chosen[0]);
        }}
      >
        {all.map(([one, words]) => (
          <option key={one} value={one}>
            {words}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A command for a terminal, and the press that copies it. */
export function Command({ text }: { text: string }) {
  return (
    <Recorded className="sp-piece sp-cmd">
      <code>
        <Soft text={text} />
      </code>
      <CopyPress className="sp-press" text={text}>
        Copy<Unseen>{' the command'}</Unseen>
      </CopyPress>
    </Recorded>
  );
}
