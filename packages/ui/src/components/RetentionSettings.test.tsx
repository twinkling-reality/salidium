import type { EffectiveOperationalConfig } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { RetentionSettings } from './RetentionSettings.tsx';

const untouched = useAppStore.getState();

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

const set = <T,>(value: T) => ({ value, source: 'default' });
const settings = (enabled: string[], notify: boolean, revision: number) =>
  ({
    revision,
    restartRequired: [],
    values: {
      retention: { days: set('forever') },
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
  return config && <RetentionSettings config={config} />;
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
    const press = (name: string) => act(async () => page.findButtonByText(name)?.dispatchClick());
    await press('CodexOn ✓');
    await press('OpenCode (beta)On ✓');
    await press('Desktop notificationsOff');
    expect(stored).toHaveLength(1);
    while (waiting.length > 0) await act(async () => waiting.shift()?.());
    expect(stored).toEqual([
      { providers: { enabled: ['claude-code', 'salidium/opencode'] } },
      { providers: { enabled: ['claude-code'] } },
      { alerts: { nativeNotifications: true } },
    ]);
    expect(page.findButtonByText('CodexOff')).toBeDefined();
    expect(page.findButtonByText('OpenCode (beta)Off')).toBeDefined();
    expect(page.findButtonByText('Desktop notificationsOn ✓')).toBeDefined();
    await page.unmount();
  });
});
