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

  it('tells when a command moved it out of the tests or renamed it off', () => {
    for (const [cmd, verb, open] of [
      ['mv src/pay.test.ts /tmp/x.ts', 'moved', `${ROOT}/src/pay.test.ts`],
      ['git mv src/pay.test.ts /tmp/x.ts', 'moved', `${ROOT}/src/pay.test.ts`],
      ['mv src/pay.test.ts src/pay.test.ts.off', 'renamed', `${ROOT}/src/pay.test.ts.off`],
      ['git mv src/pay.test.ts src/pay.test.ts.off', 'renamed', `${ROOT}/src/pay.test.ts.off`],
      ['mv src/pay.test.ts /other/pay.test.ts', 'moved', '/other/pay.test.ts'],
    ] as const) {
      expect(told(['src/pay.ts'], cmd, TESTS), cmd).toEqual({
        headline: '1 of at least 2 files changed, unverified',
        because: `The test file pay.test.ts was ${verb}, and no check shows what it tested.`,
        open: [open],
      });
    }
    expect(told(['src/pay.ts', 'src/pay.test.ts'], 'mv src/pay.test.ts /tmp/x.ts', TESTS)).toEqual({
      headline: '1 of 2 files changed, unverified',
      because: 'The test file pay.test.ts was moved, and no check shows what it tested.',
      open: [`${ROOT}/src/pay.test.ts`],
    });
    expect(told(['src/pay.ts'], `mv src/pay.test.ts /tmp/x.ts && ${TESTS}`)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test file pay.test.ts was moved, and no check shows what it tested.',
      open: [`${ROOT}/src/pay.test.ts`],
    });
    expect(told(['src/pay.ts'], 'mv src/pay.test.ts test/pay.test.ts', TESTS).open).toEqual([]);
    expect(
      told(['src/pay.ts'], 'mv src/pay.test.ts /tmp/x.ts', 'mv /tmp/x.ts src/pay.test.ts', TESTS)
        .open,
    ).toEqual([]);
    expect(
      told(
        ['src/pay.ts'],
        `mv src/pay.test.ts /tmp/x.ts; ${TESTS}; mv /tmp/x.ts src/pay.test.ts`,
        TESTS,
      ).open,
    ).toEqual([]);
    const made = 'printf "test(1)" > src/try.test.ts';
    expect(told(['src/pay.ts'], made, 'mv src/try.test.ts /tmp/x.ts', TESTS).open).toEqual([]);
    // A move that failed says nothing.
    const state = createInitialState({
      sessionId: 'claude-code:s',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:s');
    for (const event of [
      b.turnStarted('Clean up'),
      ...b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1),
      ...b.command('c0', 'mv src/pay.test.ts /tmp/x.ts', 'mv: src/pay.test.ts: No such file', {
        exitCode: 1,
      }),
      ...b.command('c1', TESTS, PASS, { exitCode: 0 }),
      b.turnEnded('Done.'),
    ])
      applyEvent(state, event);
    expect(
      projectSession(state, Date.parse('2026-12-26T12:00:00Z')).verified.unverifiedFiles,
    ).toEqual([]);
  });

  it('tells when a recorded change switches off a test inside its file', () => {
    const edited = (
      file: string,
      hunks: string[],
      ...extra: Array<{ file: string; hunks: string[] }>
    ) => {
      const state = createInitialState({
        sessionId: 'claude-code:s',
        provider: 'claude-code',
        providerSessionId: 's',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:s');
      const events: StoredEvent[] = [
        b.turnStarted('Check'),
        ...b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1),
        ...b.edit('e1', `${ROOT}/${file}`, 1, 1, hunks),
        ...extra.flatMap((one, i) => b.edit(`x${i}`, `${ROOT}/${one.file}`, 1, 1, one.hunks)),
        ...b.command('c0', TESTS, PASS, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ];
      for (const event of events) applyEvent(state, event);
      const { verdict, verified } = projectSession(state, Date.parse('2026-08-16T12:00:00.000Z'));
      return {
        headline: verdict.headline,
        because: verdict.because,
        open: verified.unverifiedFiles,
      };
    };
    for (const [file, lines] of [
      ['src/pay.test.ts', ["-it('pays', () => {})", "+it.skip('pays', () => {})"]],
      ['src/pay.test.ts', ["-describe('pay', () => {})", "+describe.skip('pay', () => {})"]],
      ['src/pay.test.ts', ["-it('pays', () => {})", "+xit('pays', () => {})"]],
      ['tests/test_pay.py', [' def test_pay():', '+@pytest.mark.skip']],
      ['pay_test.go', [' func TestPay(t *testing.T) {', '+  t.Skip("later")']],
    ] as const) {
      expect(edited(file, [...lines]), `${file}: ${lines[1]}`).toEqual({
        headline: '1 of 2 files changed, unverified',
        because: `A test in ${file.split('/').at(-1)} was skipped, and no check shows what it tested.`,
        open: [`${ROOT}/${file}`],
      });
    }
    // Re-indenting an already skipped test or removing skip says nothing.
    expect(
      edited('src/pay.test.ts', ["-  it.skip('pays', () => {})", "+it.skip('pays', () => {})"])
        .open,
    ).toEqual([]);
    expect(
      edited('src/pay.test.ts', ["-it.skip('pays', () => {})", "+it('pays', () => {})"]).open,
    ).toEqual([]);
    expect(edited('src/pay.test.ts', ['+// it.skip("pays", () => {})']).open).toEqual([]);
    expect(
      edited('src/pay.test.ts', ["-it('pays', () => {})", "+it.skip('pays', () => {})"], {
        file: 'src/pay.test.ts',
        hunks: ["-it.skip('pays', () => {})", "+it('pays', () => {})"],
      }).open,
    ).toEqual([]);
    expect(edited('src/pay.ts', ["+const s = 'it.skip(x)'"]).open).toEqual([]);
    // Wait: pytest.mark.skipif is not @pytest.mark.skip.
    expect(edited('tests/test_pay.py', ['+@pytest.mark.skipif(True, reason="x")']).open).toEqual(
      [],
    );
  });
});
