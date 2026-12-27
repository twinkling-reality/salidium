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
    // Alternate skip forms across JS, Python, and Go.
    for (const [file, lines] of [
      ['src/pay.test.ts', ["+it.skip.each([1])('p', () => {})"]],
      ['src/pay.test.ts', ["+test.skip.each([1])('p', () => {})"]],
      ['src/pay.test.ts', ["+describe.skip.each([1])('p', () => {})"]],
      ['src/pay.test.ts', ["+it.skip.each`a`('p', () => {})"]],
      ['tests/test_pay.py', ['+@unittest.skip("later")']],
      ['tests/test_pay.py', ['+pytestmark = pytest.mark.skip']],
      ['tests/test_pay.py', ['+pytest.skip("later")']],
    ] as const) {
      expect(edited(file, [...lines]), `${file}: ${lines[0]}`).toEqual({
        headline: '1 of 2 files changed, unverified',
        because: `A test in ${file.split('/').at(-1)} was skipped, and no check shows what it tested.`,
        open: [`${ROOT}/${file}`],
      });
    }
    // Inline comments, block comments, docstrings, quoted strings, Go raw strings, and wrong languages.
    for (const [file, lines] of [
      ['src/pay.test.ts', ['+const x = 1; // it.skip("p", () => {})']],
      ['src/pay.test.ts', ['+const msg = "see it.skip() later";']],
      ['src/pay.test.ts', ["+const msg = 'do not use it.skip(x)';"]],
      ['src/pay.test.ts', ['+expect(err).toContain("avoid xit()")']],
      ['src/pay.test.ts', ['+/*', "+  it.skip('a', () => {})", '+*/']],
      ['src/pay.test.ts', ["+const h = '+@pytest.mark.skip';"]],
      ['tests/test_pay.py', ['+    """', '+    Do not use @pytest.mark.skip here.', '+    """']],
      ['tests/test_pay.py', ['+    msg = "use @pytest.mark.skip instead"']],
      ['tests/test_pay.py', ['+    src = "  it.skip(\'a\', () => {})"']],
      ['pay_test.go', ['+  msg := "never call t.Skip(x)"']],
      ['pay_test.go', ['+  msg := `', '+    t.Skip("example")', '+  `']],
      ['pay_test.go', ['+  x := 1 // no t.Skip() needed']],
    ] as const) {
      expect(edited(file, [...lines]), `${file}: ${lines[0]}`).toMatchObject({ open: [] });
    }
  });

  it('detects skipped tests when a hook edit is upgraded by a transcript with hunks', () => {
    for (const hookHunks of [
      undefined,
      [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-const a = 1;', '+const a = 2;'],
        },
      ],
    ]) {
      const state = createInitialState({
        sessionId: 'claude-code:s',
        provider: 'claude-code',
        providerSessionId: 's',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:s');
      const turn = b.turnStarted('Check');
      const e0 = b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1);
      const [started, hookDone] = b.edit('e1', `${ROOT}/src/pay.test.ts`, 0, 0);
      if (
        !started ||
        !hookDone ||
        hookDone.kind !== 'tool.completed' ||
        hookDone.result.kind !== 'fileChanges'
      )
        throw new Error('expected edit events');
      hookDone.source = { ...hookDone.source, channel: 'hook' };
      hookDone.tsSource = 'ingest';
      const [change] = hookDone.result.changes;
      if (change && hookHunks) {
        hookDone.result.changes = [{ ...change, linesAdded: 1, linesRemoved: 1, hunks: hookHunks }];
      }
      for (const event of [
        turn,
        ...e0,
        started,
        hookDone,
        ...b.command('c0', TESTS, PASS, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ])
        applyEvent(state, event);
      // Cache judgment before upgrade so testLost invalidation is exercised too.
      expect(
        projectSession(state, Date.parse('2026-08-16T12:00:00.000Z')).verified.unverifiedFiles,
      ).toEqual([]);
      const upgrade: StoredEvent = {
        ...hookDone,
        id: 'ev-upgrade',
        seq: 99,
        source: { ...hookDone.source, channel: 'transcript' },
        tsSource: 'provider',
        result: {
          kind: 'fileChanges',
          changes: [
            {
              path: `${ROOT}/src/pay.test.ts`,
              change: 'update',
              applied: true,
              linesAdded: 1,
              linesRemoved: 1,
              hunks: [
                {
                  oldStart: 10,
                  oldLines: 1,
                  newStart: 10,
                  newLines: 1,
                  lines: ["-it('p', () => {})", "+it.skip('p', () => {})"],
                },
              ],
            },
          ],
        },
      };
      applyEvent(state, upgrade);
      const { verdict, verified } = projectSession(state, Date.parse('2026-08-16T12:00:00.000Z'));
      expect(verdict.because).toBe(
        'A test in pay.test.ts was skipped, and no check shows what it tested.',
      );
      expect(verified.unverifiedFiles).toEqual([`${ROOT}/src/pay.test.ts`]);
    }
  });

  it('tracks Python non-test renames, skips made while moved off, and renamed skipped files', () => {
    expect(told(['src/pay.ts'], 'mv tests/test_pay.py tests/old_pay.py', 'pytest')).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test file test_pay.py was renamed, and no check shows what it tested.',
      open: [`${ROOT}/tests/old_pay.py`],
    });
    // Skipping inside an .off file and moving it back still reports the skipped test.
    const state = createInitialState({
      sessionId: 'claude-code:s',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:s');
    for (const event of [
      b.turnStarted('Check'),
      ...b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1),
      ...b.command('c0', 'mv src/pay.test.ts src/pay.test.ts.off', '', { exitCode: 0 }),
      ...b.edit('e1', `${ROOT}/src/pay.test.ts.off`, 1, 1, [
        "-it('a',()=>{})",
        "+it.skip('a',()=>{})",
      ]),
      ...b.command('c1', 'mv src/pay.test.ts.off src/pay.test.ts', '', { exitCode: 0 }),
      ...b.command('c2', TESTS, PASS, { exitCode: 0 }),
      b.turnEnded('Done.'),
    ])
      applyEvent(state, event);
    expect(projectSession(state, Date.parse('2026-08-16T12:00:00.000Z')).verdict.because).toBe(
      'A test in pay.test.ts was skipped, and no check shows what it tested.',
    );
    // Moving a skipped test file to a new test filename prints the new filename.
    const s2 = createInitialState({
      sessionId: 'claude-code:s2',
      provider: 'claude-code',
      providerSessionId: 's2',
      cwd: ROOT,
    });
    const b2 = new EventBuilder('claude-code:s2');
    for (const event of [
      b2.turnStarted('Check'),
      ...b2.edit('e0', `${ROOT}/src/pay.ts`, 1, 1),
      ...b2.edit('e1', `${ROOT}/src/pay.test.ts`, 1, 1, [
        "-it('p', () => {})",
        "+it.skip('p', () => {})",
      ]),
      ...b2.command('c0', 'mv src/pay.test.ts src/pay2.test.ts', '', { exitCode: 0 }),
      ...b2.command('c1', TESTS, PASS, { exitCode: 0 }),
      b2.turnEnded('Done.'),
    ])
      applyEvent(s2, event);
    expect(projectSession(s2, Date.parse('2026-08-16T12:00:00.000Z')).verdict.because).toBe(
      'A test in pay2.test.ts was skipped, and no check shows what it tested.',
    );
  });

  it('reports moved tests overwriting edited files, moved test folders, and follow-up commands', () => {
    // Destination already edited (read-wrong #8).
    expect(told(['src/pay.ts'], 'mv src/pay.test.ts src/pay.ts', TESTS)).toEqual({
      headline: '1 file changed, unverified',
      because: 'The test file pay.test.ts was renamed, and no check shows what it tested.',
      open: [`${ROOT}/src/pay.ts`],
    });
    expect(
      told(['src/pay.ts', 'src/pay.test.ts.off'], 'mv src/pay.test.ts src/pay.test.ts.off', TESTS),
    ).toEqual({
      headline: '1 of 2 files changed, unverified',
      because: 'The test file pay.test.ts was renamed, and no check shows what it tested.',
      open: [`${ROOT}/src/pay.test.ts.off`],
    });
    // Entire test folder moved out or renamed, and cleared when moved back (read-wrong #9).
    expect(told(['src/pay.ts'], 'mv tests /tmp/tests-bak', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was moved, and no check shows what it tested.',
      open: [`${ROOT}/tests`],
    });
    expect(told(['src/pay.ts'], 'mv __tests__ /tmp/old-tests', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder __tests__ was moved, and no check shows what it tested.',
      open: [`${ROOT}/__tests__`],
    });
    expect(told(['src/pay.ts'], 'mv tests tests.bak', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was renamed, and no check shows what it tested.',
      open: [`${ROOT}/tests.bak`],
    });
    expect(
      told(['src/pay.ts'], 'mv tests /tmp/tests-bak', 'mv /tmp/tests-bak tests', TESTS).open,
    ).toEqual([]);
    expect(told(['src/pay.ts'], 'mv tests tests.bak', 'mv tests.bak tests', TESTS).open).toEqual(
      [],
    );
    expect(
      told(['src/pay.ts'], 'mv tests /tmp/tests-bak && mv /tmp/tests-bak tests', TESTS).open,
    ).toEqual([]);
    expect(told(['src/pay.ts'], 'mv tests spec', TESTS).open).toEqual([]);
    expect(told(['src/pay.ts'], 'mv tests src/tests', TESTS).open).toEqual([]);
    expect(told(['src/pay.ts'], 'mv tests tests-bak', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was renamed, and no check shows what it tested.',
      open: [`${ROOT}/tests`],
    });
    expect(told(['src/pay.ts'], 'mv tests ./old-tests', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was renamed, and no check shows what it tested.',
      open: [`${ROOT}/tests`],
    });
    expect(told(['src/pay.ts'], 'mv src/tests src/old-tests', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was renamed, and no check shows what it tested.',
      open: [`${ROOT}/src/tests`],
    });
    expect(told(['src/pay.ts'], 'git mv tests tests-bak', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was renamed, and no check shows what it tested.',
      open: [`${ROOT}/tests`],
    });
    expect(told(['src/pay.ts'], 'mv tests /repo/other-tests', TESTS)).toEqual({
      headline: '1 of at least 2 files changed, unverified',
      because: 'The test folder tests was moved, and no check shows what it tested.',
      open: [`${ROOT}/tests`],
    });
    expect(told(['src/pay.ts'], 'mv tests tests-bak && mv tests-bak tests', TESTS).open).toEqual(
      [],
    );
    expect(told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests-bak tests', TESTS).open).toEqual(
      [],
    );
    expect(told(['src/pay.ts'], 'mv tests tests-bak', 'mv other tests', TESTS).open).toEqual([
      `${ROOT}/tests`,
    ]);
    expect(told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests-bak/a tests', TESTS).open).toEqual([
      `${ROOT}/tests`,
    ]);
    expect(told(['src/pay.ts'], 'mv tests /tmp/x', 'mv /tmp/other tests', TESTS).open).toEqual([
      `${ROOT}/tests`,
    ]);
    expect(
      told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests-bak tests', 'mv tests tests-bak', TESTS)
        .open,
    ).toEqual([`${ROOT}/tests`]);
    expect(
      told(['src/pay.ts'], 'mv tests /tmp/bak', 'mv /tmp/bak tests', 'mv tests /tmp/bak', TESTS)
        .open,
    ).toEqual([`${ROOT}/tests`]);
    expect(
      told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests-bak tests && mv tests tests-bak', TESTS)
        .open,
    ).toEqual([`${ROOT}/tests`]);
    expect(
      told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests-bak tests && mv tests tests-bak2', TESTS)
        .open,
    ).toEqual([`${ROOT}/tests`]);
    expect(
      told(['src/pay.ts'], 'mv tests tests-bak', 'mv tests tests-bak2 && mv tests-bak tests', TESTS)
        .open,
    ).toEqual([`${ROOT}/tests`]);
    expect(told(['src/pay.ts'], 'mv -n tests tests-bak', TESTS).open).toEqual([]);
    expect(
      told(['src/pay.ts'], 'mv src/pay.test.ts /tmp/pay.test.ts', 'mv tests /tmp/tests-bak', TESTS)
        .because,
    ).toBe('2 test files and folders were moved, and no check shows what they tested.');
    // Second shell command touching an inferred moved/renamed/edited test file (read-said #2).
    expect(
      told(
        ['src/pay.ts'],
        'mv src/pay.test.ts src/pay.test.ts.off',
        'rm src/pay.test.ts.off',
        TESTS,
      ).open,
    ).toEqual([`${ROOT}/src/pay.test.ts.off`]);
    expect(
      told(
        ['src/pay.ts'],
        'mv src/pay.test.ts src/pay.test.ts.off',
        'mv src/pay.test.ts.off src/pay.test.ts.bak',
        TESTS,
      ).open,
    ).toEqual([`${ROOT}/src/pay.test.ts.bak`]);
    expect(
      told(
        ['src/pay.ts'],
        'mv src/pay.test.ts src/pay.test.ts.off',
        'echo //old >> src/pay.test.ts.off',
        TESTS,
      ).open,
    ).toEqual([`${ROOT}/src/pay.test.ts.off`]);
    expect(
      told(['src/pay.ts'], 'sed -i s/a/b/ src/pay.test.ts', 'rm src/pay.test.ts', TESTS).open,
    ).toEqual([`${ROOT}/src/pay.test.ts`]);
    // Moving a test file to a document extension keeps it judged instead of document (read-said #9 #20).
    expect(told(['src/pay.ts'], 'mv src/pay.test.ts src/pay.test.ts.md', TESTS).open).toEqual([
      `${ROOT}/src/pay.test.ts.md`,
    ]);
    // Moving away and back inside the same command leaves no testLost (read-said #9 #23).
    {
      const state = createInitialState({
        sessionId: 'claude-code:ret',
        provider: 'claude-code',
        providerSessionId: 'ret',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:ret');
      for (const event of [
        b.turnStarted('Clean up'),
        ...b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1),
        ...b.command('c0', 'mv src/pay.test.ts /tmp/x.ts && mv /tmp/x.ts src/pay.test.ts', '', {
          exitCode: 0,
        }),
        ...b.command('c1', TESTS, PASS, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ])
        applyEvent(state, event);
      expect(state.files[`${ROOT}/src/pay.test.ts`]?.testLost).toBeUndefined();
      expect(
        projectSession(state, Date.parse('2026-08-16T12:00:00.000Z')).verified.unverifiedFiles,
      ).toEqual([]);
    }
    // Moving a newly added (made) test file to .off or /tmp leaves nothing (read-said #9 #21, #24).
    for (const cmd of ['mv src/try.test.ts src/try.test.ts.off', 'mv src/try.test.ts /tmp/x.ts']) {
      const state = createInitialState({
        sessionId: 'claude-code:made',
        provider: 'claude-code',
        providerSessionId: 'made',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:made');
      const turnStart = b.turnStarted('Add');
      const e0 = b.edit('e0', `${ROOT}/src/pay.ts`, 1, 1);
      const [started, done] = b.edit('e1', `${ROOT}/src/try.test.ts`, 3, 0);
      if (!started || !done || done.kind !== 'tool.completed' || done.result.kind !== 'fileChanges')
        throw new Error('expected edit');
      const [first] = done.result.changes;
      if (first) done.result.changes = [{ ...first, change: 'add' }];
      for (const event of [
        turnStart,
        ...e0,
        started,
        done,
        ...b.command('c0', cmd, '', { exitCode: 0 }),
        ...b.command('c1', TESTS, PASS, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ])
        applyEvent(state, event);
      expect(
        projectSession(state, Date.parse('2026-08-16T12:00:00.000Z')).verified.unverifiedFiles,
        cmd,
      ).toEqual([]);
    }
  });

  it('clears moved or renamed testLost when the test file is recreated by an edit tool', () => {
    for (const [edits, cmd, recreate, check, output] of [
      [['src/pay.ts'], 'mv src/pay.test.ts /tmp/x.ts', 'src/pay.test.ts', TESTS, PASS],
      [['src/pay.ts'], 'mv src/pay.test.ts src/pay.test.ts.off', 'src/pay.test.ts', TESTS, PASS],
      [
        ['src/pay.ts', 'src/pay.test.ts'],
        'mv src/pay.test.ts src/pay.test.ts.off',
        'src/pay.test.ts',
        TESTS,
        PASS,
      ],
      [
        ['src/pay.ts'],
        'mv tests/test_pay.py /tmp/x.py',
        'tests/test_pay.py',
        'pytest',
        '1 passed in 0.1s\n',
      ],
      [
        ['pay.go'],
        'mv pay_test.go /tmp/x.go',
        'pay_test.go',
        'go test ./...',
        'ok  \tshop\t0.1s\n',
      ],
    ] as const) {
      const state = createInitialState({
        sessionId: 'claude-code:rec',
        provider: 'claude-code',
        providerSessionId: 'rec',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:rec');
      for (const event of [
        b.turnStarted('Recreate'),
        ...edits.flatMap((path, i) => b.edit(`e${i}`, `${ROOT}/${path}`, 1, 1)),
        ...b.command('c0', cmd, '', { exitCode: 0 }),
        ...b.edit('er', `${ROOT}/${recreate}`, 5, 0, ['+it("pays", () => {})']),
        ...b.command('c1', check, output, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ])
        applyEvent(state, event);
      expect(
        projectSession(state, Date.parse('2026-08-16T12:00:00.000Z')).verified.unverifiedFiles,
        `${cmd} -> ${recreate}`,
      ).toEqual([]);
    }
  });
});
