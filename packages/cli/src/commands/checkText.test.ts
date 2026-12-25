import { applyEvent, type CanvasLinksInput, createInitialState } from '@salidium/core';
import { pageOf, wordsIn } from '@salidium/core/facts';
import { EventBuilder } from '@salidium/core/testing';
import { EXAMPLE_NOW, examplePages } from '@salidium/core/testing/examplePages';
import type { ConcurrentCollisionRef } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  type CheckSessionResult,
  evaluateSessionDrift,
  evaluateSessionDriftFromState,
} from './checkSession.ts';
import { type CheckTextOptions, checkText, driftReasons } from './checkText.ts';

const { page } = examplePages.passed;
type Counts = CheckSessionResult['counts'];

/** An answer in which nothing was found, apart from what a test puts into it. */
const found = ({ counts, callers = [], ...more }: Found = {}): CheckSessionResult => {
  const result = {
    sessionId: page.id,
    openFailures: [],
    unverifiedFiles: [],
    unverifiedDependents: callers.length,
    counts: {
      invalidated: 0,
      newlyProven: 0,
      regressed: 0,
      newlyTouched: 0,
      blastExpanded: 0,
      unchanged: 0,
      ...counts,
    },
    delta: {
      label: 'since last passing check',
      newlyExposedCallers: callers,
      verificationTransitions: [],
    },
    ...more,
  } as unknown as CheckSessionResult;
  return { ...result, hasDrift: driftReasons(result).length > 0 };
};
type Found = Partial<Omit<CheckSessionResult, 'counts'>> & {
  counts?: Partial<Counts>;
  callers?: string[];
};

const text = (result: CheckSessionResult, more: Partial<CheckTextOptions> = {}) =>
  checkText(page, result, {
    outcome: { drift: 'Exit code 2', none: 'Exit code 0' },
    now: Date.parse(EXAMPLE_NOW),
    zone: 'UTC',
    ...more,
  });

describe('why the exit code is what it is', () => {
  it.each<[field: string, of: Found, names: string]>([
    ['openFailures', { openFailures: ['npm test: 2 of 12 tests failed'] }, 'npm test: 2 of 12'],
    ['unverifiedFiles', { unverifiedFiles: ['src/a.ts', 'src/b.ts'] }, 'src/a.ts, src/b.ts'],
    ['invalidated', { counts: { invalidated: 1 } }, '1 file changed after a full check'],
    ['regressed', { counts: { regressed: 3 } }, '3 files changed, and a check fails'],
    ['blastExpanded', { counts: { blastExpanded: 2 } }, '2 files changed, not checked'],
    ['unverifiedDependents', { callers: ['src/c.ts'] }, 'src/c.ts'],
  ])('is one reason for %s alone', (_field, of, names) => {
    const result = found(of);
    expect(result.hasDrift).toBe(true);
    const lines = text(result).split('\n');
    const at = lines.indexOf('Exit code 2, for this reason:');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1)).toEqual([expect.stringContaining(names)]);
  });

  it('is that others import a changed file, also when a check covers every change', () => {
    const b = new EventBuilder();
    const path = '/repo/app/src/a.ts';
    const state = createInitialState({
      sessionId: page.id,
      provider: 'claude-code',
      providerSessionId: 'a',
      cwd: '/repo/app',
    });
    const events = [
      b.sessionStarted(),
      b.turnStarted('Work'),
      ...b.edit('e1', path, 3, 1),
      ...b.command('c1', 'pnpm vitest run', ' Tests  1 passed (1)', { exitCode: 0 }),
    ];
    for (const event of events) applyEvent(state, event);
    expect(evaluateSessionDriftFromState(state, { since: 'baseline' }).hasDrift).toBe(false);
    const caller = {
      edge: 'import',
      nodeKind: 'file',
      path: 'src/c.ts',
      name: null,
      changed: false,
    };
    const links: CanvasLinksInput = {
      repositories: [{ root: '/repo/app', status: 'mapped' }],
      files: [
        {
          path,
          relativePath: 'src/a.ts',
          status: 'linked',
          neighbours: [{ ...caller, direction: 'imported-by' }],
        },
      ],
    };
    // Without --since only files that no check covers are looked at, so none is denied.
    const checked = evaluateSessionDriftFromState(state, { links });
    expect(checked.hasDrift).toBe(false);
    expect(text(checked)).not.toMatch(/import/);
    const result = evaluateSessionDriftFromState(state, { since: 'baseline', links });
    expect(result).toMatchObject({ hasDrift: true, unverifiedFiles: [] });
    expect(text(result).split('\n').slice(-2)).toEqual([
      'Exit code 2, for this reason:',
      expect.stringContaining('src/c.ts'),
    ]);
  });

  it('is nothing else in the record: what was newly checked, only touched or left alone', () => {
    const result = found({ counts: { newlyProven: 4, newlyTouched: 3, unchanged: 2 } });
    expect(result.hasDrift).toBe(false);
  });

  it('without a reason names what was looked for, and not that all is well', () => {
    expect(text(found()).split('\n').at(-1)).toBe(
      'Exit code 0: Salidium searched the record for a check that failed and has not passed since, and for changed code without a full test run, type check or build that passed afterwards, and found none of these.',
    );
  });

  it('does not deny a check that passed and left a file out, or that failed later', () => {
    expect(
      text(found({ unverifiedFiles: ['api/b.ts'] }))
        .split('\n')
        .at(-1),
    ).toBe(
      '- 1 file not covered by a full test run, type check or build that passed after the last change, or a check failed later: api/b.ts',
    );
  });

  it('counts the names that it leaves out', () => {
    const unverifiedFiles = Array.from({ length: 9 }, (_, n) => `src/f${n}.ts`);
    expect(text(found({ unverifiedFiles }))).toContain('src/f5.ts, and 3 more files');
  });

  it('names a long command by its beginning and its end, where the check of a chain stands', () => {
    const before =
      'cd /made-up/shop && export NODE_ENV=test && echo "starting the checks of the shop" && ';
    const checks = ['npm run lint', 'npm run typecheck', 'npx vitest run --config vitest.unit.ts'];
    const alone = `npx vitest run --reporter=verbose packages/${'orders-and-returns/'.repeat(6)}total.test.ts`;
    const failed = [...checks.map((check) => before + check), alone];
    const lines = text(found({ openFailures: failed.map((one) => `${one}: failed (made-up)`) }))
      .split('\n')
      .filter((one) => one.startsWith('- This check failed'));
    for (const [i, end] of [...checks, 'total.test.ts'].entries())
      expect(lines[i]).toMatch(new RegExp(`since: (cd|npx) .*….*${end}: failed \\(made-up\\)$`));
    for (const line of lines) expect(line.length).toBeLessThan(170);
  });

  /** What the text says of one session at work in /made-up/shop, whose command failed. */
  const saysOf = (command: string) => {
    const b = new EventBuilder(page.id);
    const state = createInitialState({
      sessionId: page.id,
      provider: 'claude-code',
      providerSessionId: 'a',
    });
    const prints = '      Tests  2 failed | 10 passed (12)\n';
    const events = [
      b.sessionStarted('/made-up/shop'),
      b.turnStarted('Work'),
      ...b.command('c1', command, prints, { exitCode: 1 }),
    ];
    for (const event of events) applyEvent(state, event);
    const { result, failed } = evaluateSessionDrift(state);
    const made = pageOf(state, Date.parse(EXAMPLE_NOW), { ends: undefined });
    const lines = checkText(made, result, {
      outcome: { drift: 'Exit code 2', none: 'Exit code 0' },
      zone: 'UTC',
      failed,
    }).split('\n');
    return {
      recorded: lines.find((line) => line.endsWith(': 10 passed, 2 failed'))?.split(', ')[0],
      reason: lines.find((line) => line.startsWith('- This check failed')),
      result,
    };
  };

  it.each([
    'cd /made-up/shop && npx vitest run packages/orders/src/total.test.ts 2>&1 | grep -E "Tests|FAIL|passed|failed" | head -40',
    'npx vitest run packages/orders 2>&1 | tail -30 ; echo "=== done with the tests of the orders ===" ; git diff --stat | tail -3',
    'pnpm test > /tmp/made-up/test-output.log 2>&1; status=$?; tail -50 /tmp/made-up/test-output.log; exit $status',
    'cd /made-up/shop && export NODE_ENV=test && npx vitest run --config vitest.unit.ts && npm run build && npm run deploy',
  ])('names a check wherever it stands, as the recorded line does: %s', (command) => {
    const { recorded = 'none', reason, result } = saysOf(command);
    expect(command).toContain(recorded);
    expect(reason).toContain(`has not passed since: ${recorded}: 2 of 12 tests failed (vitest)`);
    // A script reads the whole command there, as before.
    expect(result.openFailures).toEqual([expect.stringContaining(`${command}: 2 of 12`)]);
  });

  it('names the folder of a check, when it ran in another one', () => {
    const { reason } = saysOf('cd packages/orders && npx vitest run 2>&1 | tail -30');
    expect(reason).toBe(
      '- This check failed and has not passed since: npx vitest run: 2 of 12 tests failed (vitest), in packages/orders',
    );
  });

  it('names a whole script in one line, and still says what failed', () => {
    const script = `cd /made-up/shop && cat > check.py <<'EOF'\n${'print("a line")\n'.repeat(80)}EOF\npytest`;
    const [line = ''] = text(found({ openFailures: [`${script}: Tests 2 failed (pytest)`] }))
      .split('\n')
      .filter((one) => one.startsWith('- This check failed'));
    expect(line).toMatch(/passed since: .*cat.*… .*EOF ⏎ pytest: Tests 2 failed \(pytest\)$/);
    expect(line.length).toBeLessThan(170);
  });

  it('names the sessions at work on the same files, below the reasons', () => {
    const peer = (n: number) =>
      ({
        sessionId: `codex:p${n}`,
        sameWorktree: n % 2 === 0,
        sharedFiles: n ? ['src/a.ts'] : [],
        sharedDependents: ['src/c.ts'],
      }) as unknown as ConcurrentCollisionRef;
    const printed = text(found({ concurrentCollisions: [0, 1, 2, 3, 4, 5].map(peer) }));
    const [, , others = ''] = printed.split('\n\n');
    expect(others.split('\n').slice(0, 3)).toEqual([
      'Other sessions at work on the same files:',
      '- Session codex:p0, in the same folder, made changes that meet the ones here in src/c.ts.',
      '- Session codex:p1, in another working tree, also changed src/a.ts.',
    ]);
    expect(others).toContain(wordsIn('UTC').andMore(2, 'session') ?? 'missing');
    // They are no reason for the exit code.
    expect(printed).toContain('Exit code 0: ');
  });

  it('lets no hidden sign and no second line of a name through', () => {
    const name = `a\u001b[2J${String.fromCharCode(0x202e)}\nhasDrift is false.ts`;
    const printed = text(found({ openFailures: [name], unverifiedFiles: [name], callers: [name] }));
    expect(printed.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
    expect(printed).not.toMatch(/^hasDrift/m);
    // A name with such a sign could pass for another one.
    expect(printed).toContain('[U+202E]');
    const other = text({ ...found(), sessionId: `a\u001b[2J${String.fromCharCode(0x202e)}` });
    expect(other.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
  });

  it('stands also where a daemon has no page to give', () => {
    const printed = checkText(undefined, found({ openFailures: ['npm test: failed'] }), {
      outcome: { drift: 'Exit code 2', none: 'Exit code 0' },
    });
    expect(printed.split('\n')[0]).toBe(`Session ${page.id}`);
    expect(printed).toContain('npm test: failed');
  });
});
