import type { SessionView } from '@salidium/core';
import type { SemanticChange } from '@salidium/protocol';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InlineEvidencePopover } from '../components/canvas/InlineEvidencePopover.tsx';
import { EvidenceSheet } from '../components/EvidenceSheet.tsx';
import { VerdictBadge } from '../components/Report.tsx';
import { SessionCanvas, type SessionCanvasProps } from '../components/SessionCanvas.tsx';
import { timelineBadges } from '../components/timelineAppearance.ts';
import { timelineStops } from '../components/timelineStops.ts';
import { partitionFiles } from '../lib/sessionHygiene.ts';

const LENSES = ['brief', 'system', 'verification', 'sequence'] as const;

const noop = () => {};
const PAGE: Omit<SessionCanvasProps, 'view' | 'cwd' | 'lens'> = {
  sessionId: 's',
  provider: 'claude-code',
  displayedExplanation: undefined,
  showingPersonalized: false,
  hasAlternate: false,
  personalizerOpen: false,
  onClosePersonalizer: noop,
  hasCurrentPresentation: false,
  explanationStatus: 'disabled',
  explanationCadence: 'off',
  onRef: noop,
};

/** What a person reads: the words of the markup, with ` | ` where one element ends. */
const words = (element: ReactElement) =>
  renderToStaticMarkup(element)
    .replace(/<svg.*?<\/svg>/gs, '')
    .replace(/<\/?(?:b|strong|em|code|i)\b[^>]*>/g, '')
    .replace(/<\/?(?:span|button)\b[^>]*>/g, ' ')
    .replace(/<[^>]+>/g, ' | ')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ')
    .replace(/(?: ?\| ?)+/g, ' | ')
    .replace(/ (?=[,;)]|\.(?=\w| [A-Z]))/g, '');

/** The words of a session on each part of its page, for a test that reads them. */
export function pageText(
  view: SessionView,
  cwd: string,
  history: SemanticChange[],
): Record<string, string> {
  const { changes, verified, review, turns } = view;
  const page: Record<string, string> = {
    head: words(
      <VerdictBadge
        verdict={view.verdict}
        strip={view.strip}
        reviewGroups={review.groups}
        repoFileCount={partitionFiles(changes.files, cwd).repoFiles.length}
        rawFileCount={changes.files.length}
        onOpen={noop}
        onOpenChecks={noop}
      />,
    ),
    evidence: words(<EvidenceSheet view={view} cwd={cwd} onRef={noop} />),
    timeline: timelineBadges(turns, verified.runs, changes.commits, timelineStops(history), 1000)
      .map((badge) => badge.label)
      .join('\n'),
  };
  for (const lens of LENSES)
    page[lens] = words(<SessionCanvas {...PAGE} view={view} cwd={cwd} lens={lens} />);
  page.file = changes.files
    .map(({ path }) =>
      words(
        <InlineEvidencePopover
          target={{ nodeKind: 'modified', path }}
          view={view}
          cwd={cwd}
          onClose={noop}
          onRef={noop}
        />,
      ),
    )
    .join('\n');
  return page;
}
