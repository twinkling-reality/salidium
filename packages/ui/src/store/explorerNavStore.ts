/** What the list beside the Explorer and its form for a new repository share with its page. */
import { create } from 'zustand';
import type { ExplorerRepoSummary, ZoneInForce } from '../api/explorerClient.ts';

/** What stands in the place of the map. */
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
  /** Why the last one was not added, or what has to be confirmed first. */
  registerError: string | null;
  onSelectRepo: ((repoId: string) => void) | null;
  onZoneOf: ((path: string) => Promise<ZoneInForce>) | null;

  syncSnapshot: (now: { repos: ExplorerRepoSummary[]; selectedRepoId: string }) => void;
  bindHandlers: (handlers: {
    onSelectRepo: (repoId: string) => void;
    onZoneOf: (path: string) => Promise<ZoneInForce>;
  }) => void;
  unbindHandlers: () => void;
  setRegisterError: (why: string | null) => void;
}

export const useExplorerNavStore = create<ExplorerNavState>((set) => ({
  repos: [],
  selectedRepoId: '',
  registerError: null,
  onSelectRepo: null,
  onZoneOf: null,

  syncSnapshot: (now) => set(now),
  bindHandlers: (handlers) => set(handlers),
  unbindHandlers: () => set({ onSelectRepo: null, onZoneOf: null }),
  setRegisterError: (why) => set({ registerError: why }),
}));
