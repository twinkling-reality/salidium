import type {
  DaemonInfo,
  ExplainerSettings,
  ExplainerSettingsRequest,
  OperationalConfigPatch,
  OperationsOverview,
  PersonalizationSettings,
  SessionSummary,
  StorageCompactResult,
  StorageDeletionResult,
  StorageDeletionScope,
} from '@salidium/protocol';
import { create } from 'zustand';
import {
  ApiClient,
  type AuthRealm,
  getAuthRealm,
  lostAccess,
  setAuthRealm as persistAuthRealm,
  tokenAccepted,
  tokenRefused,
} from '../api/client.ts';
import {
  type ConnectionStatus,
  errorMessage,
  notRemoved,
  type OperationsAction,
  sortIds,
} from './sessionStoreHelpers.ts';
import {
  type AppearancePreferences,
  applyAppearance,
  applyTheme,
  DEFAULT_APPEARANCE,
  INGEST_KEY,
  type PanelId,
  SIDEBAR_KEY,
  SINGLE_KEYS_KEY,
  STATS_KEY,
  saveAppearance,
  storageGet,
  storageSet,
  storedAppearance,
  storedTheme,
  THEME_KEY,
  type Theme,
  withAtomicTheming,
} from './storagePreferences.ts';

export type SettingsTab = 'appearance' | 'models' | 'storage';

export type { ConnectionStatus, LiveError, OperationsAction } from './sessionStoreHelpers.ts';
export {
  type AccentColor,
  APPEARANCE_KEY,
  type AppearancePreferences,
  type ColorExpression,
  type ContrastMode,
  DEFAULT_APPEARANCE,
  type InterfaceDensity,
  type PanelId,
  type SurfaceTheme,
  type Theme,
} from './storagePreferences.ts';

applyTheme(storedTheme());
applyAppearance(storedAppearance());

interface AppState {
  api: ApiClient | undefined;
  panel: PanelId | undefined;
  openPanel(panel: PanelId): void;
  closePanel(): void;
  sidebarOpen: boolean;
  statsOpen: boolean;
  ingestOpen: boolean;
  ingestFocus: 'storage' | 'operations' | undefined;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  theme: Theme;
  appearance: AppearancePreferences;
  /** Shortcuts that are one bare key, such as `j` for the next session. */
  singleKeyShortcuts: boolean;
  sessions: Record<string, SessionSummary>;
  sessionOrder: string[];
  sessionsLoaded: boolean;
  listConnection: ConnectionStatus;
  rawOpen: { sessionId: string; eventId: string } | undefined;
  explainer: ExplainerSettings | undefined;
  operations: OperationsOverview | undefined;
  collectionInfo: DaemonInfo | undefined;
  collectionLoading: boolean;
  collectionError: string | undefined;
  operationsPending: OperationsAction | undefined;
  operationsActionError: string | undefined;
  personalization: PersonalizationSettings | undefined;
  daemonError: { message: string; unreachable: boolean } | undefined;
  /** Whose key the daemon refused: the owner's, or that of a paired device. */
  authRejected: false | AuthRealm;
  authRealm: AuthRealm;

  setToken(token: string, realm?: AuthRealm): void;
  unauthorized(): void;
  loadExplainer(): void;
  loadCollection(): void;
  setOperationalConfig(settings: OperationalConfigPatch): Promise<void>;
  resetOperationalConfig(key?: string): Promise<void>;
  drainQueue(): Promise<void>;
  acknowledgeAlert(id: string): Promise<void>;
  setCollection(action: 'pause' | 'resume'): Promise<void>;
  disconnectHooks(provider: string): Promise<void>;
  connectHooks(provider: string): Promise<void>;
  forgetSession(sessionId: string): Promise<void>;
  deleteStorage(
    scope: StorageDeletionScope,
    expectedSessions?: number,
  ): Promise<StorageDeletionResult>;
  compactStorage(): Promise<StorageCompactResult>;
  loadPersonalization(): void;
  setExplainerSettings(settings: ExplainerSettingsRequest): void;
  deletePersonalization(): Promise<void>;
  toggleSidebar(): void;
  toggleStats(): void;
  toggleIngest(): void;
  openIngest(focus?: 'storage' | 'operations'): void;
  clearIngestFocus(): void;
  openSettings(tab?: SettingsTab): void;
  closeSettings(): void;
  toggleSettings(tab?: SettingsTab): void;
  setTheme(theme: Theme): void;
  setAppearance(patch: Partial<AppearancePreferences>): void;
  setSingleKeyShortcuts(on: boolean): void;
  resetAppearance(): void;
  syncStoredAppearance(): void;
  removeSession(id: string): void;
  setListConnection(s: ConnectionStatus): void;
  setDaemonError(e: { message: string; unreachable: boolean } | undefined): void;
  openRaw(sessionId: string, eventId: string): void;
  closeRaw(): void;
}

/** Invalidates older profile reads when a write, reconnect, or newer read overtakes them. */
let personalizationLoadGeneration = 0;
/** Invalidates older operations reads when a mutation, reconnect, or newer read overtakes them. */
let operationsLoadGeneration = 0;

export const useAppStore = create<AppState>((set, get) => ({
  api: undefined,
  panel: undefined,
  sidebarOpen: storageGet(SIDEBAR_KEY) !== '0',
  statsOpen: storageGet(STATS_KEY) === '1',
  ingestOpen: storageGet(INGEST_KEY) === '1',
  ingestFocus: undefined,
  settingsOpen: storageGet(STATS_KEY) === '1' || storageGet(INGEST_KEY) === '1',
  settingsTab:
    storageGet(INGEST_KEY) === '1'
      ? 'storage'
      : storageGet(STATS_KEY) === '1'
        ? 'models'
        : 'appearance',
  theme: storedTheme(),
  appearance: storedAppearance(),
  singleKeyShortcuts: storageGet(SINGLE_KEYS_KEY) !== '0',
  sessions: {},
  sessionOrder: [],
  sessionsLoaded: false,
  listConnection: 'connecting',
  rawOpen: undefined,
  explainer: undefined,
  operations: undefined,
  collectionInfo: undefined,
  collectionLoading: false,
  collectionError: undefined,
  operationsPending: undefined,
  operationsActionError: undefined,
  personalization: undefined,
  daemonError: undefined,
  authRejected: lostAccess() && 'companion-readonly',
  authRealm: getAuthRealm(),

  openPanel: (panel) => set({ panel }),
  closePanel: () => set({ panel: undefined }),

  setToken: (token, realm) => {
    personalizationLoadGeneration++;
    operationsLoadGeneration++;
    const resolvedRealm: AuthRealm =
      realm ?? (token.startsWith('salv_') ? 'companion-readonly' : getAuthRealm());
    persistAuthRealm(resolvedRealm);
    // Several requests can be refused at once, so a late refusal must not hit the client after it.
    const api: ApiClient = new ApiClient(token, {
      onUnauthorized: () => {
        if (get().api === api) get().unauthorized();
      },
    });
    set({
      api,
      authRealm: resolvedRealm,
      authRejected: false,
      daemonError: undefined,
      personalization: undefined,
      operations: undefined,
      collectionInfo: undefined,
      collectionLoading: false,
      collectionError: undefined,
      operationsPending: undefined,
      operationsActionError: undefined,
    });
  },
  unauthorized: () => {
    const refused = get().api;
    if (!refused) return;
    const rejectedRealm = get().authRealm;
    const saved = tokenRefused(refused.authToken);
    if (saved) {
      get().setToken(saved, getAuthRealm());
      return;
    }
    personalizationLoadGeneration++;
    operationsLoadGeneration++;
    set({
      api: undefined,
      authRealm: 'owner',
      authRejected: rejectedRealm,
      rawOpen: undefined,
      explainer: undefined,
      operations: undefined,
      collectionInfo: undefined,
      collectionLoading: false,
      collectionError: undefined,
      operationsPending: undefined,
      operationsActionError: undefined,
      personalization: undefined,
    });
  },
  loadExplainer: () => {
    const api = get().api;
    if (!api) return;
    void api.explainerSettings().then(
      (explainer) => set({ explainer }),
      () => {},
    );
  },
  loadCollection: () => {
    const api = get().api;
    if (!api || get().operationsPending) return;
    const request = ++operationsLoadGeneration;
    if (!get().operations) set({ collectionLoading: true, collectionError: undefined });
    const infoPromise = api.info().then((collectionInfo) => {
      if (api === get().api) {
        tokenAccepted(api.authToken);
        const infoRealm = (collectionInfo as { authRealm?: AuthRealm } | undefined)?.authRealm;
        if (infoRealm === 'owner' || infoRealm === 'companion-readonly') {
          persistAuthRealm(infoRealm);
          set({ authRealm: infoRealm, collectionInfo });
        }
      }
      return collectionInfo;
    });
    void Promise.all([api.operations(), infoPromise]).then(
      ([operations, collectionInfo]) => {
        if (request !== operationsLoadGeneration || api !== get().api) return;
        const infoRealm = (collectionInfo as { authRealm?: AuthRealm } | undefined)?.authRealm;
        if (infoRealm === 'owner' || infoRealm === 'companion-readonly') {
          persistAuthRealm(infoRealm);
        }
        set({
          operations,
          collectionInfo,
          ...(infoRealm === 'owner' || infoRealm === 'companion-readonly'
            ? { authRealm: infoRealm }
            : {}),
          collectionLoading: false,
          collectionError: undefined,
        });
      },
      (error) => {
        if (request !== operationsLoadGeneration || api !== get().api) return;
        set({
          collectionLoading: false,
          collectionError: errorMessage(error),
        });
      },
    );
  },
  setCollection: async (action) => {
    const api = get().api;
    if (!api) {
      set({ operationsActionError: 'daemon is not connected' });
      return;
    }
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'collection', operationsActionError: undefined });
    try {
      await api.setCollection(action);
      const operations = await api.operations();
      if (request === operationsLoadGeneration && api === get().api)
        set({ operations, operationsPending: undefined });
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
    }
  },
  setOperationalConfig: async (settings) => {
    const api = get().api;
    const current = get().operations;
    if (!api || !current) throw new Error('operational configuration is not loaded');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'policy', operationsActionError: undefined });
    try {
      const config = await api.setOperationalConfig(settings, current.config.revision);
      if (request === operationsLoadGeneration && api === get().api)
        set((state) => ({
          operations: state.operations ? { ...state.operations, config } : state.operations,
          operationsPending: undefined,
        }));
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
      throw error;
    }
  },
  resetOperationalConfig: async (key) => {
    const api = get().api;
    const current = get().operations;
    if (!api || !current) throw new Error('operational configuration is not loaded');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'reset', operationsActionError: undefined });
    try {
      const config = await api.resetOperationalConfig(key, current.config.revision);
      if (request === operationsLoadGeneration && api === get().api)
        set((state) => ({
          operations: state.operations ? { ...state.operations, config } : state.operations,
          operationsPending: undefined,
        }));
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({ operationsPending: undefined, operationsActionError: errorMessage(error) });
      throw error;
    }
  },
  drainQueue: async () => {
    const api = get().api;
    if (!api) throw new Error('daemon is not connected');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'drain', operationsActionError: undefined });
    try {
      await api.drainQueue();
      const operations = await api.operations();
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operations,
          operationsPending: undefined,
        });
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
      throw error;
    }
  },
  acknowledgeAlert: async (id) => {
    const api = get().api;
    if (!api || !get().operations) throw new Error('operations are not loaded');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'alert', operationsActionError: undefined });
    try {
      const alerts = await api.acknowledgeAlert(id);
      if (request === operationsLoadGeneration && api === get().api)
        set((state) => ({
          operations: state.operations ? { ...state.operations, alerts } : state.operations,
          operationsPending: undefined,
        }));
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({ operationsPending: undefined, operationsActionError: errorMessage(error) });
      throw error;
    }
  },
  disconnectHooks: async (provider) => {
    const api = get().api;
    if (!api) {
      set({ operationsActionError: 'daemon is not connected' });
      return;
    }
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'disconnect', operationsActionError: undefined });
    try {
      await api.disconnectHooks(provider);
      const collectionInfo = await api.info();
      const operations = await api.operations();
      if (request === operationsLoadGeneration && api === get().api)
        set({ operations, collectionInfo, operationsPending: undefined });
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
    }
  },
  connectHooks: async (provider) => {
    const api = get().api;
    if (!api) {
      set({ operationsActionError: 'daemon is not connected' });
      return;
    }
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'connect', operationsActionError: undefined });
    try {
      await api.connectHooks(provider);
      const collectionInfo = await api.info();
      const operations = await api.operations();
      if (request === operationsLoadGeneration && api === get().api)
        set({ operations, collectionInfo, operationsPending: undefined });
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
    }
  },
  forgetSession: async (sessionId) => {
    const api = get().api;
    if (!api) throw new Error('daemon is not connected');
    const result = await api.deleteStorage({ kind: 'session', sessionId });
    set({ operationsActionError: notRemoved(result) });
    get().removeSession(sessionId);
    if (get().operations) get().loadCollection();
  },
  deleteStorage: async (scope, expectedSessions) => {
    const api = get().api;
    if (!api) throw new Error('daemon is not connected');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'storage-delete', operationsActionError: undefined });
    try {
      const result = await api.deleteStorage(scope, expectedSessions);
      const operations = await api.operations();
      // The stream tells the list which sessions are gone. Of all of them it need not hear.
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operations,
          operationsPending: undefined,
          operationsActionError: notRemoved(result),
          ...(scope.kind === 'all' ? { sessions: {}, sessionOrder: [], rawOpen: undefined } : {}),
        });
      return result;
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
      throw error;
    }
  },
  compactStorage: async () => {
    const api = get().api;
    if (!api) throw new Error('daemon is not connected');
    if (get().operationsPending) throw new Error('another operations action is still running');
    const request = ++operationsLoadGeneration;
    set({ operationsPending: 'storage-compact', operationsActionError: undefined });
    try {
      const result = await api.compactStorage();
      const operations = await api.operations();
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operations,
          operationsPending: undefined,
        });
      return result;
    } catch (error) {
      if (request === operationsLoadGeneration && api === get().api)
        set({
          operationsPending: undefined,
          operationsActionError: errorMessage(error),
        });
      throw error;
    }
  },
  loadPersonalization: () => {
    const api = get().api;
    if (!api) return;
    const request = ++personalizationLoadGeneration;
    void api.personalizationSettings().then(
      (personalization) => {
        if (request !== personalizationLoadGeneration || api !== get().api) return;
        set({ personalization });
      },
      () => {},
    );
  },
  setExplainerSettings: (change) => {
    const api = get().api;
    if (!api) return;
    const previous = get().explainer;
    if (previous) set({ explainer: { ...previous, ...change } });
    void api.setExplainerSettings(change).then(
      (explainer) => set({ explainer }),
      () => set({ explainer: previous }),
    );
  },
  deletePersonalization: async () => {
    const api = get().api;
    const current = get().personalization;
    if (!api || !current) throw new Error('personalization is not loaded');
    personalizationLoadGeneration++;
    try {
      const personalization = await api.deletePersonalizationSettings(current.revision);
      set({ personalization });
    } catch (err) {
      if (err instanceof Error && 'status' in err && err.status === 409)
        get().loadPersonalization();
      throw err;
    }
  },
  setTheme: (theme) => {
    storageSet(THEME_KEY, theme);
    applyTheme(theme, { atomic: true });
    set({ theme });
  },
  setAppearance: (patch) =>
    set((s) => {
      const appearance: AppearancePreferences = {
        ...s.appearance,
        ...patch,
      };
      saveAppearance(appearance);
      applyAppearance(appearance, { atomic: true });
      return { appearance };
    }),
  setSingleKeyShortcuts: (singleKeyShortcuts) => {
    storageSet(SINGLE_KEYS_KEY, singleKeyShortcuts ? '1' : '0');
    set({ singleKeyShortcuts });
  },
  resetAppearance: () => {
    const nextTheme: Theme = 'system';
    const nextAppearance: AppearancePreferences = { ...DEFAULT_APPEARANCE };
    storageSet(THEME_KEY, nextTheme);
    saveAppearance(nextAppearance);
    withAtomicTheming(
      () => {
        applyTheme(nextTheme);
        applyAppearance(nextAppearance);
      },
      { atomic: true },
    );
    set({
      theme: nextTheme,
      appearance: nextAppearance,
    });
  },
  syncStoredAppearance: () => {
    const theme = storedTheme();
    const appearance = storedAppearance();
    withAtomicTheming(
      () => {
        applyTheme(theme);
        applyAppearance(appearance);
      },
      { atomic: true },
    );
    set({ theme, appearance });
  },
  toggleSidebar: () =>
    set((s) => {
      const sidebarOpen = !s.sidebarOpen;
      storageSet(SIDEBAR_KEY, sidebarOpen ? '1' : '0');
      return { sidebarOpen };
    }),
  openSettings: (tab) =>
    set((s) => {
      const requested = tab ?? s.settingsTab ?? 'appearance';
      const resolvedTab: SettingsTab =
        s.authRealm === 'companion-readonly' ? 'appearance' : requested;
      const statsOpen = resolvedTab === 'models';
      const ingestOpen = resolvedTab === 'storage';
      storageSet(STATS_KEY, statsOpen ? '1' : '0');
      storageSet(INGEST_KEY, ingestOpen ? '1' : '0');
      return {
        settingsOpen: true,
        settingsTab: resolvedTab,
        statsOpen,
        ingestOpen,
        ingestFocus: resolvedTab === 'storage' ? s.ingestFocus : undefined,
        panel: undefined,
      };
    }),
  closeSettings: () => {
    storageSet(STATS_KEY, '0');
    storageSet(INGEST_KEY, '0');
    set({
      settingsOpen: false,
      statsOpen: false,
      ingestOpen: false,
      ingestFocus: undefined,
    });
  },
  toggleSettings: (tab) => {
    const s = get();
    const resolvedTab: SettingsTab =
      s.authRealm === 'companion-readonly' ? 'appearance' : (tab ?? s.settingsTab ?? 'appearance');
    if (s.settingsOpen && (!tab || s.settingsTab === resolvedTab)) {
      s.closeSettings();
    } else {
      s.openSettings(resolvedTab);
    }
  },
  toggleStats: () =>
    set((s) => {
      const statsOpen = !s.statsOpen;
      storageSet(STATS_KEY, statsOpen ? '1' : '0');
      if (statsOpen) storageSet(INGEST_KEY, '0');
      return {
        statsOpen,
        settingsOpen: statsOpen,
        settingsTab: statsOpen ? 'models' : s.settingsTab,
        ...(statsOpen
          ? {
              ingestOpen: false,
              ingestFocus: undefined,
              panel: undefined,
            }
          : {}),
      };
    }),
  toggleIngest: () =>
    set((s) => {
      const ingestOpen = !s.ingestOpen;
      storageSet(INGEST_KEY, ingestOpen ? '1' : '0');
      if (ingestOpen) storageSet(STATS_KEY, '0');
      return {
        ingestOpen,
        ingestFocus: undefined,
        settingsOpen: ingestOpen,
        settingsTab: ingestOpen ? 'storage' : s.settingsTab,
        ...(ingestOpen
          ? {
              statsOpen: false,
              panel: undefined,
            }
          : {}),
      };
    }),
  openIngest: (focus) => {
    storageSet(INGEST_KEY, '1');
    storageSet(STATS_KEY, '0');
    set({
      ingestOpen: true,
      ingestFocus: focus,
      statsOpen: false,
      settingsOpen: true,
      settingsTab: 'storage',
      panel: undefined,
    });
  },
  clearIngestFocus: () => set({ ingestFocus: undefined }),
  removeSession: (id) =>
    set((s) => {
      const sessions = { ...s.sessions };
      delete sessions[id];
      return {
        sessions,
        sessionOrder: sortIds(sessions),
        rawOpen: s.rawOpen?.sessionId === id ? undefined : s.rawOpen,
      };
    }),
  setListConnection: (listConnection) =>
    set((s) => ({
      listConnection,
      daemonError:
        listConnection === 'open'
          ? undefined
          : listConnection === 'reconnecting' || listConnection === 'closed'
            ? {
                message: 'connection to the daemon was lost',
                unreachable: true,
              }
            : s.daemonError,
    })),
  setDaemonError: (daemonError) => set({ daemonError }),
  openRaw: (sessionId, eventId) => set({ rawOpen: { sessionId, eventId } }),
  closeRaw: () => set({ rawOpen: undefined }),
}));
