import { createInitialState } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type {
  EffectiveOperationalConfig,
  LocalAlertState,
  OperationsOverview,
  PersonalizationSettings,
  PersonalizedExplanation,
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

const presentation = (revision: string, basedOnSeq: number): PersonalizedExplanation => ({
  basedOnSeq,
  model: 'test-personalizer',
  generatedAt: '2026-08-24T12:00:00.000Z',
  profileRevision: revision,
  what: { summary: 'The same factual summary.', currently: null },
  why: { summary: 'A familiar explanation.', lanes: [], chain: ['One safe step'] },
  how: { summary: 'A familiar method.', root: 'root', steps: ['One safe step'] },
  approachChange: null,
  analogies: { why: null, how: null },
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

describe('personalization store lifecycle', () => {
  it('does not let an older profile read overwrite a completed save', async () => {
    let finishRead = (_value: PersonalizationSettings): void => undefined;
    const delayedRead = new Promise<PersonalizationSettings>((resolve) => {
      finishRead = resolve;
    });
    const api = {
      personalizationSettings: () => delayedRead,
      setPersonalizationSettings: async () => profile('r2', 'kitchen'),
    } as unknown as ApiClient;
    useAppStore.setState({ api, personalization: profile('r1', 'soccer') });

    useAppStore.getState().loadPersonalization();
    await useAppStore
      .getState()
      .savePersonalization({ enabled: true, profile: { guidance: 'kitchen' } });
    finishRead(profile('r1', 'soccer'));
    await Promise.resolve();

    expect(useAppStore.getState().personalization).toEqual(profile('r2', 'kitchen'));
  });

  it('clears browser-only presentations when a newer profile revision is observed', async () => {
    const api = {
      personalizationSettings: async () => profile('r2', 'kitchen'),
    } as unknown as ApiClient;
    useAppStore.setState({
      api,
      personalization: profile('r1', 'soccer'),
      personalized: { s1: presentation('r1', 4) },
    });

    useAppStore.getState().loadPersonalization();
    await vi.waitFor(() => expect(useAppStore.getState().personalization?.revision).toBe('r2'));
    expect(useAppStore.getState().personalized).toEqual({});
  });

  it('rejects a result when the explanation changed while generation was running', async () => {
    const api = {
      personalizedPresentation: async () => presentation('r1', 4),
    } as unknown as ApiClient;
    useAppStore.setState({
      api,
      personalization: profile('r1', 'soccer'),
      live: {
        s1: {
          state: { explained: { basedOnSeq: 5 } },
          revision: 1,
          changes: [],
          connection: 'open',
          lastSeenSeq: 0,
        },
      } as never,
    });

    await expect(useAppStore.getState().personalizeSession('s1')).rejects.toThrow(
      'explanation changed',
    );
    expect(useAppStore.getState().personalized).toEqual({});
  });

  it('drops daemon-owned and browser-only personalization after authorization is lost', () => {
    useAppStore.setState({
      api: {} as ApiClient,
      personalization: profile('r1', 'soccer'),
      personalized: { s1: presentation('r1', 4) },
    });

    useAppStore.getState().unauthorized();

    expect(useAppStore.getState().personalization).toBeUndefined();
    expect(useAppStore.getState().personalized).toEqual({});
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
    expect(useAppStore.getState().api).toBeUndefined();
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
      sessions: async () => [],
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
    const { row: _row, away: _away, ...plain } = stays;
    const api = {
      deleteStorage: async () => ({ removedSessions: 1 }),
      operations: async () => operations(1, 30),
      sessions: async () => [plain],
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

    // Owner mode opens requested tab and keeps statsOpen/ingestOpen synchronized
    useAppStore.setState({ authRealm: 'owner' });
    useAppStore.getState().openSettings('storage');
    expect(useAppStore.getState().settingsTab).toBe('storage');
    expect(useAppStore.getState().ingestOpen).toBe(true);
    expect(useAppStore.getState().statsOpen).toBe(false);

    useAppStore.getState().openSettings('models');
    expect(useAppStore.getState().settingsTab).toBe('models');
    expect(useAppStore.getState().statsOpen).toBe(true);
    expect(useAppStore.getState().ingestOpen).toBe(false);

    useAppStore.getState().closeSettings();
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().statsOpen).toBe(false);
    expect(useAppStore.getState().ingestOpen).toBe(false);

    // Reset restores defaults and clears non-default dataset attributes
    useAppStore.getState().resetAppearance();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.dataset.surface).toBeUndefined();
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(document.documentElement.dataset.expression).toBeUndefined();
    expect(document.documentElement.dataset.density).toBeUndefined();
    expect(document.documentElement.dataset.contrast).toBeUndefined();
  });

  it('publishes a new list of changes when an event adds one', () => {
    const session = new EventBuilder('claude-code:live');
    const id = session.sessionId;
    const store = useAppStore.getState();
    store.initLive(
      id,
      createInitialState({ sessionId: id, provider: 'claude-code', providerSessionId: 'live' }),
      [],
    );
    const list = () => useAppStore.getState().live[id]?.changes;

    const before = list();
    store.applyEvents(
      id,
      [session.sessionStarted('/repo'), ...session.edit('edit-1', '/repo/a.ts', 3, 1)],
      [],
    );
    expect(list()?.length).toBeGreaterThan(0);
    expect(list()).not.toBe(before);
  });
});
