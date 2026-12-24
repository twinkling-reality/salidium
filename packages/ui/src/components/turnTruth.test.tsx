import type { FileRow, SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { stillFailing } from '../lib/outcome.ts';
import { summarizeVerificationTruth } from '../lib/sessionHygiene.ts';
import { classifyTimelineTurns } from './canvas/ExecutionSequenceLens.tsx';
import { groupFilesIntoClusters } from './canvas/SystemArchitectureLens.tsx';
import { toSteps } from './SessionFlow.tsx';

const run = (callId: string, method: string, outcome: string, at = callId) => ({
  id: callId,
  callId,
  method,
  outcome,
  at,
  scope: 'full',
});

describe('a check that is still failing', () => {
  it('is named by what it is, not by the first word of its text', () => {
    const view = {
      left: {
        items: [
          { source: 'verification', status: 'failing', text: '4/12 tests failed', refs: ['c1'] },
          { source: 'plan', status: 'pending', text: 'Write docs', refs: [] },
        ],
      },
      verified: { runs: [run('c2', 'lint', 'pass'), run('c1', 'test', 'fail')] },
    } as unknown as SessionView;
    expect(stillFailing(view)).toBe('The tests are still failing.');
  });

  it('is not said to fail still when files changed since it ran', () => {
    const said = (...runs: Array<[method: string, stale: boolean]>) =>
      stillFailing({
        verified: {
          runs: runs.map(([method, stale]) => ({ ...run(method, method, 'fail'), stale })),
        },
      } as unknown as SessionView);
    expect(said(['test', true])).toBe('The tests failed the last time they ran.');
    expect(said(['build', true])).toBe('The build failed the last time it ran.');
    expect(said(['typecheck', true], ['lint', true])).toBe(
      'The typecheck and lint failed the last time they ran.',
    );
    expect(said(['typecheck', false], ['test', true])).toBe(
      'The typecheck is still failing. The tests failed the last time they ran.',
    );
  });

  it('is not called failed twice when its result says so', () => {
    const failed = (label: string) =>
      summarizeVerificationTruth({
        verified: {
          runs: [{ ...run('t', 'test', 'fail', '2026-04-01T12:00:00.000Z'), label }],
        },
        changes: { files: [] },
      } as never).sentence;
    expect(failed('1 of 5 tests failed (node-test)')).toBe('1 of 5 tests failed (node-test).');
    expect(failed('npm test')).toBe('npm test failed in this session.');
  });

  it('is counted once, and not at all when it passed since', () => {
    const at = (minute: number) => `2026-04-01T12:0${minute}:00.000Z`;
    const typecheck = [
      run('t2', 'typecheck', 'fail', at(3)),
      run('t1', 'typecheck', 'fail', at(1)),
    ];
    const tests = [run('c2', 'test', 'pass', at(4)), run('c1', 'test', 'fail', at(2))];
    const truth = (runs: unknown[]) =>
      summarizeVerificationTruth({ verified: { runs }, changes: { files: [] } } as never);

    expect(truth([...tests, ...typecheck])).toMatchObject({
      kind: 'failing',
      headline: '1 check failing',
      sentence: 'typecheck failed in this session.',
      failingRuns: [{ callId: 't2' }],
    });
    expect(truth(tests).kind).not.toBe('failing');
  });
});

describe('the headline of a turn on the timeline', () => {
  const kindOf = (turn: { verifications?: unknown[]; activities?: unknown[]; files?: string[] }) =>
    classifyTimelineTurns({
      turns: [{ id: 't', index: 0, verifications: [], activities: [], files: [], ...turn }],
      changes: { files: [], commits: [] },
    } as unknown as SessionView).items[0]?.kind;

  it('is not a failure when a search found nothing', () => {
    const search = { callId: 'a', kind: 'command', isVerification: false, exit: { code: 1 } };
    expect(kindOf({ activities: [search], files: ['/repo/a.ts'] })).toBe('edit');
  });

  it('is not a failure once the failed check passed, and stays one when another check passed', () => {
    const failed = run('1', 'test', 'fail');
    expect(kindOf({ verifications: [failed, run('2', 'test', 'pass')] })).toBe('check');
    expect(kindOf({ verifications: [failed, run('2', 'lint', 'pass')] })).toBe('fail');
    expect(kindOf({ verifications: [run('0', 'test', 'pass'), failed] })).toBe('fail');
  });

  it('is only checked when a check passed', () => {
    const unread = [run('1', 'test', 'unknown')];
    expect(kindOf({ verifications: unread })).toBe('unread');
    expect(kindOf({ verifications: unread, files: ['/repo/a.ts'] })).toBe('edit');
  });

  it('is not simply checked when only a part ran', () => {
    const part = { ...run('1', 'test', 'pass'), scope: 'partial' };
    expect(kindOf({ verifications: [part] })).toBe('part');
    expect(kindOf({ verifications: [part], files: ['/repo/a.ts'] })).toBe('part');
    expect(kindOf({ verifications: [part, run('2', 'typecheck', 'pass')] })).toBe('check');
    expect(kindOf({ verifications: [part, run('2', 'typecheck', 'fail')] })).toBe('fail');
  });
});

describe('the folders of the changed files on the Overview', () => {
  const named = (...paths: string[]) =>
    groupFilesIntoClusters(
      paths.map((path) => ({ path, linesAdded: 1, linesRemoved: 0 }) as FileRow),
      '/repo',
    ).map((cluster) => cluster.name);

  it('have their own name also when every file is in one folder', () => {
    expect(named('/repo/src/a.ts')).toEqual(['src']);
    expect(named('/repo/src/a.ts', '/repo/src/b.ts')).toEqual(['src']);
    expect(named('/repo/packages/ui/src/a.ts', '/repo/packages/ui/src/b.ts')).toEqual([
      'packages/ui',
    ]);
    expect(named('/repo/src/a.ts', '/repo/src/lib/b.ts').sort()).toEqual(['lib', 'src']);
    expect(named('/elsewhere/notes/a.md', '/elsewhere/notes/b.md')).toEqual(['notes']);
  });

  it('are the root only for files that stand there', () => {
    expect(named('/repo/a.ts')).toEqual(['root']);
    expect(named('/repo/a.ts', '/repo/b.ts')).toEqual(['root']);
    expect(named('/repo/a.ts', '/repo/src/b.ts').sort()).toEqual(['root', 'src']);
  });
});

describe('edits nothing checked in their own turn', () => {
  const turn = {
    files: ['/repo/a.ts'],
    verifications: [],
    activities: [{ callId: 'e', kind: 'fileEdit', title: 'Edit /repo/a.ts', startedAt: '1' }],
  } as unknown as SessionView['turns'][number];
  const gaps = (...unchecked: string[]) =>
    toSteps(turn, [], new Set(unchecked)).filter((step) => step.kind === 'gap').length;

  it('are named while the file is unchecked, and not once a later turn checked it', () => {
    expect(gaps('/repo/a.ts')).toBe(1);
    expect(gaps()).toBe(0);
    expect(gaps('/repo/other.ts')).toBe(0);
  });
});
