import { LABELS } from '@salidium/core/facts';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { Printed } from './parts.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('stops the keyboard at a printed text only while it scrolls, and names it then', async () => {
  let look = () => {};
  const boxes: object[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(changed: () => void) {
        look = changed;
      }
      observe(box: object) {
        boxes.push(box);
      }
      disconnect() {}
    },
  );
  const shown = await mountWithMiniDom(<Printed text="1 passed" />);
  const becomes = (height: number) =>
    act(async () => {
      Object.assign(boxes[0] ?? {}, { scrollHeight: height, clientHeight: 260 });
      look();
    });
  await becomes(20);
  expect(shown.html()).toContain('<pre>1 passed</pre>');
  await becomes(900);
  const box = shown.findByAttr('aria-label', LABELS.output);
  expect([box?.tagName, box?.getAttribute('tabindex')]).toEqual(['PRE', '0']);
  await becomes(20);
  expect(shown.html()).not.toContain('tabindex="0"');
  await shown.unmount();
});
