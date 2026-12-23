import { useEffect, useRef, useState } from 'react';
import { type Theme, useAppStore } from '../store/appStore.ts';
import { Icon, type IconName } from './Icon.tsx';
import { Loading } from './Loading.tsx';

/**
 * The toolbar controls. Every one of them is the same box (height, corner and hover come from
 * `.btn` in `primitives.css`), and every one of them carries an icon, so the row reads as a set
 * rather than as three unrelated widgets that happen to sit next to each other.
 */

export function ToolButton({
  icon,
  label,
  on,
  controls,
  expanded,
  buttonRef,
  disabled,
  title,
  testId,
  onClick,
}: {
  icon: IconName;
  /**
   * Present for anything that opens or hides content or takes the reader somewhere, absent for the
   * chrome and the settings.
   *
   * That is the whole rule, and the toolbar broke it in one place: Evidence, Rewind and History
   * named themselves while Models & usage (which is the same kind of thing, a body of content it
   * shows and hides) was a bar-chart glyph and a tooltip. The list fold and the theme are icons
   * because they act on the window rather than on the session, and because their glyphs are the
   * two everyone already knows.
   *
   * The clause about going somewhere was added for `ToolLink` below. A destination has the same
   * claim on a name as a panel does, and a stronger one on a touch device, where the `title` that
   * would otherwise stand in for the name is never shown at all.
   */
  label?: string;
  on?: boolean;
  /** The in-page region this control reveals, when it is a disclosure rather than a mode. */
  controls?: string;
  /** Disclosure state, when the highlighted state also carries some other meaning. */
  expanded?: boolean;
  /** Gives a revealed surface a stable place to return keyboard focus when it closes. */
  buttonRef?: React.Ref<HTMLButtonElement>;
  disabled?: boolean;
  title: string;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`btn topbar-btn ${label ? '' : 'btn-icon'} ${on ? 'is-on' : ''}`}
      data-testid={testId}
      onClick={onClick}
      aria-pressed={controls ? undefined : on}
      aria-expanded={controls ? (expanded ?? on) : undefined}
      aria-controls={controls}
      disabled={disabled}
      title={title}
    >
      <Icon name={icon} />
      {label && <span>{label}</span>}
      {!label && <span className="sr-only">{title}</span>}
    </button>
  );
}

/**
 * Where the documentation is, named once because the toolbar and the first screen both point at it.
 */
export const DOCS = 'https://salidium.com/docs';

/**
 * The same control as `ToolButton`, for the one thing on the toolbar that is a destination rather
 * than a state.
 *
 * An anchor rather than a button, because it goes somewhere: the keyboard, the context menu and
 * "open in a new tab" all come from the element being the thing it actually is, and none of them
 * can be had from a button with a click handler. It takes `.btn` so it is the same box as every
 * control beside it, which is the whole point of that primitive.
 *
 * It carries a label for the reason the rule above now states. The row is otherwise all state, so
 * this is the only member of it that leaves the application, and the mark says so.
 */
export function ToolLink({
  icon,
  label,
  href,
  title,
}: {
  icon: IconName;
  label: string;
  href: string;
  title: string;
}) {
  return (
    <a className="btn topbar-btn" href={href} target="_blank" rel="noreferrer" title={title}>
      <Icon name={icon} />
      <span>{label}</span>
    </a>
  );
}

/** Closes on Escape and on a pointer landing anywhere outside, which is what a popover owes you. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
  return ref;
}

/**
 * Shared `.arrives` motion primitive for popovers, drawers, and floating surfaces.
 * Keeps the surface mounted so enter and exit share one reverse-symmetric transition,
 * while toggling `inert` and `aria-hidden` from the same boolean so closed surfaces
 * immediately leave the keyboard tab order and accessibility tree.
 */
export type ArriveDirection = 'down' | 'up' | 'left' | 'right' | 'fade';

export function Arrives({
  open,
  direction = 'down',
  className = '',
  id,
  role,
  ariaLabel,
  testId,
  children,
}: {
  open: boolean;
  direction?: ArriveDirection;
  className?: string;
  id?: string;
  role?: 'dialog' | 'menu' | 'region';
  ariaLabel?: string;
  testId?: string;
  children: React.ReactNode;
}) {
  const sharedClass = `arrives ${open ? 'is-open' : ''} ${className}`.trim();
  if (role === 'dialog') {
    return (
      <div
        id={id}
        role="dialog"
        aria-label={ariaLabel}
        aria-hidden={!open || undefined}
        inert={!open}
        data-arrive={direction}
        data-testid={testId}
        className={sharedClass}
      >
        {children}
      </div>
    );
  }
  if (role === 'menu') {
    return (
      <div
        id={id}
        role="menu"
        aria-label={ariaLabel}
        aria-hidden={!open || undefined}
        inert={!open}
        data-arrive={direction}
        data-testid={testId}
        className={sharedClass}
      >
        {children}
      </div>
    );
  }
  if (role === 'region') {
    return (
      <section
        id={id}
        aria-label={ariaLabel}
        aria-hidden={!open || undefined}
        inert={!open}
        data-arrive={direction}
        data-testid={testId}
        className={sharedClass}
      >
        {children}
      </section>
    );
  }
  return (
    <div
      id={id}
      aria-hidden={!open || undefined}
      inert={!open}
      data-arrive={direction}
      data-testid={testId}
      className={sharedClass}
    >
      {children}
    </div>
  );
}

/**
 * Light, dark, or whatever the system says. One bare circular button cycling three states with
 * stacked rotational cross-fade glyphs matching apps/site, paired with atomic `data-theming`
 * page repaints in `storagePreferences.ts`.
 */
const THEMES: Array<{ value: Theme; label: string }> = [
  { value: 'system', label: 'Match the system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function ThemeToggle() {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const i = Math.max(
    0,
    THEMES.findIndex((t) => t.value === theme),
  );
  const cur = THEMES[i] as (typeof THEMES)[number];
  const next = THEMES[(i + 1) % THEMES.length] as (typeof THEMES)[number];
  const label = `Theme: ${cur.label}. Switch to ${next.label.toLowerCase()}.`;

  return (
    <button
      type="button"
      className="theme-toggle"
      data-theme-state={cur.value}
      onClick={() => setTheme(next.value)}
      aria-label={label}
      title={label}
    >
      <svg
        className="theme-glyph theme-glyph--auto"
        viewBox="0 0 18 18"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="9" cy="9" r="5.75" />
        <path d="M9 3.25a5.75 5.75 0 0 1 0 11.5Z" fill="currentColor" stroke="none" />
      </svg>
      <svg
        className="theme-glyph theme-glyph--sun"
        viewBox="0 0 18 18"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="9" cy="9" r="3.1" />
        <path d="M9 2.25v1.45M9 14.3v1.45M2.25 9h1.45M14.3 9h1.45M4.23 4.23l1.03 1.03M12.74 12.74l1.03 1.03M13.77 4.23l-1.03 1.03M5.26 12.74l-1.03 1.03" />
      </svg>
      <svg
        className="theme-glyph theme-glyph--moon"
        viewBox="0 0 18 18"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M14.2 10.75A5.75 5.75 0 0 1 7.25 3.8a5.85 5.85 0 1 0 6.95 6.95Z" />
      </svg>
    </button>
  );
}

/**
 * A plain inline expander for a secondary list. Not a section: the page has no sections, and the
 * one place this is used is a list of delegated agents inside Evidence.
 */
export function Disclosure({
  label,
  id,
  children,
}: {
  label: string;
  id: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="disclosure">
      <button
        type="button"
        className="disclosure-toggle"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={`disc-${id}`}
      >
        <span className={`chev ${open ? 'is-open' : ''}`} aria-hidden="true">
          ›
        </span>
        {label}
      </button>
      {/*
       * One box that grows, not a box that appears. The body used to be `hidden` and its contents
       * conditionally rendered, so both halves of the gesture were instant while the chevron
       * beside it turned over 120ms: one disclosure on two clocks, and only the smaller half was
       * designed. `visibility` rather than `display` because the row has to keep a height to
       * animate between, and it holds real controls that must leave the tab order when it shuts.
       */}
      <div className={`disclosure-body ${open ? 'is-open' : ''}`} id={`disc-${id}`}>
        <div>{children}</div>
      </div>
    </div>
  );
}

/**
 * Whether Salidium is still receiving events, and nothing else.
 *
 * It printed "live" whenever the stream was open, which is to say on every session including ones
 * that ended days ago. The word read as a claim about the *session*, whose actual state is in the
 * masthead beside its title. A healthy connection is the expected case and says nothing worth a
 * slot on the toolbar, so only the exceptions print.
 *
 * Shared, because the session view and the session list both report this and only one of them was
 * doing it in words: the list printed the connection state's own name, so a reader was shown
 * `closed` with no tooltip and nothing to make of it, four lines of code away from a badge that
 * said "disconnected" and why.
 *
 * The advice is still a `title`, which a touch device never shows. Saying it in text costs a line
 * of the panel head, and the sentence a reader needs once the daemon has actually stopped is on
 * the session error screen, which is where they arrive next.
 */
export function ConnectionBadge({ status }: { status: string }) {
  if (status === 'connecting')
    return (
      <span className="conn conn-warn" title="Opening the connection to the daemon">
        <Loading label="Connecting" />
      </span>
    );
  if (status === 'reconnecting')
    return (
      <span className="conn conn-warn" title="Lost contact with the daemon; retrying">
        <Loading label="Reconnecting" />
      </span>
    );
  if (status === 'closed')
    return (
      <span className="conn conn-bad" title="Not receiving updates; the daemon may have stopped">
        <span className="conn-mark" aria-hidden="true" />
        Disconnected
      </span>
    );
  return null;
}
