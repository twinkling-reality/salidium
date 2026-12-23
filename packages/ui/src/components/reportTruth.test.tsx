import type { SessionView } from '@salidium/core';
import type { SessionSummary } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { matchCommands, matchSessions } from '../lib/paletteSearch.ts';
import { attentionCount, needsCheck, resolveSessionTrust } from '../lib/sessionHygiene.ts';
import { sessionRequests } from '../lib/sessionRequests.ts';
import { groundingBadge } from './canvas/VerificationMatrixLens.tsx';
import { facetsForPreset, sourceLabel } from './HistoryFilter.tsx';
import { perDayLabel } from './IngestStorage.tsx';
import { writeLogNote } from './StorageComposition.tsx';

describe('what was asked', () => {
  const view = (...prompts: string[]) =>
    ({
      turns: prompts.map((prompt) => ({ prompt })),
      report: { ask: { text: prompts.at(-1) ?? '' } },
    }) as unknown as SessionView;

  it('calls the first request the original one, and a later one the latest', () => {
    expect(sessionRequests(view('Move invoice numbering', 'Backfill the existing rows'))).toEqual({
      original: 'Move invoice numbering',
      latest: 'Backfill the existing rows',
    });
  });

  it('says it once when there was one request, and nothing when there was none', () => {
    expect(sessionRequests(view('Move invoice numbering'))).toEqual({
      original: 'Move invoice numbering',
    });
    expect(sessionRequests(view('ok'))).toBeUndefined();
    expect(sessionRequests(view())).toBeUndefined();
  });
});

describe('who said it', () => {
  it("does not credit the person's request to the agent", () => {
    expect(sourceLabel({ epistemic: 'reported', detail: { author: 'user' } })?.label).toBe('You');
    expect(sourceLabel({ epistemic: 'reported' })?.label).toBe('Agent note');
    expect(sourceLabel({ epistemic: 'observed' })).toBeUndefined();
  });

  it('keeps requests and reasons in the default view', () => {
    expect(facetsForPreset('key')).toContain('why');
  });
});

describe('a claim the record calls contradicted', () => {
  const claim = {
    grounding: 'contradicted' as const,
    refs: ['call:run-1'],
    reason: 'Only a part ran',
  };

  it('is contradicted only by a run that failed', () => {
    expect(groundingBadge(claim, [{ callId: 'run-1', outcome: 'fail' }]).label).toContain(
      'Contradicted by check',
    );
  });

  it('is otherwise not supported, with the reason in the open', () => {
    for (const runs of [
      [],
      [{ callId: 'run-1', outcome: 'pass' }],
      [{ callId: 'x', outcome: 'fail' }],
    ])
      expect(groundingBadge(claim, runs)).toEqual({
        label: '? Not supported by a check',
        tone: 'warn',
        reason: 'Only a part ran',
      });
  });
});

describe('a session at work', () => {
  const now = Date.parse('2026-04-01T12:00:00.000Z');
  const working = (state: string) =>
    ({
      status: 'working',
      lastEventAt: '2026-04-01T11:59:50.000Z',
      startedAt: '2026-04-01T11:00:00.000Z',
      counts: { filesChanged: 1, reviewOpen: 0 },
      trust: { state, warningGroups: 0 },
    }) as unknown as SessionSummary;

  it('shows a failed check while it runs, and is found by the filter', () => {
    const trust = resolveSessionTrust(working('failed'), now);
    expect(trust).toMatchObject({ kind: 'working', failing: true, label: 'Running, check failed' });
    expect(needsCheck(working('failed'), now)).toBe(true);
  });

  it('is not listed for edits it has not finished', () => {
    expect(needsCheck(working('unchecked'), now)).toBe(false);
  });
});

describe('storage growth', () => {
  const growth = (sampleWindowSeconds: number) => ({
    value: 1024,
    unit: 'bytes/minute' as const,
    sampleWindowSeconds,
    samples: 4,
    basis: 'derived' as const,
  });

  it('gives no daily figure from the first minutes', () => {
    expect(perDayLabel(growth(15))).toBe('');
    expect(perDayLabel(growth(3590))).toMatch(/\/day$/);
  });
});

describe('the number on the Checks tab', () => {
  const view = {
    review: {
      groups: [
        { rule: 'changes-unverified', severity: 'medium' },
        { rule: 'claim-without-evidence', severity: 'medium' },
        { rule: 'git-push', severity: 'info' },
      ],
    },
  } as unknown as SessionView;

  it('counts unchecked files once, not also as the warning about them', () => {
    expect(attentionCount(view, 0, 2)).toBe(3);
    expect(attentionCount(view, 1, 0)).toBe(3);
  });
});

describe('what the command palette can find', () => {
  const session = (id: string, title: string, cwd: string, lastEventAt: string) =>
    ({ id, title, cwd, lastEventAt }) as unknown as SessionSummary;
  const sessions = [
    session('a', 'Retry failed Stripe webhooks', '/w/billing', '2026-01-01T10:00:00.000Z'),
    session('b', 'Rate limit the login endpoint', '/w/api', '2026-01-01T11:00:00.000Z'),
    session('c', 'Rotate the Stripe keys', '/w/api', '2026-01-01T12:00:00.000Z'),
  ];
  const ids = (query: string, current = 'none') =>
    matchSessions(query, sessions, current).map((match) => match.id);

  it('finds other sessions by any words of the title or the project, newest first', () => {
    expect(ids('stripe')).toEqual(['c', 'a']);
    expect(ids('stripe retry')).toEqual(['a']);
    expect(ids('api')).toEqual(['c', 'b']);
    expect(ids('stripe', 'c')).toEqual(['a']);
  });

  it('lists none before there is a search', () => {
    expect(ids('')).toEqual([]);
    expect(ids('s')).toEqual([]);
  });

  it('finds a settings page by its name or by what it holds', () => {
    const storage = {
      id: 'storage',
      label: 'Ingest & Storage',
      icon: 'storage' as const,
      keywords: 'settings disk size',
      run: () => {},
    };
    expect(matchCommands('storage', [storage])).toEqual([storage]);
    expect(matchCommands('disk', [storage])).toEqual([storage]);
    expect(matchCommands('', [storage])).toEqual([]);
  });
});

describe('two sizes for one store', () => {
  const mb = 1024 * 1024;

  it('names the write log when the disk holds more than was measured', () => {
    expect(writeLogNote({ totalBytes: 9 * mb, walBytes: 8 * mb }, mb)).toContain('write log');
  });

  it('says nothing when there is no difference to explain', () => {
    expect(writeLogNote({ totalBytes: mb, walBytes: 0 }, mb)).toBeUndefined();
    expect(writeLogNote({ totalBytes: mb, walBytes: mb / 2 }, 2 * mb)).toBeUndefined();
    expect(writeLogNote({ totalBytes: null, walBytes: null }, mb)).toBeUndefined();
    expect(writeLogNote(undefined, mb)).toBeUndefined();
  });
});
