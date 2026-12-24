/** Whether a modal surface is open, one that is fading out not counted. */
export function modalIsOpen(): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
    (surface) => !surface.closest('[inert]'),
  );
}

/** Whether this key press goes into text the reader is writing. */
function isTyping(event: KeyboardEvent): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches('input, textarea, select');
}

/**
 * Whether a shortcut that is one bare key may act on this press. Every listener for such keys asks
 * here, so none of them acts behind a modal surface or inside a text field.
 */
export function singleKeyMayAct(event: KeyboardEvent): boolean {
  return !(event.metaKey || event.ctrlKey || event.altKey) && !isTyping(event) && !modalIsOpen();
}
