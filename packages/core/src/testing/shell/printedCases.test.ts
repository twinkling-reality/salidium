import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { holdToCeilings } from '../ceilings.ts';
import {
  type Cases,
  MADE,
  namesIn,
  type PrintedCase,
  RUN,
  type Verdict,
  verdictsOn,
  type Went,
} from './printedCases.ts';
import {
  BROKE_ITSELF,
  countsOnlyPasses,
  ONE_OF_THEM,
  saidOf,
  saysCut,
  THIS_OR_A_STEP,
} from './shellTruth.ts';

/*
 * `printedCeilings.json` names each record of which Salidium says something false, and has for each
 * group how often it does not know what the record shows. A repair lowers it:
 *
 *   LOWER=1 npx vitest run packages/core/src/testing/shell/printedCases.test.ts
 */

const TABLES: ReadonlyArray<[string, Cases]> = [
  ['made', MADE],
  ['run', RUN],
];
const LIST = TABLES.flatMap(([table, groups]) =>
  Object.entries(groups).flatMap(([group, cases]) =>
    cases.map((one, at) => {
      const nth = cases.slice(0, at + 1).filter(({ command }) => command === one.command).length;
      const name = nth > 1 ? `${one.command} (record ${nth})` : one.command;
      return { ...one, group: `${table}, ${group}`, name };
    }),
  ),
);

const truthsOf = ({ truth }: PrintedCase): Went[] =>
  typeof truth === 'string' ? [truth] : Object.values(truth).flat();

describe('what is wrong with a word about a check', () => {
  const wrong = (
    truth: PrintedCase['truth'],
    end: number,
    ...said: Array<[text: string, outcome: string]>
  ) =>
    verdictsOn(
      { truth, end },
      said.map(([text, outcome]) => ({ text, outcome })),
    );

  it('takes "the command failed" for untrue when it ended with 0', () => {
    expect(wrong('pass', 0, ['npm test', THIS_OR_A_STEP])).toEqual([
      'says that the command failed, and it ended well',
    ]);
    expect(wrong('pass', 1, ['npm test', THIS_OR_A_STEP])).toEqual(['not known']);
    expect(wrong('pass', 1, ['npm test', ONE_OF_THEM])).toEqual(['wrong failure']);
  });

  it('tells a pass beside an error from one without a word of it', () => {
    expect(wrong('fail', 0, ['cargo test', 'partial'])).toEqual(['wrong pass beside an error']);
    expect(wrong('fail', 0, ['cargo test', 'pass'])).toEqual(['wrong pass']);
    expect(wrong('pass', 0, ['cargo test', 'partial'])).toEqual([]);
  });

  it('tells a check that failed itself from one whose tests failed', () => {
    const says = (truth: Went) => wrong(truth, 0, ['npx jest --coverage', BROKE_ITSELF]);
    expect(says('broke')).toEqual([]);
    expect(says('pass')).toEqual(['wrong failure']);
    for (const truth of ['fail', 'none', 'unknown'] as const)
      expect(says(truth)).toEqual(['wrong pass beside an error']);
    // Whoever says that it failed is right too, and whoever says nothing knows less than he could.
    expect(wrong('broke', 0, ['npx jest --coverage', 'fail'])).toEqual([]);
    expect(wrong('broke', 0, ['npx jest --coverage', ONE_OF_THEM])).toEqual(['not known']);
    expect(wrong('broke', 0, ['npx jest --coverage', 'pass'])).toEqual(['wrong pass']);
    expect(wrong('broke', 0)).toEqual(['not known']);
  });

  it('knows a check whose name stands inside that of another one', () => {
    const truth = { 'npm test': 'fail', 'npm test -w web': 'pass' } as const;
    const said = (one: string, other: string) =>
      wrong(truth, 0, ['npm test', one], ['npm test -w web', other]);
    expect(said('fail', 'pass')).toEqual([]);
    expect(said('pass', 'fail')).toEqual(['wrong pass', 'wrong failure']);
  });

  it('knows two checks of one name by their order', () => {
    const truth = { test: ['pass', 'fail'] } as const;
    expect(wrong(truth, 1, ['npm test', 'pass'], ['npm test', 'fail'])).toEqual([]);
    expect(wrong(truth, 1, ['npm test', 'fail'], ['npm test', 'pass'])).toEqual([
      'wrong failure',
      'wrong pass',
    ]);
    // One row for both of them.
    expect(wrong(truth, 1, ['npm test', 'fail'])).toEqual([]);
    expect(wrong(truth, 1, ['npm test', 'pass'])).toEqual(['wrong pass']);
  });

  it('takes a row that names several checks, or none, for a word about all of them', () => {
    const truth = { test: 'pass', lint: 'fail' } as const;
    for (const row of ['pnpm run /^(test|lint)$/', 'npm run $script']) {
      expect(wrong(truth, 1, [row, 'fail'])).toEqual([]);
      expect(wrong(truth, 1, [row, 'pass'])).toEqual(['wrong pass']);
      expect(wrong(truth, 1, [row, 'unknown'])).toEqual(['not known', 'not known']);
    }
  });

  it('wants a failure among those that are named when one of them failed', () => {
    const truth = { test: 'pass', lint: 'pass', build: 'fail' } as const;
    expect(wrong(truth, 1, ['npm test', ONE_OF_THEM], ['npm run build', ONE_OF_THEM])).toEqual([
      'not known',
      'not known',
      'not known',
    ]);
    expect(wrong(truth, 1, ['npm test', ONE_OF_THEM], ['npm run lint', ONE_OF_THEM])).toEqual([
      'wrong failure',
      'wrong failure',
      'not known',
    ]);
  });
});

describe('the records of each group', () => {
  /** The groups in which a judge that says the same of every check makes no such mistake. */
  const groupsWithout = (verdict: Verdict, outcome: string) => {
    const caught = LIST.filter((one) => {
      const names = typeof one.truth === 'string' ? [one.command] : Object.keys(one.truth);
      const said = names.map((text) => ({ text, outcome }));
      return verdictsOn(one, said).includes(verdict);
    });
    const groups = new Set(LIST.map(({ group }) => group));
    for (const { group } of caught) groups.delete(group);
    return [...groups];
  };

  it('show that not every check passed', () => {
    expect(groupsWithout('wrong pass', 'pass')).toEqual([]);
  });

  it('show that a judge who knows nothing could have known more', () => {
    // Here he is right each time, as the names of these groups say.
    expect(groupsWithout('not known', 'unknown')).toEqual([
      'run, a step before the check failed, so it never began',
      'run, the check was still running, or was stopped',
      'run, the record is the same whether the check passed or failed',
    ]);
  });
});

describe('what Salidium says about commands whose truth is known', () => {
  it('says nothing false that is new, and is not unsure more often than it was', () => {
    const counts = new Map<string, number>();
    const shown = new Map<string, string[]>();
    for (const one of LIST) {
      const said = saidOf(one.command, one);
      for (const verdict of verdictsOn(one, said)) {
        const name = `${one.group}: ${verdict}${verdict === 'not known' ? '' : ` of ${one.name}`}`;
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const rows = said.map(({ text, outcome }) => `${text}: ${outcome}`).join(', ');
        shown.set(name, [...(shown.get(name) ?? []), `${one.command} [${rows || 'nothing'}]`]);
      }
    }
    const { above, below } = holdToCeilings(
      new URL('./printedCeilings.json', import.meta.url),
      counts,
    );
    const news = above.map((name) => [name, counts.get(name), ...(shown.get(name) ?? [])]);
    expect(news, 'new or more often, with what is said of these commands').toEqual([]);
    expect(below, 'less often: write that down with LOWER=1').toEqual([]);
  });

  it('says that a part is missing, and of what Claude Code cut also that it does not, as an older one', () => {
    const textOf = ({ command, output }: PrintedCase) => JSON.stringify([command, output]);
    const isCut = ({ output }: PrintedCase) =>
      saysCut(output) ||
      /<persisted-output>|\.{3} \[\d+ (?:characters|lines) truncated/.test(output);
    const some = LIST.filter(isCut);
    expect(some.length).toBeGreaterThan(20);
    for (const one of some) {
      const same = LIST.filter((other) => textOf(other) === textOf(one));
      const told = same.map(({ cut }) => cut ?? false);
      expect(told, textOf(one).slice(0, 200)).toEqual(saysCut(one.output) ? [true] : [false, true]);
    }
    expect(LIST.filter((one) => one.cut && !isCut(one))).toEqual([]);
  });

  it('holds each record once, each with names that are its own', () => {
    const texts = LIST.map(({ command, output, end, agent, early, cut, older }) =>
      JSON.stringify([command, output, end, agent, early, cut, older]),
    );
    expect(texts.filter((text, index) => texts.indexOf(text) < index)).toEqual([]);
    // A name that is not in the command would never be found in a row, and one that stands there
    // more often than it has checks may be that of another one.
    for (const { command, truth } of LIST)
      if (typeof truth !== 'string')
        for (const [name, times] of namesIn(command, Object.keys(truth)))
          expect([name, times], command).toEqual([name, [truth[name]].flat().length]);
  });

  it('takes the tests of a check that failed for passed by the same rule as the test of real shells', () => {
    const only = LIST.filter(
      ({ truth, output }) => /^(?:fail|broke)$/.test(String(truth)) && countsOnlyPasses(output),
    );
    // Of these a test did not pass, and that stands there in other words or was cut away.
    expect(only.filter(({ truth }) => truth === 'fail').map(({ name }) => name)).toEqual([
      'pytest -q 2>&1 | tail -20',
      'cargo test 2>&1 | tail -20',
      'npx playwright test 2>&1 | tail -20',
      'npx turbo run test 2>&1 | tail -20',
      'npm test 2>&1 | grep -E "passed" | cut -d"|" -f2 (record 2)',
    ]);
    const said = (command: string) => [{ text: command, outcome: BROKE_ITSELF }];
    const broke = LIST.filter(({ truth }) => truth === 'broke');
    expect(broke.flatMap((one) => verdictsOn(one, said(one.command)))).toEqual([]);
    expect(broke.length).toBeGreaterThan(20);
  });

  it('takes no numbers for a proof where a hook that failed would not be seen', () => {
    // node names it below its numbers and vitest in the line about the files, and both count its
    // tests as passed.
    const isBlind = ({ command, output }: PrintedCase) =>
      /node --test[^;|]*\| grep/.test(command) ||
      (/^ +Tests +\d/m.test(output) && !/^ Test Files/m.test(output));
    // One record prints that the tests ended well.
    const believed = LIST.filter((one) => isBlind(one) && !/PIPESTATUS.*echo ok/.test(one.command));
    expect(believed.length).toBeGreaterThan(8);
    expect(believed.filter((one) => truthsOf(one).includes('pass'))).toEqual([]);
  });

  it('takes a script that only prints a word for no check', () => {
    const above = /^> (?:shop@\S* )?([\w:-]+)(?: \/repo\/shop)?\n> (.*)$/gm;
    const found = LIST.flatMap(({ name, truth, output }) =>
      [...output.matchAll(above)].flatMap(([, script = '', runs = '']) => {
        if (!/^echo [^;&|]*$/.test(runs)) return [];
        const own = Object.entries(truth).find(([check]) => check.endsWith(script))?.[1];
        return [[name, typeof truth === 'string' ? truth : own]];
      }),
    );
    const all = 'npm run lint && npm run typecheck && npm test';
    expect(found).toEqual([
      [all, 'none'],
      [`${all} (record 2)`, 'none'],
      ['npm test', 'none'],
      ['npm run lint', 'none'],
    ]);
  });

  it('takes no script without a header for passed because of what its first programs print', () => {
    // Nobody sees whether something without a word of its own stands behind them.
    const hidden = LIST.filter(({ command }) => /\.sh\b.*\|/.test(command));
    expect(hidden.map((one) => truthsOf(one))).toEqual([['unknown'], ['broke']]);
  });

  it('holds the line above a script where tail would have left it there', () => {
    const whole = LIST.filter(({ command, output }) => {
      const count = /^p?npm (?:test|run) [^;|]*\| tail -(\d+)$/.exec(command)?.[1];
      return output.split('\n').length - 1 < Number(count);
    });
    expect(whole.length).toBeGreaterThan(10);
    expect(whole.filter(({ output }) => !/^\n> /.test(output)).map(({ name }) => name)).toEqual([]);
  });

  it('holds no folder, address or key of a person, and neither do the records of files', () => {
    const personal = [
      /\/(?:Users|home|root|private|Volumes)\/[^\s"']*/,
      /\b[A-Z]:\\[^\s"']*/i,
      /(?<!\w)~\w+\/[^\s"']*/,
      // `shop@1.0.0` is a version, and nobody can have an address below `.invalid`.
      /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.(?!invalid)[a-z]{2,}/i,
      /\b(?:gh[a-z]_|github_pat_|npm_|sk-|xox[a-z]-|AKIA|eyJ)\w+/,
    ];
    const isIn = (text: string) => personal.flatMap((one) => one.exec(text)?.[0] ?? []);
    const made = [
      'cd C:\\Users\\anna.example\\shop && npm test',
      'Running in /Volumes/anna/shop',
      'cat ~anna/shop/notes.txt',
      'Running as anna.example@mail.example',
      'token ghp_madeup',
    ];
    expect(made.filter((text) => isIn(text).length !== 1)).toEqual([]);
    const files = readFileSync(new URL('./filesThatWent.txt', import.meta.url), 'utf8');
    const texts = [files, ...LIST.flatMap(({ command, output }) => [command, output])];
    expect(texts.flatMap(isIn)).toEqual([]);
  });
});
