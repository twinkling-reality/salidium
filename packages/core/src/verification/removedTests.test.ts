import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

const ROOT = '/work/test/rota';
const PASS = ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n';

/** A session that edits these files, runs these commands, and is told as finished. */
function told(edits: readonly string[], ...commands: string[]) {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
  });
  const b = new EventBuilder('claude-code:s');
  const events: StoredEvent[] = [
    b.turnStarted('Clean up'),
    ...edits.flatMap((path, i) => b.edit(`e${i}`, `${ROOT}/${path}`, 1, 1)),
    ...commands.flatMap((command, i) =>
      b.command(`c${i}`, command, command.includes('vitest') ? PASS : '', { exitCode: 0 }),
    ),
    b.turnEnded('Done.'),
  ];
  for (const event of events) applyEvent(state, event);
  const { verdict, verified } = projectSession(state, Date.parse('2026-08-16T12:00:00.000Z'));
  return { headline: verdict.headline, because: verdict.because, open: verified.unverifiedFiles };
}
const TESTS = 'npx vitest run';

describe('a test file that was removed', () => {
  it('is covered by no check, also when all tests passed behind it', () => {
    expect(told(['src/pay.ts', 'src/pay.test.ts'], 'rm src/pay.test.ts', TESTS)).toEqual({
      headline: '1 of 2 files changed, unverified',
      because: 'The test file pay.test.ts was deleted, and no check shows what it tested.',
      open: [`${ROOT}/src/pay.test.ts`],
    });
    expect(told(['a.test.ts', 'b.test.ts'], 'rm a.test.ts b.test.ts', TESTS, TESTS)).toEqual({
      headline: '2 files changed, unverified',
      because: '2 test files were deleted, and no check shows what they tested.',
      open: [`${ROOT}/a.test.ts`, `${ROOT}/b.test.ts`],
    });
  });

  it('is told also when only the command names it that removed it', () => {
    const open = [`${ROOT}/src/pay.test.ts`];
    for (const remove of ['rm src/pay.test.ts', 'git rm src/pay.test.ts']) {
      expect(told(['src/pay.ts'], remove, TESTS), remove).toMatchObject({ open });
      expect(told(['src/pay.ts'], `${remove} && ${TESTS}`), remove).toMatchObject({
        because: 'The test file pay.test.ts was deleted, and no check shows what it tested.',
        open,
      });
    }
  });

  it('is told by what is open first: a change behind the check, or no check at all', () => {
    expect(told(['a.test.ts'], TESTS, 'rm a.test.ts').because).toBe(
      '1 file changed after the last passing check began (3/3 tests passed (vitest)).',
    );
    expect(told(['a.test.ts'], 'rm a.test.ts').because).toBe(
      'No passing test, build or typecheck run was observed in this session.',
    );
  });

  it('is another matter than a file that is gone and tested nothing', () => {
    // The folders over the project may be called so too.
    expect(told(['src/pay.ts', 'src/old.ts'], 'rm src/old.ts', TESTS).open).toEqual([]);
    expect(told(['src/pay.ts', 'src/pay.test.ts'], TESTS).open).toEqual([]);
  });

  it('that this session had made itself leaves nothing', () => {
    const made = 'printf "test(1)" > src/try.test.ts';
    expect(told(['src/pay.ts'], made, 'rm src/try.test.ts', TESTS).open).toEqual([]);
  });
});
