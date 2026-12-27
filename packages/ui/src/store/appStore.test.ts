import type {
  EffectiveOperationalConfig,
  LocalAlertState,
  OperationsOverview,
  PersonalizationSettings,
} from '@salidium/protocol';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.ts';
import { gateText } from '../lib/gateText.ts';

let useAppStore: typeof import('./appStore.ts').useAppStore;

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
  };
};

const profile = (revision: string, guidance: string): PersonalizationSettings => ({
  version: 2,
  enabled: guidance !== '',
  revision,
  profile: { guidance },
});

const operationalConfig = (revision: number, queueAgeMinutes: number) =>
  ({
    revision,
    values: {
      alerts: {
        queueAgeMinutes: { value: queueAgeMinutes, source: revision ? 'stored' : 'default' },
      },
    },
  }) as unknown as EffectiveOperationalConfig;

const operations = (revision: number, queueAgeMinutes: number): OperationsOverview =>
  ({
    config: operationalConfig(revision, queueAgeMinutes),
    health: {
      observedAt: `2026-08-24T12:00:0${revision}.000Z`,
      overall: 'healthy',
      collection: {
        state: 'active',
        pausedAt: null,
        pauseExpiresAt: null,
        pauseReason: null,
      },
      queue: { files: 0, bytes: 0, oldestAt: null },
      store: { totalBytes: 0, retention: 'forever', lastIngestAt: null },
      gaps: { activeEpisodes: [], recoveredEpisodes: [], omitted: 0 },
    },
    alerts: { contractVersion: 1, observedAt: '2026-08-24T12:00:00.000Z', active: [], recent: [] },
  }) as unknown as OperationsOverview;

beforeAll(async () => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
  useAppStore = (await import('./appStore.ts')).useAppStore;
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe('the saved terms', () => {
  it('stay deleted when an older read of them arrives late', async () => {
    let finishRead = (_value: PersonalizationSettings): void => undefined;
    const delayedRead = new Promise<PersonalizationSettings>((resolve) => {
      finishRead = resolve;
    });
    const api = {
      personalizationSettings: () => delayedRead,
      deletePersonalizationSettings: async () => profile('none', ''),
    } as unknown as ApiClient;
    useAppStore.setState({ api, personalization: profile('r1', 'soccer') });

    useAppStore.getState().loadPersonalization();
    await useAppStore.getState().deletePersonalization();
    finishRead(profile('r1', 'soccer'));
    await Promise.resolve();

    expect(useAppStore.getState().personalization).toEqual(profile('none', ''));
  });

  it('go from the page when the daemon refuses the key', () => {
    useAppStore.setState({ api: {} as ApiClient, personalization: profile('r1', 'soccer') });

    useAppStore.getState().unauthorized();

    expect(useAppStore.getState().personalization).toBeUndefined();
  });
});

describe('a link with a key the daemon refuses', () => {
  const GOOD = 'aaaabbbbccccdddd';

  it('goes back to the key that works, and only asks for one when none does', async () => {
    const { rememberToken, resolveToken } = await import('../api/client.ts');
    rememberToken(GOOD);
    vi.stubGlobal('history', { replaceState: () => {} });
    vi.stubGlobal('window', { location: { hash: '#token=0123456789abcdef', pathname: '/' } });
    const refuse = async () => new Response('{}', { status: 401 });
    vi.stubGlobal('fetch', refuse);

    const link = resolveToken();
    expect(link).toBe('0123456789abcdef');
    useAppStore.getState().setToken(link ?? '');
    const tried = useAppStore.getState().api;
    // Two requests are refused, as on a page load. The second must not sign the good key out.
    await Promise.allSettled([tried?.info(), tried?.info()]);
    expect(useAppStore.getState().api?.authToken).toBe(GOOD);
    expect(useAppStore.getState().authRealm).toBe('owner');
    expect(useAppStore.getState().authRejected).toBe(false);

    await Promise.allSettled([useAppStore.getState().api?.info()]);
    expect(useAppStore.getState().authRejected).toBe('owner');
  });

  it('says a paired device lost its access, which a restart does not take from it', () => {
    useAppStore.getState().setToken('salv_9a8b7c6d5e4f3a2b');
    useAppStore.getState().unauthorized();
    expect(useAppStore.getState().authRejected).toBe('companion-readonly');
    expect(gateText('companion-readonly').command).toBe('npx salidium companion pair');
    expect(gateText('companion-readonly').copy).toContain('scan the code');
    expect(gateText('owner').command).toBe('npx salidium open');
  });

  it('still says so after a reload, until the device is paired again', async () => {
    const reloaded = async () => {
      vi.resetModules();
      const { useAppStore: fresh } = await import('./appStore.ts');
      return fresh.getState();
    };
    const { rememberToken } = await import('../api/client.ts');
    const refuse = (key: string) => {
      rememberToken(key);
      useAppStore.getState().setToken(key);
      useAppStore.getState().unauthorized();
    };
    refuse('salv_9a8b7c6d5e4f3a2b');
    expect(await reloaded()).toMatchObject({ api: undefined, authRejected: 'companion-readonly' });

    rememberToken('salv_0a1b2c3d4e5f6a7b');
    expect((await reloaded()).authRejected).toBe(false);

    refuse(GOOD);
    expect(await reloaded()).toMatchObject({ authRejected: false, authRealm: 'owner' });
  });
});

describe('a window that waits for a key', () => {
  const [OLD, NEW] = ['aaaabbbbccccdddd', 'ffffeeeeddddcccc'];
  const state = () => useAppStore.getState();

  beforeEach(() => localStorage.clear());

  it('takes the one that another window was given, with what was open in it', async () => {
    const { rememberToken } = await import('../api/client.ts');
    rememberToken(OLD);
    state().setToken(OLD);
    state().openRaw('session', 'record');
    state().unauthorized();
    const refused = state();
    expect(refused.authRejected).toBe('owner');
    state().takeSavedKey();
    expect(state()).toBe(refused);
    // Another window tries the old one. It would be refused here again.
    rememberToken(OLD);
    state().takeSavedKey();
    expect(state()).toBe(refused);

    rememberToken(NEW);
    state().takeSavedKey();
    expect(state()).toMatchObject({ authRejected: false, authRealm: 'owner' });
    expect(state().api?.authToken).toBe(NEW);
    expect(state().rawOpen).toEqual({ sessionId: 'session', eventId: 'record' });
    // It waits no more, whatever is saved later.
    const { api } = state();
    rememberToken(OLD);
    state().takeSavedKey();
    expect(state().api).toBe(api);
  });

  it('takes it also when it never had one', async () => {
    const { rememberToken } = await import('../api/client.ts');
    rememberToken(NEW);
    state().takeSavedKey();
    expect(state().api?.authToken).toBe(NEW);
  });

  it('leaves the key of a paired device alone, and such a device waits for its own link', async () => {
    const { rememberToken } = await import('../api/client.ts');
    const [first, second] = ['salv_9a8b7c6d5e4f3a2b', 'salv_0a1b2c3d4e5f6a7b'];
    rememberToken(first);
    state().takeSavedKey();
    expect(state().api).toBeUndefined();

    state().setToken(first);
    state().openRaw('session', 'record');
    state().unauthorized();
    // What it was shown goes with its access.
    expect(state()).toMatchObject({ api: undefined, rawOpen: undefined });
    for (const key of [second, NEW]) {
      rememberToken(key);
      state().takeSavedKey();
      expect(state()).toMatchObject({ api: undefined, authRejected: 'companion-readonly' });
    }
  });
});

describe('daemon connection lifecycle', () => {
  it('reports a stream lost after the initial list loaded and clears it when the stream recovers', () => {
    useAppStore.setState({
      listConnection: 'open',
      daemonError: undefined,
    });

    useAppStore.getState().setListConnection('reconnecting');

    expect(useAppStore.getState().daemonError).toEqual({
      message: 'connection to the daemon was lost',
      unreachable: true,
    });
    expect(useAppStore.getState().listConnection).toBe('reconnecting');

    useAppStore.getState().setListConnection('open');

    expect(useAppStore.getState().daemonError).toBeUndefined();
  });

  it('does not call an initial connection attempt an outage', () => {
    useAppStore.getState().setListConnection('connecting');

    expect(useAppStore.getState().daemonError).toBeUndefined();
  });
});

describe('operations store lifecycle', () => {
  it('does not let an older health poll overwrite an accepted policy write', async () => {
    let finishPoll = (_value: OperationsOverview): void => undefined;
    const delayedPoll = new Promise<OperationsOverview>((resolve) => {
      finishPoll = resolve;
    });
    const updated = operationalConfig(1, 30);
    const api = {
      operations: () => delayedPoll,
      info: async () => ({ home: '/tmp/salidium', providers: [] }),
      setOperationalConfig: async () => updated,
    } as unknown as ApiClient;
    useAppStore.setState({ api, operations: operations(0, 10) });

    useAppStore.getState().loadCollection();
    await useAppStore.getState().setOperationalConfig({ alerts: { queueAgeMinutes: 30 } });
    finishPoll(operations(0, 10));
    await Promise.resolve();
    await Promise.resolve();

    expect(useAppStore.getState().operations?.config).toBe(updated);
    expect(useAppStore.getState().operations?.config.revision).toBe(1);
    expect(useAppStore.getState().operationsPending).toBeUndefined();
  });

  it('merges acknowledged alerts into the latest health and configuration snapshot', async () => {
    let finishAcknowledge = (_value: LocalAlertState): void => undefined;
    const acknowledged = new Promise<LocalAlertState>((resolve) => {
      finishAcknowledge = resolve;
    });
    const api = { acknowledgeAlert: () => acknowledged } as unknown as ApiClient;
    useAppStore.setState({ api, operations: operations(0, 10) });

    const request = useAppStore.getState().acknowledgeAlert('queue-age');
    const latest = operations(2, 60);
    useAppStore.setState({ operations: latest });
    const alerts: LocalAlertState = {
      contractVersion: 1,
      observedAt: '2026-08-24T12:00:03.000Z',
      active: [],
      recent: [],
    };
    finishAcknowledge(alerts);
    await request;

    expect(useAppStore.getState().operations?.health).toBe(latest.health);
    expect(useAppStore.getState().operations?.config).toBe(latest.config);
    expect(useAppStore.getState().operations?.alerts).toBe(alerts);
  });

  it('says what a deletion had to leave', async () => {
    const leftBehind = ['hook payloads set aside in spool/pending (EPERM)'];
    const api = {
      deleteStorage: async () => ({ removedSessions: 1, leftBehind }),
      operations: async () => operations(1, 30),
      info: async () => ({ home: '/tmp/salidium', providers: [] }),
    } as unknown as ApiClient;
    const said = 'Not removed: hook payloads set aside in spool/pending (EPERM).';
    for (const remove of [
      () => useAppStore.getState().deleteStorage({ kind: 'all' }),
      () => useAppStore.getState().deleteStorage({ kind: 'project', project: '/repo' }),
      () => useAppStore.getState().forgetSession('claude-code:a'),
    ]) {
      useAppStore.setState({ api, operationsActionError: undefined });
      await remove();
      expect(useAppStore.getState().operationsActionError).toBe(said);
    }
  });

  it('leaves the list to the stream when a part of the sessions is deleted', async () => {
    const stays = { id: 'stays', cwd: '/other', row: { v: 1 }, away: '2026-08-24T12:00:00.000Z' };
    const api = {
      deleteStorage: async () => ({ removedSessions: 1 }),
      operations: async () => operations(1, 30),
    } as unknown as ApiClient;
    useAppStore.setState({ api, sessions: { stays } as never, sessionOrder: ['stays'] });

    await useAppStore.getState().deleteStorage({ kind: 'project', project: '/repo' });

    expect(useAppStore.getState().sessions).toEqual({ stays });
    expect(useAppStore.getState().operationsPending).toBeUndefined();
  });

  it('keeps an action failure visible after a successful background refresh', async () => {
    const api = {
      acknowledgeAlert: async () => {
        throw new Error('request failed: 500');
      },
      operations: async () => operations(1, 30),
      info: async () => ({ home: '/tmp/salidium', providers: [] }),
    } as unknown as ApiClient;
    useAppStore.setState({ api, operations: operations(0, 10) });

    await expect(useAppStore.getState().acknowledgeAlert('queue-age')).rejects.toThrow(
      'request failed: 500',
    );
    useAppStore.getState().loadCollection();
    await vi.waitFor(() => expect(useAppStore.getState().operations?.config.revision).toBe(1));

    expect(useAppStore.getState().operationsActionError).toBe('request failed: 500');
  });
});

describe('explainer settings updates', () => {
  it('reverts and records an error when saving fails', async () => {
    const previous = {
      cadence: 'off' as const,
      backend: 'auto' as const,
      model: null,
      envOff: false,
      backendLocked: false,
      modelLocked: false,
      activeBackend: 'claude' as const,
      activeModel: null,
      availableBackends: ['claude' as const],
      routes: {
        claudeCode: { backend: 'claude' as const, model: 'claude-sonnet-4-6' },
        codex: { backend: null, model: null },
      },
    };
    const api = {
      setExplainerSettings: async () => {
        throw new Error('request failed: 500');
      },
    } as unknown as ApiClient;
    useAppStore.setState({ api, explainer: previous });

    useAppStore.getState().setExplainerSettings({ cadence: 'session' });
    expect(useAppStore.getState().explainer?.cadence).toBe('session');
    await vi.waitFor(() => expect(useAppStore.getState().explainer?.cadence).toBe('off'));
    expect(useAppStore.getState().explainerError).toBe('request failed: 500');
  });
});

describe('the panels at the right edge', () => {
  it('are never open two at a time', () => {
    useAppStore.getState().openSettings('storage');
    useAppStore.getState().openPanel('where');
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, panel: 'where' });
    useAppStore.getState().openSettings();
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, panel: undefined });
  });
});

describe('atomic theme transitions', () => {
  it('sets data-theming across a double animation frame during interactive theme swaps', () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    useAppStore.getState().setTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.theming).toBe('');
    expect(callbacks).toHaveLength(1);

    callbacks[0]?.(16);
    expect(document.documentElement.dataset.theming).toBe('');
    expect(callbacks).toHaveLength(2);

    callbacks[1]?.(32);
    expect(document.documentElement.dataset.theming).toBeUndefined();

    useAppStore.getState().setTheme('system');
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.dataset.theming).toBe('');
    callbacks[2]?.(48);
    callbacks[3]?.(64);
    expect(document.documentElement.dataset.theming).toBeUndefined();
  });

  it('persists and applies appearance preferences, higher contrast, and unified settings tabs', () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    useAppStore.getState().setAppearance({
      surface: 'paper',
      accent: 'ember',
      expression: 'vivid',
      density: 'compact',
      contrast: 'high',
    });

    expect(document.documentElement.dataset.surface).toBe('paper');
    expect(document.documentElement.dataset.accent).toBe('ember');
    expect(document.documentElement.dataset.expression).toBe('vivid');
    expect(document.documentElement.dataset.density).toBe('compact');
    expect(document.documentElement.dataset.contrast).toBe('high');

    // Companion read-only users stay limited to Appearance tab
    useAppStore.setState({ authRealm: 'companion-readonly' });
    useAppStore.getState().openSettings('storage');
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().settingsTab).toBe('appearance');

    // Owner mode opens the requested tab
    useAppStore.setState({ authRealm: 'owner' });
    useAppStore.getState().openSettings('storage');
    expect(useAppStore.getState().settingsTab).toBe('storage');

    useAppStore.getState().openSettings('models');
    expect(useAppStore.getState().settingsTab).toBe('models');

    useAppStore.getState().closeSettings();
    expect(useAppStore.getState().settingsOpen).toBe(false);

    // Reset restores defaults and clears non-default dataset attributes
    useAppStore.getState().resetAppearance();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.dataset.surface).toBeUndefined();
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(document.documentElement.dataset.expression).toBeUndefined();
    expect(document.documentElement.dataset.density).toBeUndefined();
    expect(document.documentElement.dataset.contrast).toBeUndefined();
  });
});
