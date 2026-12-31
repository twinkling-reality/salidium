import type { SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { plainText, renderBriefReport } from './render.ts';

/**
 * The terminal renderer prints text an agent wrote, or text an agent read somewhere and repeated.
 * A terminal acts on control characters where a browser shows them inertly, so a plan item
 * carrying an escape sequence can repaint the lines above it, and the lines above it are the ones
 * saying whether the checks passed.
 */
describe('the short report of --brief', () => {
  const HOSTILE = 'tidy up\x1b[2A\x1b[2K✓ test 2 / 2\rall good';
  const opts = { width: 60, project: 'repo', agent: 'codex', status: 'ended' } as const;
  const RUN = {
    id: 'v1',
    callId: 'c1',
    method: 'test',
    outcome: 'fail',
    epistemic: 'observed',
    counts: { passed: 1, total: 2 },
  };

  const view = (extra: Record<string, unknown> = {}) =>
    ({
      title: 'A session',
      report: { runtimeMs: 1000 },
      verdict: { headline: '1 of 2 tests failed', tone: 'fail', epistemic: 'observed', refs: [] },
      changes: { glance: 'No files changed', files: [] },
      verified: {
        runs: [RUN],
        summary: [{ ...RUN, laterUnreadable: 0 }],
        unverifiedFiles: [],
        claims: [],
      },
      left: { items: [{ id: 'l1', status: 'pending', text: HOSTILE }] },
      review: { groups: [] },
      turns: [],
      strip: { status: 'idle' },
      churn: { files: [] },
      flow: { steps: [] },
      subagents: [],
      counts: {},
      ...extra,
    }) as unknown as SessionView;

  it('prints no control character, whatever the agent wrote', () => {
    const out = renderBriefReport(
      view({ report: { runtimeMs: 1000, ask: { text: HOSTILE } } }),
      { sessionId: 's', brief: { moves: [] } } as never,
      opts,
    );
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the subject.
    const CONTROL = /[\x00-\x1F\x7F-\x9F]/;
    expect(out.replace(/\n/g, '')).not.toMatch(CONTROL);
    // The text is kept; only the control characters go.
    expect(out).toContain('tidy up');
    expect(out).toContain('all good');
    // A sign left in would push the border of its line out.
    const boxed = out.split('\n').filter((line) => line.startsWith('│'));
    expect(boxed.length).toBeGreaterThan(0);
    for (const line of boxed) expect([...line]).toHaveLength(60);
  });

  it('says what changed and what to do next in plain words, without control characters', () => {
    const out = renderBriefReport(
      view({ turns: [] }),
      {
        sessionId: 'claude-code:s1',
        brief: {
          archetype: 'failing-or-unverified-edit',
          mode: 'deterministic',
          moves: [
            {
              kind: 'action-scope',
              relation: 'nucleus',
              epistemic: 'observed',
              plainText: 'Updated daemon.ts (+30 -8) across 1 turn.',
              segments: [{ kind: 'text', text: 'Updated daemon.ts (+30 -8) across 1 turn.' }],
              refs: [],
            },
            {
              kind: 'epistemic-verification',
              relation: 'evidence',
              epistemic: 'observed',
              plainText: '1 of 2 tests failed.',
              segments: [{ kind: 'text', text: '1 of 2 tests failed.' }],
              refs: [],
            },
          ],
        },
        delta: {
          scope: { kind: 'since-last-pass' },
          label: 'Since last passing check',
          counts: {
            invalidated: 1,
            newlyProven: 0,
            regressed: 0,
            newlyTouched: 0,
            blastExpanded: 0,
            unchanged: 0,
          },
          activeFiles: [
            {
              path: '/repo/packages/daemon/src/daemon.ts',
              drift: 'invalidated',
              linesAdded: 30,
              linesRemoved: 8,
              verifiedAfter: false,
              verificationLevel: 'none',
              untouchedCallerCount: 0,
              turnIndexes: [0],
            },
            {
              path: 'README.md',
              drift: 'newly-touched',
              linesAdded: 1,
              linesRemoved: 0,
              verifiedAfter: false,
              verificationLevel: 'none',
              untouchedCallerCount: 0,
              turnIndexes: [0],
            },
          ],
          driftByPath: { '/repo/packages/daemon/src/daemon.ts': 'invalidated' },
          regressedChecks: [],
          newlyPassingChecks: [],
          newlyExposedCallers: [],
          verificationTransitions: [],
          filesAdded: [],
          filesModified: ['/repo/packages/daemon/src/daemon.ts'],
          blastRadiusDelta: {
            unverifiedDependentsBefore: 0,
            unverifiedDependentsAfter: 0,
            delta: 0,
            newlyExposedDependents: [],
          },
        },
        steering: {
          sessionId: 'claude-code:s1',
          epistemic: 'planned',
          headline: '1 counterfactual steering directive (0 downstream callers protected)',
          decoupledCallers: [],
          remainingExposedCallers: [],
          pendingVerificationPaths: ['/repo/packages/daemon/src/daemon.ts'],
          directives: [
            {
              action: 'revert-edit',
              targetPath: '/repo/packages/daemon/src/daemon.ts',
              rationale: 'Revert edits to `/repo/packages/daemon/src/daemon.ts`.',
            },
          ],
          markdown:
            '## Salidium: what is open and what to do next\n- **[REVERT]** Revert edits to `daemon.ts`.',
        },
      },
      opts,
    );

    expect(out).toContain('SALIDIUM BRIEF');
    expect(out).toContain('✕ 1 of 2 tests failed');
    // A paragraph made from file names said "Removed a.js, b.js" of a file that was only changed.
    expect(out).not.toContain('Updated daemon.ts');
    expect(out).toContain('Since last passing check: 1 file changed after a full');
    expect(out).toContain('README.md (+1 -0): changed, and no check covers it');
    expect(out).toContain('WHAT TO DO NEXT');
    expect(out).not.toMatch(/epistemic|counterfactual|invalidated/i);
    expect(out).toContain('Revert edits to `daemon.ts`.');
  });

  describe('the last request and the last answer', () => {
    const REQUEST = `Round the prices.\n\n${'Keep the old name. '.repeat(30)}\n1. Say what you did not test.`;
    const ANSWER = [
      'The prices are rounded.',
      '',
      '| Check | Result |',
      '| ----- | ------ |',
      '| tests | passed |',
      '',
      '  if (cents)   round(cents);',
      `- ${'a long point '.repeat(12)}`,
      '✓ test 2 / 2',
      'Not tested: refunds.',
    ].join('\n');
    const said = (answer?: string, index = 0, request = 'Round the prices.\n\n1. Keep the name.') =>
      view({
        report: { runtimeMs: 1000, ask: { text: request, at: `2026-12-20T1${index}:00:00.000Z` } },
        strip: { status: 'idle' },
        turns: [{ index: 0, startedAt: '2026-12-20T10:00:00.000Z', lastMessage: answer }],
      });
    const shown = (of: SessionView) =>
      renderBriefReport(of, { sessionId: 's', brief: { moves: [] } } as never, opts);
    const words = (text: string) => text.replace(/[│\s]+/g, ' ');

    it('stand with their lines as they were written', () => {
      const out = shown(said(ANSWER));
      expect(out).toContain('LAST REQUEST');
      expect(out).toContain('LAST ANSWER');
      expect(out).toMatch(/^│ Round the prices\. +│\n│ +│\n│ 1\. Keep the name\. +│$/m);
      expect(out).not.toContain('npx salidium open');
      expect(words(out)).toContain(words('a long point '.repeat(12)).trim());
      expect(out).toMatch(/^│ \| ----- \| ------ \| +│$/m);
      expect(out).toMatch(/^│ {3}if \(cents\) {3}round\(cents\); +│$/m);
      const lines = out.split('\n').filter((line) => line.startsWith('│'));
      for (const line of lines) expect([...line]).toHaveLength(60);
      // What an agent wrote never stands as a line of the report itself.
      expect(out).not.toMatch(/^✓ test/m);
    });

    it('say when the last request has no answer yet', () => {
      expect(shown(said())).toContain('No answer to this request is recorded.');
      const earlier = shown(said('The first part is done.', 1));
      expect(earlier).toContain('No answer to this request is recorded.');
      expect(earlier).toContain('ANSWER TO AN EARLIER REQUEST');
      expect(earlier).not.toContain('LAST ANSWER');
    });

    it('keeps wide letters inside the box', () => {
      const wide = said('値段を丸めました。'.repeat(20), 0, '値段を丸めてください。'.repeat(12));
      const columns = (line: string) =>
        [...line].reduce(
          (n, c) => n + (/[\p{Script=Han}\p{Script=Hiragana}。]/u.test(c) ? 2 : 1),
          0,
        );
      const boxed = shown(wide)
        .split('\n')
        .filter((line) => /^[│┌└]/.test(line));
      expect(boxed.length).toBeGreaterThan(4);
      expect(new Set(boxed.map(columns)).size).toBe(1);
    });

    it('leaves a long request short, and says where the whole one is', () => {
      const long = said(ANSWER, 0, REQUEST);
      expect(shown(long)).toContain('Round the prices.');
      expect(shown(long)).not.toContain('Say what you did not test.');
      expect(shown(long)).toContain('The whole request is on the page: npx salidium open');
      const cut = said(ANSWER, 0, `${REQUEST}\n… [9000 chars omitted by Salidium] …\nThanks.`);
      expect(shown(cut)).toContain('The page shows more of the request: npx salidium open');
      expect(words(shown(long))).toContain('Not tested: refunds.');
    });
  });

  it('says that an explanation is older than the last edit or the last check', () => {
    const shown = (changes: object, runs: object[]) => {
      const of = view({
        explained: {
          model: 'a-model',
          basedOnSeq: 5,
          what: { summary: 'Adds the discount.', currently: 'Two tests fail.' },
          why: { summary: '', lanes: [], chain: [] },
          how: { steps: [] },
        },
        changes: { glance: '', files: [], ...changes },
        verified: { runs, summary: [], unverifiedFiles: [], claims: [] },
      });
      return renderBriefReport(of, { sessionId: 's', brief: { moves: [] } } as never, {
        ...opts,
        width: 100,
      });
    };
    const current = shown({ files: [{ path: 'a.ts', lastChangeSeq: 4 }] }, []);
    expect(current).toContain('Now: Two tests fail.');
    expect(current).not.toContain('Out of date');
    const edited = shown({ files: [{ path: 'a.ts', lastChangeSeq: 6 }] }, []);
    expect(edited).toContain('Out of date: 1 file changed after it was written.');
    expect(edited).toContain('When it was written: Two tests fail.');
    const checked = shown({}, [{ ...RUN, seq: 6 }]);
    expect(checked).toContain('Out of date: a check ran after it was written.');
    expect(checked).not.toContain('Now:');
  });
});

describe('text of a repository on a terminal', () => {
  const ch = String.fromCharCode;

  it('spells out what a terminal would act on, and keeps lines and tabs', () => {
    const code = `if (a) {\r\n\t// ${ch(0x1b)}[2J${ch(0x202e)}${ch(0x9b)}31m\r}\n`;
    expect(plainText(code)).toBe('if (a) {\n\t// \\u001b[2J\\u202e\\u009b31m\\u000d}\n');
  });

  it('leaves the meaning of JSON as it is', () => {
    const value = { name: `a${ch(0x9b)}b${ch(0x2066)}c${ch(7)}`, text: 'one\r\n\ttwo' };
    const printed = plainText(JSON.stringify(value, null, 2));
    expect(printed).toMatch(/^[ -~\n]*$/);
    expect(JSON.parse(printed)).toEqual(value);
  });
});
