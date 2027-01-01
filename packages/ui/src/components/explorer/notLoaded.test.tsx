import { LABELS } from '@salidium/core/facts';
import { examplePages } from '@salidium/core/testing/examplePages';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { NAMES } from '../names.ts';

/** After an update the file has another name, and the browser gets no program under the old one. */
vi.mock('./ExplorerFrame.tsx', () => {
  throw new TypeError('Failed to fetch dynamically imported module');
});

afterEach(closePages);

it('an Explorer that an update took away says how it comes back, and leaves the way to the sessions', async () => {
  const shown = await openPages('#/explore', [examplePages.passed]);
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(shown.findButtonByText(NAMES.reload)).toBeDefined();
  });
  expect(shown.html()).toContain('Salidium may have been updated since this page was opened.');
  expect(shown.findByAttr('href', '#/')?.textContent).toContain(LABELS.sessions);
  const reload = vi.fn();
  Object.assign(window.location, { reload });
  await act(async () => shown.findButtonByText(NAMES.reload)?.dispatchClick());
  expect(reload).toHaveBeenCalledOnce();
  await shown.unmount();
});
