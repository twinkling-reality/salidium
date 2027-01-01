import type { DaemonInfo } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageClient } from '../api/pageClient.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { FirstRun } from './FirstRun.tsx';
import { NAMES } from './names.ts';
import { AroundPages } from './session/parts.tsx';

const untouched = useAppStore.getState();
afterEach(() => useAppStore.setState(untouched, true));

type Agent = DaemonInfo['providers'][number];
const agent = (id: string, hookStatus: Agent['hookStatus'], more: Partial<Agent> = {}) =>
  ({ id, hookStatus, hooksInstalled: hookStatus === 'configured', ...more }) as Agent;

/** The page of a list without a session. The agents are as the daemon tells of them. */
async function open(providers?: Agent[]) {
  const connectHooks = vi.fn(async () => {});
  useAppStore.setState({
    connectHooks,
    collectionInfo: providers && ({ providers } as DaemonInfo),
  });
  const page = await mountWithMiniDom(
    <AroundPages value={{ client: {} as PageClient, to: () => '#/', at: () => '', tell: () => {} }}>
      <FirstRun />
    </AroundPages>,
  );
  return { ...page, connectHooks, text: () => page.html().replace(/<[^>]*>/g, ' ') };
}

describe('the page before the first session', () => {
  it('connects an agent that is not connected, and only says so of one that is', async () => {
    const page = await open([agent('claude-code', 'configured'), agent('codex', 'not-configured')]);
    expect(page.text()).toMatch(/Claude Code\s+Connected/);
    expect(page.findButtonByText('Disconnect')).toBeUndefined();
    await act(async () => page.findButtonByText('Connect Codex')?.dispatchClick());
    expect(page.connectHooks.mock.calls).toEqual([['codex']]);
    await page.unmount();
  });

  it('says what an agent needs that was connected once', async () => {
    const page = await open([
      agent('claude-code', 'partial'),
      agent('codex', 'configured', { hookTrust: 'untrusted' }),
    ]);
    expect(page.findButtonByText('Repair Claude Code')).toBeDefined();
    expect(page.text()).toMatch(/Codex\s+Needs Approval/);
    await page.unmount();
  });

  it('claims nothing of the agents before they are known', async () => {
    const page = await open();
    expect(page.text()).not.toMatch(/Connect/);
    await page.unmount();
  });

  it('offers nothing to a device that can only read', async () => {
    useAppStore.setState({ authRealm: 'companion-readonly' });
    const page = await open([agent('claude-code', 'not-configured')]);
    expect(page.text()).toContain(NAMES.noSessions);
    expect(page.text()).not.toMatch(/Connect|Open A Project/);
    await page.unmount();
  });
});
