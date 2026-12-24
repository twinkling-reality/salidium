import type { StripView, VerdictView } from '@salidium/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { VerdictBadge } from './Report.tsx';

it('counts the files of the repository in the headline, also behind "at least"', () => {
  const headlineOf = (headline: string) =>
    renderToStaticMarkup(
      <VerdictBadge
        verdict={{ headline, tone: 'neutral', epistemic: 'observed', refs: [] } as VerdictView}
        strip={{ status: 'ended' } as StripView}
        repoFileCount={1}
        rawFileCount={3}
        onOpen={() => {}}
        onOpenChecks={() => {}}
      />,
    );
  expect(headlineOf('3 files changed')).toContain('1 file changed');
  expect(headlineOf('At least 3 files changed')).toContain('At least 1 file changed');
});
