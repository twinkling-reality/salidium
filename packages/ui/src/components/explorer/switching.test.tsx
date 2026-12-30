import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ExplorerClient, type GraphOverviewDto } from '../../api/explorerClient.ts';
import { useExplorerNavStore } from '../../store/explorerNavStore.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { ExplorerPage } from './ExplorerPage.tsx';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const repo = (repoId: string, displayName: string) => ({
  repoId,
  displayName,
  commit: 'a'.repeat(40),
  dirty: false,
  trustZone: `client:${displayName}`,
  ndaLock: false,
});
const overviewOf = (word: string): GraphOverviewDto => {
  const loc = { path: `src/${word}Core/a.ts`, startLine: 1, endLine: 2 };
  return {
    sourceId: word,
    commit: 'a'.repeat(40),
    depth: 1,
    concepts: [],
    subsystems: [
      {
        id: `sub:${word}`,
        label: `src/${word}Core`,
        conceptId: 'c',
        role: 'core',
        fileCount: 1,
        lineCount: 2,
        topLanguage: 'TypeScript',
        primaryLoc: loc,
        evidenceRefs: [loc],
        invariants: [],
        filePaths: [loc.path],
        metrics: { fanIn: 0, fanOut: 0, exportedSymbols: 1, openSoundnessSites: 0 },
      },
    ],
    edges: [],
    elapsedMs: 1,
  };
};

it('a repository that cannot be opened does not show the map of the one before', async () => {
  const proto = vi.spyOn(ExplorerClient.prototype, 'listRepos') as ReturnType<typeof vi.spyOn>;
  proto.mockResolvedValue({ repos: [repo('1', 'quokka'), repo('2', 'zebra')] } as never);
  let refuse: (error: Error) => void = () => undefined;
  vi.spyOn(ExplorerClient.prototype, 'graphOverview').mockImplementation((({
    repoId,
  }: {
    repoId: string;
  }) =>
    repoId === '1'
      ? Promise.resolve({ overview: overviewOf('quokka') })
      : new Promise((_, reject) => {
          refuse = reject;
        })) as never);
  vi.spyOn(ExplorerClient.prototype, 'changeReview').mockRejectedValue(new Error('no'));
  vi.spyOn(ExplorerClient.prototype, 'subscribeEvents').mockReturnValue(() => undefined);

  const page = await mountWithMiniDom(<ExplorerPage token="t" />);
  const settled = (check: () => void) =>
    vi.waitFor(async () => {
      await act(async () => undefined);
      check();
    });
  await settled(() => expect(page.html()).toContain('quokkaCore'));
  await act(async () => useExplorerNavStore.getState().onSelectRepo?.('2'));
  // While it is being opened, which can take a while.
  expect(page.html()).not.toContain('quokkaCore');
  await act(async () => refuse(new Error('the repository has no commit yet')));
  await settled(() => expect(page.html()).toContain('the repository has no commit yet'));
  expect(page.html()).not.toContain('quokkaCore');
  await act(async () => useExplorerNavStore.getState().onSelectRepo?.('1'));
  await settled(() => expect(page.html()).toContain('quokkaCore'));
  expect(page.html()).not.toContain('the repository has no commit yet');
  await page.unmount();
});
