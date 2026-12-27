import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { Panel } from './Panel.tsx';
import { Press, Switch } from './panelParts.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a press', () => {
  it('acts once when it is clicked twice fast, and again for the next click', async () => {
    const done = vi.fn();
    const page = await mountWithMiniDom(<Press act={done}>Pause</Press>);
    const click = (detail: number) =>
      act(async () => page.findButtonByText('Pause')?.dispatchClick(detail));
    for (const detail of [1, 2, 3]) await click(detail);
    expect(done).toHaveBeenCalledTimes(1);
    await click(1);
    // From the keyboard no clicks are counted.
    await click(0);
    expect(done).toHaveBeenCalledTimes(3);
    await page.unmount();
  });

  it.each([
    [
      'Pause',
      <Press key="press" act={() => {}}>
        Pause
      </Press>,
    ],
    ['SoundsOff', <Switch key="switch" label="Sounds" on={false} set={() => {}} />],
  ])('is pressed once by Enter, however long that is held: %s', async (name, press) => {
    const page = await mountWithMiniDom(press);
    const isTaken = (key: string, repeat: boolean) =>
      page.findButtonByText(name)?.dispatchKey(key, { repeat });
    expect(isTaken('Enter', false)).toBe(false);
    expect(isTaken('Enter', true)).toBe(true);
    // The others are left to the browser. Space presses only when it is let go.
    expect(isTaken(' ', true)).toBe(false);
    expect(isTaken('Tab', true)).toBe(false);
    await page.unmount();
  });
});

describe('a panel header', () => {
  it('uses a div rather than a header landmark', async () => {
    const page = await mountWithMiniDom(
      <Panel title="Settings" onClose={() => {}}>
        <p>Body</p>
      </Panel>,
    );
    expect(page.html()).toContain('<div class="sp-panel-head">');
    expect(page.html()).not.toContain('<header');
    await page.unmount();
  });
});
