/** An open code slice shows the code as it is now, also after an edit. */
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type ContextPackDto,
  ExplorerClient,
  type ExplorerSseHandlers,
} from '../../api/explorerClient.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { ExplorerPage } from './ExplorerPage.tsx';

afterEach(() => {
  vi.restoreAllMocks();
});

const loc = { path: 'src/quokkaCore/a.ts', startLine: 1, endLine: 2 };
const packOf = (text: string) =>
  ({
    commit: 'a'.repeat(40),
    sourceId: '1',
    tokens: 9,
    budgetTokens: 2_000,
    ranges: [loc],
    locs: text ? [loc] : [],
    text,
    truncated: false,
    dedupedLines: 0,
  }) as unknown as ContextPackDto;

async function openSlice() {
  const client = ExplorerClient.prototype;
  const answer = (name: keyof ExplorerClient, value: unknown) =>
    (vi.spyOn(client, name) as ReturnType<typeof vi.spyOn>).mockResolvedValue(value as never);
  const repo = {
    repoId: '1',
    displayName: 'quokka',
    commit: 'a'.repeat(40),
    dirty: false,
    trustZone: 'personal',
    ndaLock: false,
  };
  answer('listRepos', { repos: [repo] });
  answer('graphOverview', {
    overview: {
      sourceId: '1',
      commit: repo.commit,
      depth: 1,
      concepts: [],
      edges: [],
      elapsedMs: 1,
      subsystems: [
        {
          id: 'sub:quokka',
          label: 'src/quokkaCore',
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
    },
  });
  vi.spyOn(client, 'changeReview').mockRejectedValue(new Error('no'));
  vi.spyOn(client, 'graphExpand').mockRejectedValue(new Error('no'));
  let live: ExplorerSseHandlers = {};
  vi.spyOn(client, 'subscribeEvents').mockImplementation((_, handlers) => {
    live = handlers;
    return () => undefined;
  });
  const read = vi.spyOn(client, 'contextPack');
  const now = (text: string) => read.mockImplementation(async () => ({ pack: packOf(text) }));
  now('1: const old = 1;');

  const page = await mountWithMiniDom(<ExplorerPage token="t" />);
  const settled = (check: () => void) =>
    vi.waitFor(async () => {
      await act(async () => undefined);
      check();
    });
  const click = async (label: string) => {
    await settled(() => expect(page.findButtonByText(label)).toBeDefined());
    await act(async () => page.findButtonByText(label)?.dispatchClick());
  };
  const edited = () =>
    act(async () =>
      live.onWorkingTreeChanged?.({
        repoId: '1',
        overlayRevision: 1,
        dirty: true,
        changedFilesCount: 1,
        changedPaths: [loc.path],
      }),
    );
  await click('Reading');
  await click('View code');
  await settled(() => expect(page.html()).toContain('const old = 1;'));
  return { page, now, read, settled, click, edited };
}

it('reads an open slice again after an edit, and says so when the code is another', async () => {
  const { page, now, read, settled, edited } = await openSlice();
  expect(page.html()).not.toContain('The code changed');
  // An edit elsewhere in the repository.
  await edited();
  await settled(() => expect(read).toHaveBeenCalledTimes(2));
  expect(page.html()).toContain('const old = 1;');
  expect(page.html()).not.toContain('The code changed');

  now('1: const fresh = 2;');
  await edited();
  await settled(() => expect(page.html()).toContain('const fresh = 2;'));
  expect(page.html()).not.toContain('const old = 1;');
  expect(page.html()).toContain('The code changed, so this was read again.');

  now('');
  await edited();
  await settled(() => expect(page.html()).toContain('The code changed, and these lines are gone.'));
  await page.unmount();
});

it('looks again when the edit came before the answer', async () => {
  const { page, now, read, settled, click, edited } = await openSlice();
  let answer: (text: string) => void = () => undefined;
  read.mockImplementation(
    () => new Promise((resolve) => (answer = (text) => resolve({ pack: packOf(text) }))),
  );
  await click('View code');
  await edited();
  expect(read).toHaveBeenCalledTimes(2);
  const late = answer;
  now('1: const fresh = 2;');
  await act(async () => late('1: const old = 1;'));
  await settled(() => expect(page.html()).toContain('const fresh = 2;'));
  await page.unmount();
});

it('marks an open slice that cannot be read again, and one opened later is not marked', async () => {
  const { page, now, read, settled, click, edited } = await openSlice();
  read.mockRejectedValue(new Error('Salidium is stopping.'));
  await edited();
  await settled(() =>
    expect(page.html()).toContain('The code may have changed since, and could not be read again.'),
  );
  expect(page.html()).toContain('const old = 1;');
  now('1: const old = 1;');
  await edited();
  await settled(() => expect(page.html()).not.toContain('could not be read again'));
  now('1: const fresh = 2;');
  await click('View code');
  await settled(() => expect(page.html()).toContain('const fresh = 2;'));
  expect(page.html()).not.toMatch(/The code (may have )?changed/);
  await page.unmount();
});
