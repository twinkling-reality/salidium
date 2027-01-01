import { act } from 'react';
import { expect, it, vi } from 'vitest';
import type { ChangeReviewDto, ExplorerClient } from '../../api/explorerClient.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { ChangeReviewPanel } from './ChangeReviewPanel.tsx';

async function shown(notRead: ChangeReviewDto['notRead'], dirty: boolean): Promise<string> {
  const review = {
    dirty,
    notRead,
    summary: {
      changedFiles: 0,
      riskLevel: 'low',
      invariantViolationsCount: 0,
      contractDiffsCount: 0,
    },
    changedFiles: [],
    contractDiffs: [],
    soundnessDeltas: [],
    boundaryTestGaps: [],
    blastRadius: { impactPaths: [], affectedEntrypoints: [], newCycles: [], touchedSubsystems: [] },
  } as unknown as ChangeReviewDto;
  const client = {
    changeReview: async () => ({ review, constraints: { constraints: [], promptText: '' } }),
  } as unknown as ExplorerClient;
  const page = await mountWithMiniDom(
    <ChangeReviewPanel client={client} repoId="a" onOpenPack={vi.fn()} onAnnounce={vi.fn()} />,
  );
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(page.html()).toContain('explorer-review-panel');
  });
  const html = page.html();
  await page.unmount();
  return html;
}

it('a folder without an edit is clean', async () => {
  const html = await shown([], false);
  expect(html).toContain('Clean working tree');
  expect(html).toContain('No changes since the last commit.');
  expect(html).not.toContain('Not Fully Read');
});

it('an edit that could not be read is named, and nothing says that the folder is clean', async () => {
  const html = await shown(
    [
      { path: 'src/a.ts', reason: 'not UTF-8 text' },
      { path: null, reason: 'git status failed' },
    ],
    true,
  );
  expect(html).not.toContain('Clean working tree');
  expect(html).not.toContain('No changes since the last commit.');
  expect(html).toContain('No edit that could be read.');
  expect(html).toContain('Not Fully Read');
  expect(html).toContain('src/a.ts');
  expect(html).toContain('not UTF-8 text');
  expect(html).toContain('git status failed');
});

it('files that are missing in the index are named, and the folder without an edit stays clean', async () => {
  const reason = '3 files of this repository are missing in the index of names';
  const html = await shown([{ path: null, reason }], false);
  expect(html).toContain('No changes since the last commit.');
  expect(html).toContain('Not Fully Read');
  expect(html).toContain(reason);
});
