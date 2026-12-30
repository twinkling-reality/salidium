/**
 * Lightweight shared navigation state bridging the adaptive left workspace sidebar
 * (`.side` in `App.tsx`) and `ExplorerPage` so Repositories, Workspace views
 * (`Structure map`, `Local edits`, `Repo health`, `History`, `Compare`), and
 * linked sessions stay in lockstep without prop-drilling or duplicate headers.
 */
import { create } from 'zustand';
import type { ExplorerRepoSummary, ZoneInForce } from '../api/explorerClient.ts';

export type ExplorerDrawerTab = 'edits' | 'health' | 'history' | 'compare';

export interface RegisterRepoInput {
  path: string;
  label?: string;
  /** Neither when the person chose none: the zone stays, or is personal for a new repository. */
  trustZone?: string;
  client?: string;
  ndaLock: boolean;
}

export interface ExplorerNavState {
  repos: ExplorerRepoSummary[];
  selectedRepoId: string;
  drawerTab: ExplorerDrawerTab | null;
  drawerWide: boolean;
  changedFilesCount: number;
  violationsCount: number;
  healthFindingsCount: number;
  addRepoOpen: boolean;
  registering: boolean;
  registerError: string | null;
  onSelectRepo: ((repoId: string) => void) | null;
  onOpenDrawer: ((tab: ExplorerDrawerTab | null) => void) | null;
  onRegisterRepo: ((input: RegisterRepoInput) => Promise<boolean>) | null;
  onZoneOf: ((path: string) => Promise<ZoneInForce>) | null;

  syncSnapshot: (patch: {
    repos?: ExplorerRepoSummary[];
    selectedRepoId?: string;
    drawerTab?: ExplorerDrawerTab | null;
    changedFilesCount?: number;
    violationsCount?: number;
    healthFindingsCount?: number;
    registering?: boolean;
  }) => void;
  bindHandlers: (handlers: {
    onSelectRepo: (repoId: string) => void;
    onOpenDrawer: (tab: ExplorerDrawerTab | null) => void;
    onRegisterRepo: (input: RegisterRepoInput) => Promise<boolean>;
    onZoneOf: (path: string) => Promise<ZoneInForce>;
  }) => void;
  unbindHandlers: () => void;
  setDrawerWide: (wide: boolean) => void;
  toggleDrawerWide: () => void;
  setAddRepoOpen: (open: boolean) => void;
  setRegisterError: (msg: string | null) => void;
}

export const useExplorerNavStore = create<ExplorerNavState>((set) => ({
  repos: [],
  selectedRepoId: '',
  drawerTab: null,
  drawerWide: false,
  changedFilesCount: 0,
  violationsCount: 0,
  healthFindingsCount: 0,
  addRepoOpen: false,
  registering: false,
  registerError: null,
  onSelectRepo: null,
  onOpenDrawer: null,
  onRegisterRepo: null,
  onZoneOf: null,

  syncSnapshot: (patch) => set((state) => ({ ...state, ...patch })),
  bindHandlers: (handlers) => set(handlers),
  unbindHandlers: () =>
    set({
      onSelectRepo: null,
      onOpenDrawer: null,
      onRegisterRepo: null,
      onZoneOf: null,
    }),
  setDrawerWide: (wide) => set({ drawerWide: wide }),
  toggleDrawerWide: () => set((state) => ({ drawerWide: !state.drawerWide })),
  setAddRepoOpen: (open) => set({ addRepoOpen: open, registerError: null }),
  setRegisterError: (msg) => set({ registerError: msg }),
}));
