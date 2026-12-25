import { useAppStore } from '../store/appStore.ts';

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform ?? '');
/** The keys that open Settings, as this platform writes them. */
export const SETTINGS_KEY = IS_MAC ? '\u2318,' : 'Ctrl+,';

/** Whether a modal surface is open, one that is fading out not counted. */
export function modalIsOpen(): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
    (surface) => !surface.closest('[inert]'),
  );
}

/**
 * Whether the keyboard is in a surface like this one. A floating sheet and a tool in the dock can
 * be open side by side, and both listen for Escape: the one that holds the keyboard closes first.
 */
export function keyboardIsIn(
  surface: '.studio-sheet' | '.session-docked-panel' | '.sp-find' | '.sp-bar',
): boolean {
  return document.activeElement?.closest(surface) != null;
}

/** What takes letters. A slider or a checkbox is an `input` too, and does nothing with them. */
const TAKES_TEXT =
  'textarea, select, input:not([type="range"], [type="checkbox"], [type="radio"], [type="button"])';

/** Whether this key press goes into text the reader is writing. */
function isTyping(event: KeyboardEvent): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches(TAKES_TEXT);
}

/**
 * Whether a shortcut that is one bare key may act on this press. Every listener for such keys asks
 * here, so none of them acts behind a modal surface, inside a text field, or once the reader has
 * turned single-key shortcuts off. Someone who speaks to the computer sets those off by accident.
 */
export function singleKeyMayAct(event: KeyboardEvent): boolean {
  if (!useAppStore.getState().singleKeyShortcuts) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return !isTyping(event) && !modalIsOpen();
}

/** A tooltip that names its key, for as long as that key does something. */
export function useKeyHint(): (label: string, key: string) => string {
  const enabled = useAppStore((s) => s.singleKeyShortcuts);
  return (label, key) => (enabled ? `${label} (${key})` : label);
}
