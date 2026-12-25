import { useLayoutEffect, useRef } from 'react';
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
 * Keeps an open popover on the screen: it gets the height that is left below its top edge and
 * scrolls inside that. In a part of the page that scrolls, the page itself brings the rest up.
 */
function fitToScreen(panel: HTMLElement): void {
  const anchor = panel.offsetParent;
  if (!anchor || panel.classList.contains('is-up')) return;
  let floor = window.innerHeight;
  for (let el = panel.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') return;
    if (overflowY !== 'visible') floor = Math.min(floor, el.getBoundingClientRect().bottom);
  }
  // Not the panel's own box, which is still moving into place.
  const top = anchor.getBoundingClientRect().top + anchor.clientTop + panel.offsetTop;
  panel.style.maxHeight = `${Math.max(96, floor - top - 8)}px`;
}

/** The item an arrow key leads to in a menu, which goes round at both ends. */
export function itemAfterKey(key: string, current: number, count: number): number | undefined {
  if (count === 0) return undefined;
  if (key === 'ArrowDown') return (current + 1) % count;
  if (key === 'ArrowUp') return current < 0 ? count - 1 : (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
}

/**
 * What a popover owes the reader. It closes on Escape, on a pointer landing anywhere outside and
 * when the keyboard moves on. Focus goes back to its button when closing would lose it. When the
 * panel is a `role="menu"`, it opens on its first item and the arrow keys walk through the rest.
 */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useLayoutEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    const menu = root.querySelector<HTMLElement>('[role="menu"]');
    // What this window does not show would swallow the arrow that leads to it.
    const items = () =>
      Array.from(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []).filter(
        (one) => one.offsetParent !== null,
      );
    let movedOn = false;

    const onDown = (e: PointerEvent) => {
      if (!root.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Answered here, so the sheet a popover stands in stays open.
      e.preventDefault();
      closeRef.current();
    };
    const onMenuKey = (e: KeyboardEvent) => {
      const all = items();
      const next = itemAfterKey(e.key, all.indexOf(e.target as HTMLElement), all.length);
      if (next === undefined) return;
      e.preventDefault();
      all[next]?.focus();
    };
    const onFocusOut = (e: FocusEvent) => {
      // Null is the whole window losing focus, or a click on nothing.
      if (!(e.relatedTarget instanceof Node) || root.contains(e.relatedTarget)) return;
      movedOn = true;
      closeRef.current();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    root.addEventListener('focusout', onFocusOut);
    menu?.addEventListener('keydown', onMenuKey);
    items()[0]?.focus();
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      root.removeEventListener('focusout', onFocusOut);
      menu?.removeEventListener('keydown', onMenuKey);
      // React puts focus back where it was at the end of a commit, so this waits for the commit.
      queueMicrotask(() => {
        const at = document.activeElement;
        if (movedOn || (at && at !== document.body && !root.contains(at))) return;
        root.querySelector<HTMLElement>('button[aria-expanded]')?.focus();
      });
    };
  }, [open]);

  useLayoutEffect(() => {
    const panel = ref.current?.querySelector<HTMLElement>('.pop-panel');
    if (!open || !panel) return;
    const fit = () => fitToScreen(panel);
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [open]);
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
