import type { EffectiveOperationalConfig } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ApiClient, ApiError, SILENT } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { AlertLimits, ReadAgents, RetentionSettings } from './RetentionSettings.tsx';
import { closeLast, useEscape } from './session/parts.tsx';

const untouched = useAppStore.getState();

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

const set = <T,>(value: T) => ({ value, source: 'default' });
const settings = (
  enabled: string[],
  notify: boolean,
  revision: number,
  days: 'forever' | number = 'forever',
) =>
  ({
    revision,
    restartRequired: [],
    values: {
      retention: { days: set(days) },
      alerts: {
        nativeNotifications: set(notify),
        queueAgeMinutes: set(10),
        databaseSizeBytes: set(5_000_000_000),
        cooldownMinutes: set(30),
      },
      health: { historyMinutes: set(60) },
      providers: { enabled: set(enabled) },
      ui: { operationsDetail: set('expanded') },
    },
  }) as unknown as EffectiveOperationalConfig;

function Shown() {
  const config = useAppStore((state) => state.operations?.config);
  return (
    config && (
      <>
        <RetentionSettings config={config} />
        <ReadAgents config={config} />
        <AlertLimits config={config} />
      </>
    )
  );
}

describe('the limits in Settings', () => {
  it('are all stored when several are changed before the first is saved', async () => {
    const waiting: (() => void)[] = [];
    const stored: unknown[] = [];
    let now = settings(['claude-code', 'codex', 'salidium/opencode'], false, 0);
    const api = {
      setOperationalConfig: (patch: {
        providers?: { enabled: string[] };
        alerts?: { nativeNotifications: boolean };
      }) => {
        stored.push(patch);
        now = settings(
          patch.providers?.enabled ?? now.values.providers.enabled.value,
          patch.alerts?.nativeNotifications ?? now.values.alerts.nativeNotifications.value,
          now.revision + 1,
        );
        const answer = now;
        return new Promise((resolve) => waiting.push(() => resolve(answer)));
      },
    } as unknown as ApiClient;
    useAppStore.setState({ api, operations: { config: now } as never });
    const page = await mountWithMiniDom(<Shown />);
    /** Off and On of one row, by its name. */
    const side = (name: string, label: 'Off' | 'On') => {
      const row = page.findByAttr('aria-label', name);
      return row?.findAll((el) => el.tagName === 'BUTTON' && el.textContent === label)[0];
    };
    const press = (name: string, label: 'Off' | 'On') =>
      act(async () => side(name, label)?.dispatchClick());
    const isOn = (name: string) =>
      [side(name, 'Off'), side(name, 'On')].map((one) => one?.getAttribute('aria-pressed'));
    expect(isOn('Codex')).toEqual(['false', 'true']);
    await press('Codex', 'Off');
    await press('OpenCode (Beta)', 'Off');
    await press('Notifications', 'On');
    expect(stored).toHaveLength(1);
    while (waiting.length > 0) await act(async () => waiting.shift()?.());
    expect(stored).toEqual([
      { providers: { enabled: ['claude-code', 'salidium/opencode'] } },
      { providers: { enabled: ['claude-code'] } },
      { alerts: { nativeNotifications: true } },
    ]);
    expect(isOn('Codex')).toEqual(['true', 'false']);
    expect(isOn('OpenCode (Beta)')).toEqual(['true', 'false']);
    expect(isOn('Notifications')).toEqual(['false', 'true']);
    await page.unmount();
  });
});

describe('a shorter time for the history', () => {
  const counted = (sessions: number) => ({ sessions, bytes: 4096, oldestAt: null, newestAt: null });

  /** Asked for 30 days, with a deletion that ends like this and the numbers of each count. */
  const asked = async (reason: ApiError, ...counts: number[]) => {
    const api = {
      previewStorageDeletion: async () => counted(counts.shift() ?? 0),
      deleteStorage: () => Promise.reject(reason),
    } as unknown as ApiClient;
    useAppStore.setState({ api, operations: { config: settings([], false, 0) } as never });
    const page = await mountWithMiniDom(<Shown />);
    await act(async () => page.findList()?.dispatchChoice(1));
    const press = (name: string) => act(async () => page.findButtonByText(name)?.dispatchClick());
    return { page, press };
  };

  it('asks with the new number when that has changed', async () => {
    const { page, press } = await asked(
      new ApiError('session count changed', 409, counted(4) as never),
      3,
    );
    await press('Delete 3 Sessions');
    expect(page.findButtonByText('Delete 4 Sessions') !== undefined).toBe(true);
    await page.unmount();
  });

  it('counts again when no answer to the deletion came', async () => {
    const { page, press } = await asked(new ApiError(SILENT, 0), 3, 2, 0);
    await press('Delete 3 Sessions');
    expect(page.findButtonByText('Delete 2 Sessions') !== undefined).toBe(true);
    await press('Delete 2 Sessions');
    expect(page.html()).toContain('There is nothing to delete right now.');
    expect(page.findButtonByText('Keep 30 Days') !== undefined).toBe(true);
    // The next look at the settings says that it holds already, so nothing can be cancelled any more.
    const config = settings([], false, 1, 30);
    await act(async () => useAppStore.setState({ operations: { config } as never }));
    expect(page.findButtonByText('Cancel') === undefined).toBe(true);
    await page.unmount();
  });

  it('cancels the confirmation on Escape before closing Settings', async () => {
    const closePanel = vi.fn();
    function WithPanel() {
      useEscape(true, closePanel);
      return <Shown />;
    }
    const api = {
      previewStorageDeletion: async () => counted(3),
      deleteStorage: () => new Promise(() => {}),
    } as unknown as ApiClient;
    useAppStore.setState({ api, operations: { config: settings([], false, 0) } as never });
    const page = await mountWithMiniDom(<WithPanel />);
    await act(async () => page.findList()?.dispatchChoice(1));
    expect(page.findButtonByText('Cancel') !== undefined).toBe(true);
    await act(async () => closeLast());
    expect(page.findButtonByText('Cancel') === undefined).toBe(true);
    expect(closePanel).not.toHaveBeenCalled();
    await page.unmount();
  });
});
