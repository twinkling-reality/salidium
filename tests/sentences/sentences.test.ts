import { describe, expect, it } from 'vitest';
import { holdToCeilings, readCeilings } from '../../packages/core/src/testing/ceilings.ts';
import { find, kindOf, shrink } from './old/find.ts';
import { KNOWN } from './old/known.ts';
import { Reader } from './old/read.ts';
import {
  edit,
  describe as inWords,
  madeUp,
  make,
  remove,
  run,
  type Session,
  script,
  session,
  shared,
  words,
} from './old/session.ts';
import { SURFACES } from './old/surfaces.ts';
import { Truth } from './old/truth.ts';

/*
 * Reads every sentence that the old places of Salidium make about checks and changed files, for
 * sessions whose truth is known. `page.test.ts` does the same for the new page. All parts lie in
 * `old/`: `session.ts` makes the sessions, `truth.ts` knows what is true of them, `surfaces.ts`
 * collects the sentences in blocks that each go with one deletion, `statements.ts` says when each
 * sentence is true, and `ceilings.json` has how many of the sessions here show each false one that is
 * known. A new false sentence, one that shows more often and a sentence without a row all fail here.
 * One that shows less often fails until the lower number is written down:
 *
 *   LOWER=1 npx vitest run tests/sentences
 *
 * A longer run, from any seed, prints how many sessions show each false sentence, and fails only for
 * what no place is known to say:
 *
 *   SENTENCES=5000 SEED=1 npx vitest run tests/sentences --reporter=verbose
 */
const LONG = Number(process.env.SENTENCES ?? 0);
const SEED = Number(process.env.SEED ?? 0);
/** The tools for agents take longer than all other places, so few sessions ask them. */
const SLOW_EVERY = 10;
const CEILINGS = new URL('./old/ceilings.json', import.meta.url);
/** The name of a fault without the block that says it, and that block. */
const parts = (kind: string) => {
  const end = kind.indexOf(': ');
  return { block: kind.slice(0, end), fault: kind.slice(end + 2) };
};

interface Kind {
  sessions: number;
  groups: Set<string>;
  /** The smallest session that showed it, and whether its slow places were asked. */
  least: Session;
  slow: boolean;
}

describe('what Salidium says about a session is true', () => {
  const unread = new Set<string>();
  const kinds = new Map<string, Kind>();
  const groups = new Map<string, number>();
  const take = async (session: Session, slow: boolean) => {
    const found = await find(session, slow);
    for (const { where, line } of found.unread) unread.add(`${where}: ${line}`);
    for (const group of new Set(found.wrong.map((one) => one.group)))
      groups.set(group, (groups.get(group) ?? 0) + 1);
    for (const name of new Set(found.wrong.map(kindOf))) {
      const kind = kinds.get(name) ?? { sessions: 0, groups: new Set(), least: session, slow };
      kinds.set(name, kind);
      kind.sessions += 1;
      for (const one of found.wrong) if (kindOf(one) === name) kind.groups.add(one.group);
      if (session.steps.length < kind.least.steps.length)
        Object.assign(kind, { least: session, slow });
    }
  };
  /** In how many sessions each group and each kind showed. */
  const print = () => {
    console.log([...groups].map(([group, sessions]) => `${sessions} ${group}`).join('\n'));
    for (const [name, { sessions, groups, least }] of [...kinds].sort(
      ([, a], [, b]) => b.sessions - a.sessions,
    ))
      console.log(`${sessions} ${[...groups].join(', ')} | ${name}\n  ${inWords(least)}`);
  };

  it(
    'except the sentences that are known to be false',
    async () => {
      for (let i = 0; i < (LONG || 120); i += 1) await take(madeUp(SEED + i), i % SLOW_EVERY === 0);
      for (const { shown } of LONG ? [] : KNOWN) for (const one of shown) await take(one, true);
      if (LONG) print();

      expect([...unread], 'sentences without a row in statements.ts').toEqual([]);
      const ceilings = readCeilings(CEILINGS);
      const known = new Set([...ceilings.keys()].map((name) => parts(name).fault));
      const { above, below } = LONG
        ? { above: [...kinds.keys()].filter((name) => !known.has(parts(name).fault)), below: [] }
        : holdToCeilings(CEILINGS, new Map([...kinds].map(([name, one]) => [name, one.sessions])));
      // A block that was taken out shows nothing any more, and that is no repair.
      const repaired = below.filter((name) => Object.hasOwn(SURFACES, parts(name).block));
      const news: string[] = [];
      for (const name of above) {
        const { sessions, least, slow } = kinds.get(name) as Kind;
        const smallest = await shrink(least, name, slow);
        const said = (await find(smallest, slow)).wrong.find((one) => kindOf(one) === name);
        const more = `${sessions} sessions, and the ceiling is ${ceilings.get(name) ?? 0}`;
        news.push(
          `${name}\n  ${more}\n  ${inWords(smallest)}\n  ${said?.where}: ${said?.sentence}`,
        );
      }
      expect(news, 'false sentences that are new or show more often').toEqual([]);
      expect(repaired, 'shown less often: write the lower numbers down with LOWER=1').toEqual([]);
    },
    LONG ? 3_600_000 : 180_000,
  );
});

/* The test itself, against sessions and sentences that a person judged. */

describe('the truth of a session', () => {
  it.each<[about: string, of: Session, changed: string[], unchecked: string[], failing: string[]]>([
    ['a full pass after the edit', session(edit('pay'), run('test')), ['pay'], [], []],
    ['an edit after it', session(edit('pay'), run('test'), edit('pay')), ['pay'], ['pay'], []],
    ['an edit while it ran', session(run('test', 'pass', 'pay')), ['pay'], ['pay'], []],
    ['a pass of a part', session(edit('pay'), run('part')), ['pay'], ['pay'], []],
    ['a pass of lint', session(edit('pay'), run('lint')), ['pay'], ['pay'], []],
    [
      'a pass in another folder',
      session(edit('pay'), edit('rate'), run('testA')),
      ['pay', 'rate'],
      ['pay'],
      [],
    ],
    ['a document', session(edit('readme')), ['readme'], [], []],
    ['a failure that a part repeats', session(run('test', 'fail'), run('part')), [], [], ['test']],
    ['a failure that is gone', session(run('testA', 'fail'), run('test')), [], [], []],
    ['tests that failed in a script', session(run('script', 'fail'), run('test')), [], [], []],
    [
      'an error behind the tests of a script',
      session(run('script', 'odd'), run('test')),
      [],
      [],
      ['script'],
    ],
    [
      'a failure after the pass',
      session(edit('pay'), run('test'), run('test', 'fail'), run('types')),
      ['pay'],
      ['pay'],
      ['test'],
    ],
    ['a file made and removed', session(make('fresh'), remove('fresh')), [], [], []],
    ['a command that names the file', session(words('pay')), ['pay'], ['pay'], []],
    [
      'a file of another session',
      session(edit('pay'), shared('cart')),
      ['pay', 'cart'],
      ['pay'],
      [],
    ],
  ])('%s', (_, of, changed, unchecked, failing) => {
    const truth = new Truth(of);
    expect(truth.changed.map((file) => file.name)).toEqual(changed);
    expect(truth.unchecked.map((file) => file.name)).toEqual(unchecked);
    expect(truth.failures.map((one) => one.name)).toEqual(failing);
  });
});

describe('the reader', () => {
  // The first three were said until commit 9431544, the fourth until 9be34cf.
  it.each<[of: Session, says: string, why: string | undefined]>([
    [
      session(edit('pay'), run('test'), edit('readme')),
      'Verified after the final edit by 12/12 tests passed (vitest), covering all 2 modified files.',
      'a file is called checked that no check covers',
    ],
    [
      session(run('test'), edit('readme')),
      'Verified after the final edit by 11/11 tests passed (vitest), covering all 1 modified file.',
      'a file is called checked that no check covers',
    ],
    [
      session(edit('readme')),
      'The edited file was verified by passing checks after the last edit. README.md changed later.',
      'more checked files than there are',
    ],
    [
      session(edit('pay'), script('cart')),
      '1 file changed',
      'does not say that a command nobody can read may have changed files',
    ],
    [session(edit('pay'), script('cart')), 'At least 1 file changed', undefined],
    [
      session(edit('pay'), run('test')),
      'Verified after the final edit by 12/12 tests passed (vitest), covering all 1 modified file.',
      undefined,
    ],
    [session(run('test', 'fail')), '11/11 tests passed (vitest)', 'it did not pass'],
    [
      session(edit('pay'), run('test'), edit('readme')),
      'Verified after the last code change by 12/12 tests passed (vitest), covering 1 of 2 modified files. README.md changed later.',
      undefined,
    ],
    [
      session(words('readme'), run('test'), edit('pay'), run('types')),
      'Verified after the last code change by 12/12 tests passed (vitest), covering 1 of 2 modified files.',
      'a file changed later',
    ],
    [
      session(edit('pay'), run('test')),
      'No recorded check covers 1 edited file.',
      'more unchecked files than there are',
    ],
    [
      session(edit('pay'), run('test'), run('test', 'fail')),
      '1 test run failed earlier, and passed since.',
      'one fails still',
    ],
    [session(run('test', 'fail')), 'No other open point is recorded.', 'a check is failing'],
    [
      session(edit('pay'), run('test')),
      'A command may have changed cart.ts after a check that passed.',
      'no command that nobody can read ran after a check that passed',
    ],
  ])('%#', (of, says, why) => {
    const { false: wrong, unread } = new Reader(of).read(says);
    expect(unread).toEqual([]);
    if (why) expect(wrong.map((one) => one.why)).toContain(why);
    else expect(wrong).toEqual([]);
  });

  it('knows no sentence that nobody wrote a row for', () => {
    const says = 'Every changed file looks fine to me.';
    expect(new Reader(session()).read(says).unread).toEqual([says]);
  });
});
