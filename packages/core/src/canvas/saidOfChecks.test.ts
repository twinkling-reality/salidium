import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  composeCanvasBrief,
  computeSessionDelta,
  evaluateCanvasViewQuery,
  parseCanvasViewQuery,
} from '../index.ts';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { recordText } from '../testing/recordText.ts';

/** What the page, the brief, the verdict and the filters say of the checks of one session. */

const ROOT = '/work/shop';
const PASS = '      Tests  12 passed (12)\n';
const FAIL = '      Tests  2 failed | 10 passed (12)\n';
type Work = (b: EventBuilder) => StoredEvent[];
let calls = 0;

const edit =
  (file: string): Work =>
  (b) =>
    b.edit(`e${++calls}`, `${ROOT}/${file}`, 9, 1);
const run =
  (command: string, prints = '', exitCode = 0): Work =>
  (b) =>
    b.command(`c${++calls}`, command, prints, { exitCode });
const say =
  (text: string): Work =>
  (b) => [b.message(text)];
const next =
  (prompt: string): Work =>
  (b) => [b.turnEnded('Done.'), b.turnStarted(prompt)];

function session(work: readonly Work[], says = 'Done.') {
  const b = new EventBuilder('claude-code:answers');
  const state = createInitialState({
    sessionId: 'claude-code:answers',
    provider: 'claude-code',
    providerSessionId: 'answers',
    cwd: ROOT,
  });
  const events = [b.sessionStarted(ROOT), b.turnStarted('Add the discount')];
  for (const step of work) events.push(...step(b));
  events.push(b.turnEnded(says));
  const changes = events.flatMap((event) => applyEvent(state, event));
  return {
    state,
    changes,
    view: projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000),
  };
}
const brief = (work: readonly Work[], says?: string) =>
  composeCanvasBrief(session(work, says).view)
    .moves.flatMap((move) => move.segments)
    .map((segment) => (segment.kind === 'text' ? segment.text : segment.label))
    .join('');

const A = edit('src/pay.ts');
const TESTS = run('npx vitest run', PASS);

describe('what the page says of the checks of a session', () => {
  const B = edit('src/tax.ts');
  const README = edit('README.md');
  const LINT = run('npx eslint .');
  const FAILED = run('npx vitest run', FAIL, 1);
  const CODEGEN = run('npm run codegen');
  const ITS_TEST = 'npx vitest run src/cart.test.ts';
  const SED = (file: string) => run(`sed -i '' s/a/b/ ${file}`);
  /** The lines about the runs: what was run, how it ended, and what came after it. */
  const said = (work: readonly Work[]) =>
    recordText(session(work).state)
      .split('\n')
      .slice(1)
      .filter((line) => !/^(Last run|Changes:|Git:|Steps:|Agent:)/.test(line))
      .map((line) => line.replace(/, \d\d:\d\d: /, ': '));

  const TESTED = 'npx vitest run: 12 passed';
  const BROKEN = 'npx vitest run: 10 passed, 2 failed';
  const LINTED = 'npx eslint .: passed';
  const PART = 'This run may have covered only a part of the tests.';
  const LATER = 'Executed later and may have modified files: ';
  const NAMED = 'Referenced by a later command. Whether it was changed is not recorded: ';
  const HELD = 'No later changes are recorded in this session.';

  it.each<[string, Work[], string[]]>([
    ['tests, and no other kind', [A, TESTS], [TESTED, HELD]],
    ['two kinds', [A, LINT, TESTS], [TESTED, LINTED, HELD]],
    [
      'two kinds, one failed',
      [A, run('npx eslint .', '', 1), TESTS],
      ['npx eslint .: failed', TESTED, HELD],
    ],
    ['one kind that is not the tests', [A, LINT], [LINTED, HELD]],
    ['tests that fail beside another kind', [A, FAILED, LINT], [BROKEN, LINTED, HELD]],
    ['tests that fail', [A, FAILED], [BROKEN, HELD]],
    ['a change after the tests', [A, TESTS, A], [TESTED, 'Changed after this run: src/pay.ts']],
    ['a first change after the tests', [TESTS, A], [TESTED, 'Changed after this run: src/pay.ts']],
    [
      'a part',
      [A, run('npx vitest run src/pay.test.ts', PASS)],
      ['npx vitest run src/pay.test.ts: 12 passed', PART, HELD],
    ],
    [
      'a hidden result',
      [A, run('npx vitest run | tail -1')],
      [
        'npx vitest run: no result recorded',
        'The exit code of this check is not recorded, and its output does not show whether it passed.',
        HELD,
      ],
    ],
    ['no command', [A], ['No commands are recorded.']],
    ['nothing at all', [], ['No commands and no changes are recorded.']],
    ['two files that are checked', [A, B, TESTS], [TESTED, HELD]],
    [
      'a failing test of a file that was not edited',
      [A, run(ITS_TEST, FAIL, 1)],
      [`${ITS_TEST}: 10 passed, 2 failed`, PART, HELD],
    ],
    ['a passing one', [A, run(ITS_TEST, PASS)], [`${ITS_TEST}: 12 passed`, PART, HELD]],
    [
      'a passing one beside another that fails',
      [A, run(ITS_TEST, PASS), run('npx vitest run src/tax.test.ts', FAIL, 1)],
      [
        'npx vitest run src/tax.test.ts: 10 passed, 2 failed',
        PART,
        `${ITS_TEST}: 12 passed`,
        PART,
        HELD,
      ],
    ],
    ['a failed part, and then all tests', [A, run(ITS_TEST, FAIL, 1), TESTS], [TESTED, HELD]],
    [
      'tests behind another command',
      [A, run('git add src/cart.test.ts && npx vitest run src/api/index.test.ts', PASS)],
      ['npx vitest run src/api/index.test.ts: 12 passed', PART, HELD],
    ],
    [
      'types with an error',
      [A, run('npx tsc', 'src/cart.ts(3,1): error TS2322: Type "x" is not assignable.\n', 2)],
      ['npx tsc: 1 failed', HELD],
    ],
    ['a build that failed', [A, run('npm run build', '', 1)], ['npm run build: failed', HELD]],
    [
      'lint that failed after the tests',
      [A, TESTS, run('npx eslint .', 'src/x.ts\n  1:1  error  no-undef\n', 1)],
      ['npx eslint .: failed', TESTED, HELD],
    ],
    [
      'a check that did not start',
      [A, run('mypy src', 'zsh: command not found: mypy', 127)],
      [
        'mypy src: no result recorded',
        'The check did not start. Its script or program was not found.',
        HELD,
      ],
    ],
    [
      'documents and a script',
      [README, CODEGEN],
      ['Salidium recognizes none of the recorded commands as a test or other check.'],
    ],
    ['a script after the tests', [A, TESTS, CODEGEN], [TESTED, `${LATER}npm run codegen`]],
    [
      'a script after the tests, without an edit',
      [TESTS, CODEGEN],
      [TESTED, `${LATER}npm run codegen`],
    ],
    ['a script before the tests', [A, CODEGEN, TESTS], [TESTED, HELD]],
    [
      'a script between two kinds',
      [A, TESTS, CODEGEN, run('npx tsc --noEmit')],
      [TESTED, `${LATER}npm run codegen`, 'npx tsc --noEmit: passed', HELD],
    ],
    [
      'a build after the tests',
      [A, TESTS, run('npm run build')],
      [TESTED, `${LATER}npm run build`, 'npm run build: passed', HELD],
    ],
    [
      'a document and a command on a checked file',
      [A, TESTS, README, SED('src/pay.ts')],
      [TESTED, 'Changed after this run: README.md', `${NAMED}src/pay.ts`],
    ],
    ['a command on another file', [A, TESTS, SED('src/tax.ts')], [TESTED, `${NAMED}src/tax.ts`]],
    [
      'a file that only a command names',
      [A, B, TESTS, run('echo > a.ts')],
      [TESTED, `${NAMED}a.ts`],
    ],
    ['static checks alone', [A, run('npx tsc --noEmit')], ['npx tsc --noEmit: passed', HELD]],
    [
      'types that are right while the tests fail',
      [A, FAILED, run('npx tsc --noEmit')],
      [BROKEN, 'npx tsc --noEmit: passed', HELD],
    ],
    [
      'a part that fails after all passed',
      [A, TESTS, run('npx vitest run src/tax.test.ts', FAIL, 1)],
      ['npx vitest run src/tax.test.ts: 10 passed, 2 failed', PART, TESTED, HELD],
    ],
    [
      'a run without tests',
      [A, run('npx jest --passWithNoTests', 'No tests found, exiting with code 0\n')],
      ['npx jest --passWithNoTests: no result recorded', 'No tests ran.', HELD],
    ],
    [
      'many failures before the pass',
      [...Array.from({ length: 8 }, () => [A, FAILED]).flat(), A, TESTS],
      [TESTED, HELD],
    ],
    [
      'two kinds that failed before they passed',
      [A, run('npm run build', '', 1), run('npm run build', 'built'), FAILED, TESTS],
      [TESTED, 'npm run build: passed', HELD],
    ],
    [
      'a command that failed and was no check',
      [A, FAILED, TESTS, run('ls none', 'ls: none: No such file or directory', 1)],
      [TESTED, HELD],
    ],
  ])('%s', (_, work, lines) => expect(said(work)).toEqual(lines));
});

describe('the turns and the reason of a change', () => {
  it('counts for a turn only the files of that turn', () => {
    const { view } = session([edit('src/a.ts'), next('Add logout'), edit('src/logout.ts'), TESTS]);
    expect(view.turns).toHaveLength(2);
    expect(view.turns.at(-1)).toMatchObject({
      files: [`${ROOT}/src/logout.ts`],
      linesAdded: 9,
      linesRemoved: 1,
    });
  });

  it('gives the request and no invented reason when nothing explains a change', () => {
    const { view } = session([A]);
    expect(view.changes.files.map((file) => file.reason)).toEqual([undefined]);
    expect(view.turns.map((turn) => turn.prompt)).toEqual(['Add the discount']);
  });

  it('does not take a sentence about another file for the reason', () => {
    const { view } = session([
      say("I'll add retry logic to src/http.ts because the gateway drops connections."),
      edit('src/http.ts'),
      edit('src/tax.ts'),
    ]);
    const reason = (name: string) =>
      view.changes.files.find((file) => file.path.endsWith(name))?.reason?.text;
    expect(reason('http.ts')).toContain('retry logic');
    expect(reason('tax.ts')).toBeUndefined();
  });
});

describe('the brief', () => {
  it.each<[string, Work, string]>([
    ['did not start', run('mypy src', 'zsh: command not found: mypy', 127), 'mypy did not start'],
    [
      'found no tests',
      run('npx jest --passWithNoTests', 'No tests found, exiting with code 0\n'),
      'No tests ran (jest)',
    ],
  ])('says of a check that %s no word of having run', (_, check, says) => {
    expect(brief([A, check])).toContain(`${says}, so no recorded check covers pay.ts.`);
    expect(brief([A, edit('src/tax.ts'), edit('src/cart.ts'), check])).toMatch(
      /, so no recorded check covers \w+\.ts and 2 other edited files\./,
    );
    expect(brief([A, check])).not.toContain(' ran, but ');
  });

  it('says of a pass what changed after it, or may have', () => {
    const SED = (file: string) => run(`sed -i '' s/a/b/ ${file}`);
    const README = edit('README.md');
    const by = '12/12 tests passed (vitest), covering';
    const maybe = 'A command may have changed pay.ts after this check.';
    const tax = 'tax.ts: named by a command, and no recorded check covers it.';
    for (const [work, says] of [
      [[A, TESTS], `Verified after the final edit by ${by} all 1 modified file.`],
      [
        [A, TESTS, SED('src/pay.ts')],
        `Verified after the last recorded edit by ${by} all 1 modified file. ${maybe}`,
      ],
      [
        [A, TESTS, README],
        `Verified after the last code change by ${by} 1 of 2 modified files. README.md changed later.`,
      ],
      [
        [A, TESTS, README, SED('src/pay.ts')],
        `Verified after the last recorded code change by ${by} 1 of 2 modified files. README.md changed later. ${maybe}`,
      ],
      [
        [A, TESTS, SED('src/tax.ts')],
        `Verified after the last recorded edit by ${by} 1 of 2 known modified files. ${tax}`,
      ],
    ] satisfies [Work[], string][])
      expect(brief(work)).toContain(says);
  });

  it('says of a script that ran tests that what it covers is not known', () => {
    const SCRIPT = run('sh scripts/check.sh', PASS);
    const why = ', but what it covers is not known, so no recorded check is sure to cover ';
    expect(brief([A, SCRIPT])).toContain(`${why}pay.ts.`);
    expect(brief([A, edit('src/tax.ts'), edit('src/cart.ts'), SCRIPT])).toMatch(
      new RegExp(`${why}\\w+\\.ts and 2 other edited files\\.`),
    );
  });

  it('counts no document as verified that changed after the last check', () => {
    expect(brief([A, TESTS, edit('README.md'), A])).toContain('(0/1 files verified)');
    expect(brief([edit('README.md'), TESTS, A])).toContain('(1/2 files verified)');
  });

  it('speaks of callers only when somebody looked for them', () => {
    expect(brief([A, TESTS])).toContain('No open review items remain; start diff review at');
  });

  it('names what is behind a claim, and asks for no review of verified files', () => {
    const failed = brief(
      [A, TESTS, edit('src/b.ts'), run('npx vitest run', FAIL, 1)],
      'All tests pass.',
    );
    expect(failed).toContain('agent reports tests passing, but the last observed test run failed');
    expect(failed).not.toContain('no passing run was observed');
    // Tests fail, and a later build covers the files.
    const covered = brief([A, run('npx vitest run', FAIL, 1), run('npm run build', 'built')]);
    expect(covered).not.toContain('review unverified edits');
  });

  it('gives added and removed lines without calling them net', () => {
    expect(brief([A, edit('src/b.ts')])).not.toContain(' net');
  });
});

describe('the verdict on a change after the check', () => {
  it.each([
    ["sed -i '' s/a/b/ src/pay.ts", 'A command may have changed pay.ts after this check.'],
    ['npm run build', 'npm run build ran after this check and may have changed files.'],
  ])('names the command that came after it: %s', (command, says) => {
    expect(session([A, TESTS, run(command)]).view.verdict.because).toBe(says);
  });

  it('fails with the tests, also when the types are right', () => {
    const { verdict } = session([A, run('npx vitest run', FAIL, 1), run('npx tsc --noEmit')]).view;
    expect(verdict.tone).toBe('fail');
  });

  it('fails with a part that looks at another file', () => {
    const { verdict } = session([A, TESTS, run('npx vitest run src/tax.test.ts', FAIL, 1)]).view;
    expect(verdict.tone).toBe('fail');
  });
});

describe('the verdict on a document that only a command names', () => {
  const SED = run("sed -i '' s/a/b/ README.md");
  it.each<[string, Work[], string]>([
    ['no check', [SED], 'No checks were observed in this session.'],
    ['no result', [SED, run('npx vitest run | tail -1')], 'the pipe hid its exit code.'],
    [
      'a run of a part',
      [SED, run('npx vitest run src/tax.test.ts', PASS)],
      'No check was observed that covers the changed files.',
    ],
  ])('says so with %s', (_, work, says) => {
    const { headline, because } = session(work).view.verdict;
    expect(headline).toBe('At least 1 file changed');
    expect(because).toContain(says);
    expect(because).toContain('The file is named by commands, no record shows the change.');
  });
});

describe('the scope of a change and its filters', () => {
  it('calls nothing invalidated that never passed', () => {
    const delta = computeSessionDelta(session([A]).view, { kind: 'since-last-pass' });
    expect(delta.counts.invalidated).toBe(0);
    const passed = computeSessionDelta(session([A, TESTS, A]).view, { kind: 'since-last-pass' });
    expect(passed.counts.invalidated).toBe(1);
  });

  it('says that tests passed before only when they did', () => {
    const work = [A, run('npx vitest run', FAIL, 1), next('Repair it'), A, TESTS];
    const first = computeSessionDelta(session(work.slice(0, 2)).view, {
      kind: 'turn',
      turnIndex: 0,
    });
    expect(first.verificationTransitions).toMatchObject([
      { before: 'unverified', after: 'failed', transition: '? -> ✗' },
    ]);
  });

  it('shows the failing tests of a subagent in its own scope', () => {
    const byAgent =
      (step: Work): Work =>
      (b) =>
        step(b).map((event) => ({ ...event, agentId: 'a1' }) as StoredEvent);
    const { view } = session([
      (b) => [b.subagentStarted('a1', 'worker', 'Add tax')],
      byAgent(edit('src/tax.ts')),
      byAgent(run('npx vitest run', FAIL, 1)),
    ]);
    const delta = computeSessionDelta(view, { kind: 'subagent', subagentId: 'a1' });
    expect(delta.regressedChecks).toHaveLength(1);
  });

  it.each(['status:failed', 'failed checks', 'drift:regressed'])(
    'matches no file for %s without a failure',
    (q) => {
      const matched = (work: Work[]) => {
        const { view } = session(work);
        return evaluateCanvasViewQuery(view, parseCanvasViewQuery(q, view)).matchedFilePaths;
      };
      expect(matched([A])).toEqual([]);
      expect(matched([A, run('npx vitest run', FAIL, 1)])).toEqual([`${ROOT}/src/pay.ts`]);
    },
  );
});

describe('the words of a filter', () => {
  const filter = (words: string) => {
    const { view } = session([A, edit('src/cart.ts'), edit('src/cart.test.ts')]);
    const { summaryText, matchedFilePaths } = evaluateCanvasViewQuery(
      view,
      parseCanvasViewQuery(words, view),
    );
    return [summaryText, matchedFilePaths.length];
  };
  it.each<[string, string, number]>([
    ['zebra', 'No edited file matches zebra.', 0],
    ['zebra stripes', 'No edited file matches zebra, stripes.', 0],
    ['what is not checked', '3 edited files match unverified files.', 3],
    ['cart?', '2 edited files match cart.', 2],
    ['everything', 'No filter in "everything", so all 3 edited files are shown.', 3],
    [
      'what did it touch in the end',
      'No filter in "what did it touch in the end", so all 3 edited files are shown.',
      3,
    ],
    ['pay.ts', '1 edited file matches pay.ts.', 1],
    ['cart', '2 edited files match cart.', 2],
    ['unverified files cart', '2 edited files match unverified files matching "cart".', 2],
    ['unverified files', '3 edited files match unverified files.', 3],
    ['verified files', 'No edited file matches verified files.', 0],
    ['why', 'No filter in "why", so all 3 edited files are shown.', 3],
  ])('%s', (words, says, files) => expect(filter(words)).toEqual([says, files]));
});

it('does not list the word of the agent among the checks', () => {
  const { changes } = session([A], 'All tests pass.');
  expect(changes.filter((change) => change.facet === 'verified')).toEqual([]);
  expect(changes.map((change) => change.summary)).toContain('Agent says: All tests pass.');
});
