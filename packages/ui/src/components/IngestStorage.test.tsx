import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LedgerSection } from './IngestStorage.tsx';
import { DeletionWords } from './StorageComposition.tsx';

const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"');

describe('the question before a deletion', () => {
  it.each([undefined, '/work/shop'])('says what is removed and what stays: %s', (project) => {
    const preview = { sessions: 2, bytes: 5000, oldestAt: null, newestAt: null };
    const text = textOf(
      renderToStaticMarkup(<DeletionWords {...(project ? { project } : {})} preview={preview} />),
    );
    expect(text).toContain('permanently removes 2 sessions');
    expect(text).toContain('This cannot be undone.');
    expect(text).toContain("The agents' own records of these sessions stay on this machine.");
  });

  it('speaks of one session as one', () => {
    const preview = { sessions: 1, bytes: 5000, oldestAt: null, newestAt: null };
    expect(
      textOf(renderToStaticMarkup(<DeletionWords project="/work/shop" preview={preview} />)),
    ).toContain("The agent's own record of this session stays on this machine.");
  });
});

describe('the gaps in what was recorded', () => {
  const gap = (reason: string) => {
    const episode = { reason, firstDroppedAt: '2026-12-01T10:00:00.000Z' };
    const health = { gaps: { activeEpisodes: [], recoveredEpisodes: [episode] } };
    return textOf(
      renderToStaticMarkup(
        <LedgerSection health={health as never} now={Date.parse('2026-12-20T10:00:00.000Z')} />,
      ),
    );
  };

  it('are not called recovered when what was missed is too old to read back', () => {
    const text = gap('collection-stopped-past-history');
    expect(text).toContain('Salidium was not recording');
    expect(text).toContain('too long ago to be read back');
    expect(text).not.toContain('recovered');
  });

  it('are called recovered when Salidium lost some events under load', () => {
    expect(gap('hook-pressure')).toContain('Capture gap recovered');
  });
});
