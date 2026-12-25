import { TriadStatusSchema } from '@salidium/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LedgerSection, ToolsSection } from './IngestStorage.tsx';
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

  it.each([
    [
      'collection-paused',
      'You paused collection',
      'What your agents did during the pause was left out, as you asked',
    ],
    [
      'session-forgotten',
      'Deleted sessions were used again',
      'A deleted session is not recorded again, so the new work in it is left out',
    ],
    [
      'collection-pause-marker-invalid',
      'A pause could not be read',
      'What your agents did until it was lifted is not recorded',
    ],
  ])('say what was left out on purpose: %s', (reason, title, left) => {
    const text = gap(reason);
    expect(text).toContain(title);
    expect(text).toContain(left);
    expect(text).not.toMatch(/recovered|missing|captured/i);
  });

  it('are called recovered when Salidium lost some events under load', () => {
    expect(gap('hook-pressure')).toContain('Capture gap recovered');
  });
});

describe('the tools on this machine', () => {
  const shown = (seorak: object) => {
    const none = { discovered: false, mcpConfigured: false };
    const triad = TriadStatusSchema.parse({ seorak, palate: none, noru: none });
    return textOf(renderToStaticMarkup(<ToolsSection triad={triad} />));
  };

  it('stand in Settings with what they recorded', () => {
    expect(shown({ discovered: true, reachable: true, totalCostUsd: 12.5 })).toBe(
      'Tools on this machineSeorak$12.50 spent',
    );
  });

  it('are not named for being installed alone', () => {
    expect(shown({ discovered: true, reachable: true })).toBe('');
  });
});
