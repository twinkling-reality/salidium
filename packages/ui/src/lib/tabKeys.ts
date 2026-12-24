import type { KeyboardEvent } from 'react';

/** Which tab a key leads to, or undefined for a key that is not for the tabs. */
export function tabAfterKey(key: string, current: number, count: number): number | undefined {
  if (count === 0) return undefined;
  if (key === 'ArrowRight') return (current + 1) % count;
  if (key === 'ArrowLeft') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
}

/**
 * The keyboard for a `role="tablist"`: focus moves together with the selection, so the next press
 * counts from the tab just chosen. Give the selected tab `tabIndex={0}` and the others -1.
 */
export function onTabListKey(event: KeyboardEvent<HTMLElement>): void {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
  const current = tabs.indexOf(event.target as HTMLElement);
  if (current < 0) return;
  const next = tabAfterKey(event.key, current, tabs.length);
  if (next === undefined) return;
  event.preventDefault();
  const tab = tabs[next];
  tab?.focus();
  tab?.click();
  // The full history has its own copy of the view tabs, which leaves with it.
  requestAnimationFrame(() => {
    if (tab && !tab.isConnected) document.getElementById(tab.id)?.focus();
  });
}
