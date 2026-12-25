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
import { buildSessionEvidenceCatalog, querySession } from './querySession.ts';

/** Rule 27 and the sentences of the brief: an answer comes from the runs the question is about. */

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

describe('a question about two kinds of check', () => {
  const LINT = run('npx eslint .');
  const NO_LINT = 'No lint run was observed in this session. The last test run passed: 12/12 tests';
  it.each<[string, Work[], string, string]>([
    ['Did tests and lint pass?', [A, TESTS], NO_LINT, 'neutral'],
    ['Are lint and tests green?', [A, LINT, TESTS], 'The last lint run passed: Lint', 'good'],
    ['Did the build and tests pass?', [A, TESTS, A], 'Files changed after it began. No', 'warn'],
    ['Did tests and lint pass?', [A, run('npx eslint .', '', 1), TESTS], 'The last lint', 'bad'],
  ])('%s', (question, work, answer, tone) => {
    const result = querySession(question, session(work).view, {});
    expect(result.summary).toContain(answer);
    expect(result.tone).toBe(tone);
  });
});

describe('a question about one kind of check', () => {
  it.each<[string, Work[], string, string]>([
    ['Did lint pass?', [A, TESTS], 'No lint run was observed in this session.', 'neutral'],
    ['Is the build ok?', [A, TESTS], 'No build run was observed in this session.', 'neutral'],
    ['Did the typecheck fail?', [A, TESTS], 'No type check run was observed', 'neutral'],
    ['Did lint pass?', [A, run('npx eslint .')], 'The last lint run passed: Lint passed', 'good'],
    [
      'Did lint fail?',
      [A, run('npx vitest run', FAIL, 1), run('npx eslint .')],
      'The last lint run passed',
      'good',
    ],
    ['Do the tests pass now?', [A, TESTS], 'The last test run passed: 12/12', 'good'],
    ['Do the tests pass now?', [TESTS, A], 'Files changed after it began.', 'warn'],
    [
      'Do the tests pass now?',
      [A, run('npx vitest run src/pay.test.ts', PASS)],
      'It ran only a part.',
      'warn',
    ],
    ['Are the tests green?', [A, run('npx vitest run', FAIL, 1)], '2 of 12 tests failed', 'bad'],
    [
      'Do the tests pass?',
      [A, run('npx vitest run | tail -1')],
      'A test run was observed, but not its result.',
      'neutral',
    ],
  ])('%s', (question, work, says, tone) => {
    const answer = querySession(question, session(work).view);
    expect(answer.summary).toContain(says);
    expect(answer.tone).toBe(tone);
  });
});

describe('a question about what broke and who uses a file', () => {
  const B = edit('src/tax.ts');
  const ask = (question: string, work: Work[], notInMap: readonly string[] = []) => {
    const { view } = session(work);
    const files = view.changes.files.map(({ path }) => {
      const relativePath = path.slice(ROOT.length + 1);
      const status = notInMap.includes(relativePath) ? 'repository-not-mapped' : 'linked';
      return { path, relativePath, status, neighbours: [] };
    });
    return querySession(question, view, { links: { repositories: [], files } });
  };

  it.each<[string, Work[], string[], string, string]>([
    ['a failing check', [A, run('npx vitest run', FAIL, 1)], [], '2 of 12 tests failed', 'bad'],
    [
      'no check',
      [A],
      [],
      '1 of 1 file has no recorded passing check that covers the last edit.',
      'warn',
    ],
    ['a passing check', [A, TESTS], [], 'No unedited downstream callers were found', 'good'],
    ['no map', [A, TESTS], ['src/pay.ts'], 'use the edited file is not known, because', 'neutral'],
    ['half a map', [A, B, TESTS], ['src/pay.ts'], '1 of 2 files are not in it.', 'neutral'],
    ['no edit', [TESTS], [], 'No edits were recorded in this session.', 'neutral'],
  ])('names %s when it is asked what broke', (_, work, notInMap, says, tone) => {
    const answer = ask('Did you break anything?', work, notInMap);
    expect(answer.summary).toContain(says);
    expect(answer.tone).toBe(tone);
  });

  it('never says that nothing uses a file of a repository without a map', () => {
    expect(ask('What depends on pay.ts?', [A, TESTS], ['src/pay.ts'])).toMatchObject({
      tone: 'neutral',
      summary: 'Which files use pay.ts is not known, because no project map covers it.',
    });
  });

  it.each([
    'Is cart.ts verified?',
    'Who uses src/cart.ts?',
    'Did cart.ts break?',
    'Did it change src/cart.ts?',
  ])('gives no answer from other files to %s', (question) => {
    const answer = ask(question, [A, TESTS]);
    expect(answer.tone).toBe('neutral');
    expect(answer.summary).toMatch(/^No edit of (src\/)?cart\.ts was recorded in this session\.$/);
    expect(ask(question.replace('cart', 'pay'), [A, TESTS]).summary).toContain('pay.ts');
  });

  describe('about a file that was not edited, whose check is on record', () => {
    const ITS_TEST = 'npx vitest run src/cart.test.ts';
    const TYPES = 'src/cart.ts(3,1): error TS2322: Type "x" is not assignable.\n';
    it.each<[string, Work[], string, string]>([
      ['Did cart.test.ts fail?', [A, run(ITS_TEST, FAIL, 1)], '2 of 12 tests failed', 'bad'],
      ['Did cart.test.ts pass?', [A, run(ITS_TEST, FAIL, 1)], '2 of 12 tests failed', 'bad'],
      ['Why does cart.test.ts fail?', [A, run(ITS_TEST, FAIL, 1)], '2 of 12', 'bad'],
      ['Is cart.ts broken?', [A, run('npx tsc', TYPES, 2)], 'Typecheck failed', 'bad'],
      ['Did cart.ts break?', [A, run('npx tsc', TYPES, 2)], 'Typecheck failed', 'bad'],
      // Nothing names the file, but something fails.
      ['Is cart.ts broken?', [A, run('npm run build', '', 1)], 'failed', 'bad'],
      // The question is about the build. "Vue.js" only looks like a file.
      ['Did the build pass with Vue.js?', [A, run('npm run build', '', 1)], 'build', 'bad'],
      // The name of the file asks for no test.
      ['Who edited cart.test.ts?', [A, run(ITS_TEST, FAIL, 1)], 'No edit of', 'neutral'],
      ['Did cart.test.ts pass?', [A, TESTS], 'No edit of cart.test.ts', 'neutral'],
      ['Did art.ts pass?', [A, run('npx tsc', TYPES, 2)], 'No edit of art.ts', 'neutral'],
    ])('%s', (question, work, says, tone) => {
      const answer = ask(question, work);
      expect(answer.summary).toContain(says);
      expect(answer.tone).toBe(tone);
    });

    // A run can name a file and leave it out, and two files can have one name.
    const API = 'npx vitest run src/api/index.test.ts';
    const WEB = 'npx vitest run src/web/index.test.ts';
    it.each<[string, Work[], number, string | undefined]>([
      ['Did cart.test.ts pass?', [A, run(ITS_TEST, PASS)], 1, 'One check names it.'],
      [
        'Did cart.test.ts pass?',
        [A, run(ITS_TEST, PASS), run('npx vitest run src/tax.test.ts', FAIL, 1)],
        1,
        'One check names it. Another check is failing: ',
      ],
      ['Did src/web/index.test.ts pass?', [A, run(API, PASS)], 0, undefined],
      [
        'Did src/api/index.test.ts pass?',
        [A, run(WEB, FAIL, 1), run(API, PASS)],
        1,
        'One check names it. Another check is failing: ',
      ],
      [
        'Did cart.test.ts pass?',
        [A, run(`git add src/cart.test.ts && ${API}`, PASS)],
        0,
        undefined,
      ],
      ['Did cart.test.ts pass?', [A, run(ITS_TEST, FAIL, 1), TESTS], 1, 'One check names it.'],
    ])('shows the runs that name it and lets no pass speak for it: %s', (q, work, runs, says) => {
      const answer = ask(q, work);
      expect(answer).toMatchObject({ intent: 'file', tone: 'neutral' });
      expect(answer.summary).toMatch(/^No edit of .* was recorded in this session\.$/);
      expect(answer.evidence).toHaveLength(runs);
      expect(answer.detail ?? '').toContain(says ?? '');
      if (!says) expect(answer.detail).toBeUndefined();
    });
  });

  it('says nothing about unchecked files when there are none', () => {
    const work = [A, TESTS, run('npx eslint .', 'src/x.ts\n  1:1  error  no-undef\n', 1)];
    const { summary } = querySession('Is it verified?', session(work).view);
    expect(summary).toMatch(/^1 check failed \(latest: .*\)\.$/);
    expect(summary).not.toContain('edited');
  });

  it('takes no file whose name only ends with the word', () => {
    const answer = (question: string, file: string) =>
      querySession(question, session([edit(file), TESTS]).view);
    const none = answer('Is pay tested?', 'src/repay.ts');
    expect(none.tone).toBe('neutral');
    expect(none.summary).toMatch(/^No edited file has "pay" in its name\. /);
    expect(answer('Is everything tested?', 'src/repay.ts').summary).not.toContain('in its name');
    expect(answer('Is pay tested?', 'src/usePayTable.ts').summary).toContain('usePayTable.ts');
    expect(answer('Is pay tested?', 'src/pay-table.ts').summary).toContain('pay-table.ts');
    expect(answer('Is paytable tested?', 'src/payTable.ts').summary).toContain('payTable.ts');
  });

  it('takes the name of a library for no file', () => {
    expect(ask('What changed in Next.js?', [A, TESTS]).summary).not.toContain('No edit of');
  });

  it.each(['Any lint violations?', 'What did eslint complain about?'])(
    'answers %s from lint, also when a file is called rules.ts',
    (question) => {
      const lint = (output: string, exit: number) => [
        edit('src/rules.ts'),
        run('npx eslint .', output, exit),
      ];
      expect(ask(question, lint('src/rules.ts\n  3:1  error  Unexpected any\n', 1)).tone).toBe(
        'bad',
      );
      expect(ask(question, lint('', 0)).summary).toContain('The last lint run passed');
    },
  );

  it('takes no part of a path for the subject of another question', () => {
    const answer = ask('Did it use subagents?', [edit('src/useCart.ts'), TESTS]);
    expect(answer.summary).toBe('No delegated subagents were observed in this session.');
    expect(ask('What changed in useCart?', [edit('src/useCart.ts'), TESTS]).intent).toBe('file');
  });

  it('counts one file as one', () => {
    expect(ask('Is everything verified?', [A, TESTS]).summary).toMatch(/^The edited file was /);
    expect(ask('Is everything verified?', [A, B, TESTS]).summary).toMatch(/^All 2 edited files /);
  });
});

describe('a question about what is left and what failed', () => {
  const ask = (question: string, work: Work[]) => querySession(question, session(work).view);

  it('says why no check covers a file, and not that none ran', () => {
    const MYPY = run('mypy src', 'zsh: command not found: mypy', 127);
    expect(ask('Is everything verified?', [A, MYPY]).summary).toBe(
      'No recorded check covers 1 edited file. mypy did not start: there is no such script or program.',
    );
    expect(ask('Is everything verified?', [A, edit('src/tax.ts')]).summary).toBe(
      'No recorded check covers 2 edited files. No passing test, build or typecheck run was observed in this session.',
    );
  });

  const README = edit('README.md');
  const CODEGEN = run('npm run codegen');
  const FAILED = run('npx vitest run', FAIL, 1);

  it.each<[string, Work[], string]>([
    [
      'documents and a command',
      [README, CODEGEN],
      'A command may have changed more files: npm run codegen.',
    ],
    [
      'a command after the tests',
      [A, TESTS, CODEGEN],
      'npm run codegen ran after a check that passed and may have changed files.',
    ],
  ])('calls nothing clear after %s', (_, work, doubt) => {
    const answer = ask('What is left?', work);
    expect(answer.summary).toBe(`${doubt} No other open point is recorded.`);
    expect(answer.tone).toBe('neutral');
  });

  it('names all that no check covers beside a pass, and each only once', () => {
    const SED = (file: string) => run(`sed -i '' s/a/b/ ${file}`);
    const verified = 'The edited file was verified by passing checks after the last edit.';
    expect(ask('Is everything verified?', [A, TESTS, README, SED('src/pay.ts')]).summary).toBe(
      `${verified} README.md changed later. A command may have changed pay.ts after this check.`,
    );
    expect(ask('Is everything verified?', [A, TESTS, SED('src/tax.ts')]).summary).toBe(
      `${verified} tax.ts: named by a command, and no recorded check covers it.`,
    );
  });

  it('says that no check is recorded, not that none ran', () => {
    expect(ask('What failed?', [A]).summary).toBe(
      'No failing checks were observed, though no check is recorded in this session.',
    );
    expect(ask('Is everything verified?', []).summary).toBe(
      'No edits were recorded, and no check is recorded.',
    );
    expect(ask('Is everything verified?', [A, run('npx tsc --noEmit')]).summary).toBe(
      'The edited file passed static checks only; no test run is recorded after the last edit.',
    );
  });

  it('says so when nothing is left', () => {
    for (const work of [[A, TESTS], [A, CODEGEN, TESTS], [README]])
      expect(ask('What is left?', work)).toMatchObject({
        summary: 'No remaining items, active waits, or unverified edits are open.',
        tone: 'good',
      });
  });

  it('does not say of a run without tests that nobody saw its result', () => {
    const EMPTY = run('npx jest --passWithNoTests', 'No tests found, exiting with code 0\n');
    expect(ask('What failed?', [A, EMPTY]).summary).toBe(
      'No failing checks or failed commands were observed across 1 check run. The result of 1 is not known.',
    );
  });

  it('names the runs that failed before the last one passed', () => {
    const many = Array.from({ length: 8 }, () => [A, FAILED]).flat();
    expect(ask('What failed?', [...many, A, TESTS])).toMatchObject({
      summary: '8 test runs failed earlier. The last one passed: 12/12 tests passed (vitest).',
      tone: 'neutral',
    });
    expect(ask('What failed?', [A, FAILED, TESTS]).summary).toBe(
      '1 test run failed earlier. The last one passed: 12/12 tests passed (vitest).',
    );
    const BUILD = [run('npm run build', '', 1), run('npm run build', 'built')];
    expect(ask('What failed?', [A, FAILED, TESTS, ...BUILD]).summary).toBe(
      '1 build run and 1 test run failed earlier, and passed since.',
    );
  });

  it('never says that a check passed since while it still fails', () => {
    const TYPES = run('npx tsc --noEmit', "src/pay.ts(1,7): error TS2322: Type 'string'.\n", 2);
    const asked = ask('Did the tests for pay.ts fail?', [A, TYPES]);
    expect(asked.summary).toMatch(/^No failed test run is recorded\. Another check is failing: /);
    expect(asked.summary).not.toContain('passed since');
    expect(asked.tone).toBe('bad');
  });

  it('does not call the tests the last check when a type check passed after the command', () => {
    const TYPES = run('npx tsc --noEmit', '');
    const { summary } = ask('What is left?', [A, TESTS, CODEGEN, TYPES]);
    expect(summary).toMatch(/^npm run codegen ran after a check that passed /);
  });

  it('calls nothing clear after a script that ran behind the tests, also without an edit', () => {
    expect(ask('What is left?', [TESTS, CODEGEN]).tone).toBe('neutral');
    expect(ask('What is left?', [CODEGEN, TESTS]).tone).toBe('good');
  });

  it('keeps apart the commands that failed and were no check', () => {
    const LS = run('ls none', 'ls: none: No such file or directory', 1);
    expect(ask('What failed?', [A, FAILED, TESTS, LS])).toMatchObject({
      summary:
        '1 test run failed earlier. The last one passed: 12/12 tests passed (vitest). 1 other shell command exited non-zero (latest: ls none).',
      tone: 'bad',
    });
    expect(ask('What failed?', [A, TESTS, LS]).summary).toBe(
      'No test or build check failed, but 1 shell command exited non-zero (latest: ls none).',
    );
  });
});

describe('a question about a turn, a reason or a file', () => {
  const work = [edit('src/a.ts'), next('Add logout'), edit('src/logout.ts'), TESTS];

  it.each(['What changed in the last turn?', 'What happened in the latest turn?'])('%s', (q) => {
    const answer = querySession(q, session(work).view);
    expect(answer.summary).toContain('Turn 2 touched 1 file (+9 -1)');
    expect(answer.matchedFiles.map((file) => file.path)).toEqual([`${ROOT}/src/logout.ts`]);
  });

  it('says when there is no such turn', () => {
    expect(querySession('What changed in turn 7?', session(work).view).summary).toBe(
      'There is no turn 7. This session has 2 turns.',
    );
  });

  it('gives the request and no invented reason when nothing explains a change', () => {
    const { view } = session([A]);
    const why = querySession('Why was this changed?', view);
    expect(why.summary).toBe('No reason was recorded for the changes.');
    expect(why.detail).toBe('The request was: Add the discount');
    expect(why.coverage).toBe('needs-synthesis');
    expect(querySession('What was changed?', view).summary).toContain('Edited 1 file');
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

describe('what a model is given', () => {
  it('starts with the newest run, also after many failures', () => {
    const failures = Array.from({ length: 12 }, () => [A, run('npx vitest run', FAIL, 1)]).flat();
    const { state, view } = session([...failures, A, TESTS]);
    const [first] = buildSessionEvidenceCatalog(state, view, 'Do the tests pass now?');
    expect(first?.snippet).toContain('outcome=pass');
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

describe('the question box says what the page says', () => {
  const ask = (question: string, ...work: Work[]) => {
    const { view } = session(work);
    const { summary, detail, tone, evidence } = querySession(question, view, {});
    return { view, tone, text: [summary, detail].join(' '), evidence };
  };

  it.each(['Is pay.ts tested?', 'Did pay.ts pass?', 'Is pay.ts ok?'])(
    'of a file whose types are right while its tests fail: %s',
    (question) => {
      const failing = run('npx vitest run', FAIL, 1);
      const answer = ask(question, A, failing, run('npx tsc --noEmit'));
      expect(answer.view.verdict.tone).toBe('fail');
      expect(answer.tone).toBe('bad');
      expect(answer.text).toContain('A check is failing: 2 of 12 tests failed (vitest).');
    },
  );

  it('not of a failure in a part that looks at another file', () => {
    const answer = ask('Is pay.ts ok?', A, TESTS, run('npx vitest run src/tax.test.ts', FAIL, 1));
    expect(answer.view.verdict.tone).toBe('fail');
    expect([answer.tone, answer.text]).toEqual(['good', expect.not.stringContaining('failing')]);
  });

  it.each([
    ["sed -i '' s/a/b/ src/pay.ts", 'A command may have changed pay.ts after this check.'],
    ['npm run build', 'npm run build ran after this check and may have changed files.'],
  ])('that a command came after the check: %s', (command, says) => {
    for (const question of ['Is pay.ts tested?', 'Is everything verified?']) {
      const answer = ask(question, A, TESTS, run(command));
      expect(answer.view.verdict.because).toBe(says);
      expect(answer.text).toContain(says);
      expect(answer.tone).toBe('neutral');
    }
    // A command on another file says nothing about this one.
    const other = ask('Is pay.ts tested?', A, TESTS, run("sed -i '' s/a/b/ src/tax.ts"));
    expect([other.tone, other.text]).toEqual(['good', expect.not.stringContaining('may have')]);
  });

  it('that a file has no check when only a command names it', () => {
    const answer = ask('Is everything verified?', A, edit('src/tax.ts'), TESTS, run('echo > a.ts'));
    expect(answer.text).toContain('All 2 known edited files were verified');
    expect(answer.text).toContain('a.ts: named by a command, and no recorded check covers it.');
    expect(answer.tone).toBe('neutral');
  });
});

it('does not list the word of the agent among the checks', () => {
  const { changes } = session([A], 'All tests pass.');
  expect(changes.filter((change) => change.facet === 'verified')).toEqual([]);
  expect(changes.map((change) => change.summary)).toContain('Agent says: All tests pass.');
});
