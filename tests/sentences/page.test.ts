import { beforeAll, describe, expect, it } from 'vitest';
import { LABELS, rowOf, type Say, wordsIn } from '../../packages/core/src/facts/index.ts';
import { holdToCeilings, readCeilings } from '../../packages/core/src/testing/ceilings.ts';
import type { SessionPage } from '../../packages/protocol/src/index.ts';
import { describe as inWords } from './folderModel.ts';
import { madeUp, smallest } from './madeUp.ts';
import { isSame, number, standing, withOtherWords } from './pageJudge.ts';
import { KNOWN } from './pageKnown.ts';
import {
  DOUBTED,
  FORMS,
  faultsIn,
  formOf,
  LABELS_THAT_TELL,
  REACHED,
  ROWS,
  UNSAID,
} from './pageRows.ts';
import { type Judged, judged } from './pageSurface.ts';
import type { PageTruth, Way } from './pageTruth.ts';
import {
  ANSWERS,
  apply,
  bring,
  commit,
  copy,
  edit,
  FILES,
  type FileName,
  goTo,
  keep,
  make,
  pop,
  print,
  push,
  remove,
  removeWhen,
  restore,
  run,
  type Session,
  type Step,
  say,
  script,
  sed,
  serve,
  session,
  stash,
  theirs,
  together,
  turn,
  undo,
} from './session.ts';

/*
 * Reads every sentence of the page of a session, as the interface, the list, the terminal and the
 * tool for agents show it, for made-up sessions whose truth is known. `session.ts` has the steps of a
 * session and `madeUp.ts` puts them together, `folderModel.ts` knows the bytes of each file after each
 * step, `record.ts` writes down what a program records of it, `pageTruth.ts` says what is true,
 * `pageSurface.ts` collects the sentences, and `pageRows.ts` says when each of them is true.
 *
 * `pageKnown.ts` has what the page is known to say that is not so, and `pageCeilings.json` how many of
 * the sessions here show it. A new false sentence, one that shows more often, a sentence without a row
 * and a number that its row does not compare all fail here. One that shows less often fails until the
 * lower number is written down:
 *
 *   LOWER=1 npx vitest run tests/sentences/page.test.ts
 *
 * A longer run, from any seed, prints how many sessions show each false sentence, and fails only for
 * what is not known. Runs that the page takes for the last ones, and that saw other files than those
 * of the end, stand there as `takes a run on ... | lastRun`. Runs that it tells apart without a reason
 * stand there under `tried`:
 *
 *   SENTENCES=3000 SEED=1 npx vitest run tests/sentences/page.test.ts --reporter=verbose
 */
const LONG = Number(process.env.SENTENCES ?? 0);
const SEED = Number(process.env.SEED ?? 0);
const CEILINGS = new URL('./pageCeilings.json', import.meta.url);

const known = Object.entries(KNOWN).flatMap(([by, list]) =>
  Object.entries<Session>(list).map(([why, shown]) => [why, by, shown] as const),
);
const isKnown = (why: string) => known.some(([one]) => one === why);
/** The name of a kind is why a sentence is false, and which function of `words.ts` said it. */
const whyOf = (kind: string) => kind.slice(0, kind.lastIndexOf(' | '));

/** The two untrue things in finding 6 of the attack on the page, and what happened there. */
const FINDING_6: Readonly<Record<string, (truth: PageTruth) => boolean>> = {
  // A check failed, and it passed while the change was put aside.
  'leaves out a failure of the files as they are, for a run on files whose changes were put aside for a while':
    (truth) =>
      truth.runs.some(
        (later) =>
          truth.shows(later) === 'passed' &&
          truth.asideOf(later) === 'stash' &&
          truth.runs.some(
            (one) =>
              isSame(one, later) &&
              one.place < later.place &&
              truth.shows(one) === 'failed' &&
              truth.others(one).size === 0,
          ),
      ),
  // One command broke something, ran a check and repaired it.
  'calls a check failed that ran on a change that its own command took back': (truth) =>
    truth.runs.some((one) => truth.shows(one) === 'failed' && truth.asideOf(one) === 'tried'),
};

/** For forms that few made-up sessions have, so that no other choice of steps loses them. */
const RARE: readonly Session[] = [
  session(),
  { ...session(), end: 'asks' },
  { ...session(run('test', 'open')), end: 'working' },
  { ...session(serve), program: 'codex', end: 'working' },
  session(
    run('test', 'pass', {
      and: [
        { run: 'testA', end: 'hiddenPass' },
        { run: 'testB', end: 'pass' },
      ],
    }),
  ),
  { ...session(run('test', 'open')), program: 'codex', end: 'silent' },
  { ...session(run('test', 'open')), end: 'paused' },
  { ...session(serve), program: 'codex', end: 'paused' },
  session(run('test', 'refused')),
  session(run('test', 'absent')),
  session(run('build', 'absent')),
  session(run('test', 'hung')),
  session(together(sed('pay'), run('build', 'fail'))),
  { ...session(run('test', 'pass', { during: 'pay', whose: 'theirs' })), lists: true },
  {
    ...session(run('types'), edit('cart'), run('test', 'pass', { during: 'pay', whose: 'theirs' })),
    lists: true,
  },
  { ...session(script('fresh')), lists: true },
  // What the second script changed is as before, and the list of its command has the rest.
  {
    ...session(
      together(script('test'), restore('test')),
      turn,
      together(script('cart'), restore('cart'), sed('pay')),
    ),
    lists: true,
  },
  session(copy('copy'), run('test', 'pass', { in: 'copy' }), run('types', 'pass', { in: 'copy' })),
  session(run('part'), run('script')),
  session(run('test'), edit('pay'), remove('cart')),
  session(run('test'), edit('pay'), make('fresh'), stash('new'), edit('cart')),
  session(run('test'), edit('pay'), edit('cart'), restore('cart'), removeWhen('there', 'pay')),
  session(together(run('test', 'fail'), print)),
  session(together(print, run('test', 'fail'))),
  session(run('build', 'pass', { and: [{ run: 'test', end: 'hiddenFail' }] })),
  session(together(run('lint', 'fail'), print)),
  session(together(run('script'), print)),
  session(run('script', 'hiddenPass', { and: [{ run: 'test', end: 'pass' }] })),
  session(
    run('testB', 'fail', {
      and: [
        { run: 'build', end: 'pass' },
        { run: 'part', end: 'pass' },
      ],
    }),
  ),
  ...ANSWERS.filter(({ asks, ends }) => asks || ends).map(({ text }) => session(say(text))),
];

/* Sentences that a person judged. Many are none of the page, or not yet. */

const HELD = 'No later changes are recorded in this session.';
const NOT_HERE = 'The changed lines are not shown here.';
const failedWith = (passed: number) => `${passed}\u00a0passed, 1\u00a0failed`;
const tried = (time: string, passed: number, lines = '') =>
  `Temporary change at ${time} in src/pay.ts, reverted afterwards${lines}: ${failedWith(passed)}.`;
const aside = (time: string, passed: number) =>
  `vitest run ran at ${time} while the changes were stashed (git stash): ${failedWith(passed)}.`;
const onOther = (time: string, passed: number, on: string) =>
  `vitest run ran at ${time} while another branch or commit was checked out (${on}): ${failedWith(passed)}.`;
const [OLD, NEW] = ['“export const amount = 1;”', '“export const amount = 101;”'];
const CUT = 'says that a run was cut off, and it was not';
const PAUSED = 'says that recording was paused then, and it was not';
const firstRun = ({ facts }: SessionPage) => [facts.runs[0]];
const itsNotes = (page: SessionPage) => [page, page.facts.runs[0]];
const itsAfter = ({ facts }: SessionPage) => [facts.after[0]];
/** The run of the examples below, also where the page tells it apart by itself. */
const theRun = ({ facts }: SessionPage) => facts.runs[0] ?? facts.apart[0]?.run;
const asApart = (page: SessionPage) => [{ run: theRun(page) }];
/** The row of the list when no other run of the session is left. */
const rowApart = (page: SessionPage) => [
  { ...rowOf(page), run: undefined, apart: { run: theRun(page) } },
];
const firstFile = ({ files }: SessionPage) => [files.list[0]];
const failed = run('test', 'fail');
/** What no page here may say of a check that ran and passed, and why it is false there. */
const OF_NONE: Readonly<Record<string, string>> = {
  'Salidium could not separate the numbers of these 2 runs.':
    'counts other runs than the command had',
  'Salidium could not determine the result of this run, npx vitest run at 08:04.':
    'says that no result is known, and the record shows one',
  'Salidium could not determine the result.':
    'says that no result is known, and the record shows one',
  'The exit code of this check is not recorded, so these numbers may not be the final result.':
    'the record shows how the check ended',
  'No end of this command is recorded, so these numbers may not be the final result.': CUT,
  'No end of this command is recorded.': CUT,
  'The record does not show whether this check or another step of the command printed these numbers.':
    'no other step can have printed it',
  'The record does not show how the script ended after these results.':
    'it is no script, or the record shows how it ended',
  'The record does not show how the script ended after its tests.':
    'it is no script, or the record shows how it ended',
  'The script ended without an error. The record does not show what it checked.':
    'says that no result is known, and the record shows one',
  'The recorded output is incomplete. It does not show whether this check passed.':
    'the whole output is recorded',
  'The record does not show whether this check ran, so these numbers may belong to another step.':
    'the check ran',
  'The record does not show whether this check ran.': 'the check ran',
  'The check did not run, because an earlier step of the command failed.': 'the check ran',
  'The check did not start, because the address of its server was already in use.':
    'the check started',
};

const EXAMPLES: ReadonlyArray<
  readonly [
    of: Session,
    name: keyof Say,
    text: string,
    from: (page: SessionPage) => readonly unknown[],
    why?: string,
  ]
> = [
  [session(edit('pay'), run('test')), 'held', HELD, itsAfter],
  [
    session(edit('pay'), run('test'), edit('readme')),
    'held',
    HELD,
    itsAfter,
    'says that nothing changed later, and a file did',
  ],
  [session(together(sed('pay'), failed, undo('pay'))), 'tried', tried('08:04', 10), asApart],
  [session(edit('pay'), failed, restore('pay')), 'tried', tried('08:06', 11), asApart],
  // It stays true when the file changes once more.
  [
    session(together(sed('pay'), failed, undo('pay')), edit('pay')),
    'tried',
    tried('08:04', 10, `. With ${NEW} instead of ${OLD}`),
    asApart,
  ],
  [
    session(together(sed('pay'), failed, undo('pay'))),
    'tried',
    tried('08:04', 10, `. With ${OLD} instead of ${NEW}`),
    asApart,
    'quotes other lines than the run and the session have',
  ],
  [
    session(together(sed('pay'), failed, undo('pay'))),
    'tried',
    tried('08:05', 10),
    asApart,
    'names another time',
  ],
  [
    session(sed('pay'), failed),
    'tried',
    tried('08:06', 11),
    asApart,
    'the run did not see a change that is gone',
  ],
  [session(edit('pay'), stash(), failed, pop), 'tried', aside('08:08', 12), asApart],
  [session(edit('pay'), stash(), failed), 'tried', aside('08:08', 12), asApart],
  [session(goTo('next'), failed, goTo('main')), 'tried', onOther('08:07', 11, 'next'), asApart],
  [session(goTo('before'), failed, goTo('main')), 'tried', onOther('08:07', 11, 'HEAD~1'), asApart],
  [
    session(goTo('next'), failed, goTo('main')),
    'tried',
    onOther('08:07', 11, 'main'),
    asApart,
    'names another branch or commit than the one on which it ran',
  ],
  [
    session(goTo('next'), goTo('main'), failed),
    'tried',
    onOther('08:10', 12, 'main'),
    asApart,
    'it ran on the one that is checked out at the end',
  ],
  [session(edit('pay'), stash(), failed, pop, edit('pay')), 'fact', aside('08:08', 12), rowApart],
  [
    session(edit('pay'), stash(), failed, pop),
    'tried',
    aside('08:07', 12),
    asApart,
    'names another run',
  ],
  [
    session(edit('pay'), stash(), pop, failed),
    'tried',
    aside('08:10', 13),
    asApart,
    'nothing was put aside when it ran',
  ],
  [session(failed), 'result', failedWith(10), firstRun],
  [session(failed), 'result', failedWith(9), firstRun, 'gives other numbers than were printed'],
  [session(failed), 'result', '11\u00a0passed', firstRun, 'says passed of a run that failed'],
  [session(failed), 'result', 'It looks fine.', firstRun, 'no form has these words'],
  [
    session(run('test')),
    'sum',
    'Combined numbers of 2 runs.',
    firstRun,
    'says that numbers are added up, and one run printed them',
  ],
  [
    session(run('test')),
    'conflict',
    'The records of this run contradict each other.',
    firstRun,
    'says that two records differ, and there is one',
  ],
  [
    session(run('test')),
    'notes',
    'The command was interrupted, so these numbers may not be the final result.',
    itsNotes,
    CUT,
  ],
  [
    session(run('test')),
    'notes',
    'The recorded output is incomplete, so these numbers may not be the final result.',
    itsNotes,
    CUT,
  ],
  [
    session(run('test')),
    'notes',
    'The recorded output would not show an error outside these tests, such as a failed hook or a missed coverage limit.',
    itsNotes,
    'no check here stands before a filter',
  ],
  [
    session(run('test')),
    'notes',
    'An earlier run had 9 passed, 1 failed. It ran more tests than this one, so a failed test may be missing here.',
    itsNotes,
    'every run of a check here runs all of its tests',
  ],
  [
    session(run('test')),
    'notes',
    'The folder in which it ran is not recorded.',
    itsNotes,
    'says that no folder is recorded, and the command names it',
  ],
  [
    session(run('test')),
    'notes',
    'The output was not kept, because the command read a file that can hold credentials.',
    itsNotes,
    'the command read no such file',
  ],
  [
    { ...session(run('test', 'open')), program: 'codex', end: 'paused' },
    'notes',
    'Called at 08:03. Its result is not known: recording was paused at 08:06.',
    (page) => [page, page.facts.started[0]],
    PAUSED,
  ],
  [
    { ...session(run('test')), end: 'paused' },
    'how',
    'result not known, recording was paused at 08:06',
    ({ facts }) => [{ ...facts.runs[0], id: 'c0' }],
    'the step has ended',
  ],
  [
    session(run('test')),
    'ended',
    'The last recorded activity was at 08:05. Recording was paused at 08:06.',
    () => [],
    PAUSED,
  ],
  [
    session(run('test')),
    'rowEnded',
    'The last recorded activity was at 08:05. Recording was paused at 08:06.',
    () => [],
    PAUSED,
  ],
  [
    session(failed),
    'reason',
    'from the output 08:04',
    firstRun,
    'names the step of the run itself',
  ],
  [
    session(failed),
    'copyTest',
    'Failed: src/pay.test.ts',
    firstRun,
    'no check here prints the name of a test',
  ],
  [
    session(make('fresh'), run('test'), remove('fresh')),
    'earlier',
    'Changed before that run',
    () => [[{ path: 'src/fresh.ts' }]],
    'does not say that the run looked at a file that was deleted after it',
  ],
  [session(edit('pay')), 'newOrGone', 'new', firstFile, 'calls a file new that was there'],
  [session(edit('pay')), 'noLines', 'New file', firstFile, 'calls a file new that was there'],
  [
    session(edit('test')),
    'numbers',
    'Numbers in test files were changed',
    ({ facts }) => [facts],
    'counts other numbers',
  ],
  // As many as differ at the end, and yet not those of three changes.
  [
    session(sed('pay'), edit('rate'), edit('pay')),
    'lines',
    '+2 −2 lines in 3 changes',
    ({ files }) => [{ ...files.sum, least: undefined }],
    'does not say that the lines of a change are missing in the number',
  ],
  [
    session(edit('pay'), commit(), edit('pay')),
    'behind',
    '2 files changed after this commit.',
    ({ facts }) => [facts],
    'counts more files than were changed',
  ],
  [
    session(edit('pay'), script('pay')),
    'noFiles',
    'No file changes are recorded.',
    (page) => [page],
    'says that no change is recorded, and one is',
  ],
  [
    session(edit('pay')),
    'none',
    'No commands and no changes are recorded.',
    ({ facts }) => [facts],
    'something is recorded',
  ],
  [
    session(edit('pay'), commit()),
    'commits',
    'The record does not show whether the commit at 08:06 was made. Commit 1d25e66, 08:06.',
    (page) => [page],
    'says that a commit is not known, and every one here is recorded',
  ],
  [
    session(edit('pay'), commit(), push()),
    'pushed',
    'Pushed at 08:08, before this commit.',
    (page) => [page],
    'counts other commits behind a push than there are',
  ],
  [
    session(edit('pay'), commit(), push(), edit('pay'), commit()),
    'pushed',
    'Pushed at 08:08, before this commit.',
    (page) => [page],
    'says that a push took a commit with it, or that it took none, and that is not so',
  ],
  [
    session(edit('pay'), commit(), push()),
    'pushed',
    'The record does not show whether the push at 08:08 went through.',
    (page) => [page],
    'says that a push is not known, and every one here is recorded',
  ],
  [
    session(edit('pay'), edit('cart'), together(commit('pay'), commit('cart'))),
    'seen',
    '2 commits',
    () => [{ id: 'c2' }],
    'does not name the commits, and the record does',
  ],
  [
    { ...session(edit('pay')), end: 'stopped' },
    'ended',
    'You stopped the agent at 08:05. You took this request back.',
    () => [],
    'says that a request was taken back, and nobody did',
  ],
  [
    session(run('test', 'refused')),
    'none',
    'A check was blocked by a hook. None has run.',
    ({ facts }) => [facts],
    'no hook stopped it',
  ],
  [
    session(run('test', 'refused')),
    'how',
    'blocked by a hook',
    () => [{ id: 'c0' }],
    'no hook stopped it',
  ],
  [
    session(edit('pay')),
    'open',
    'Another agent: “I found nothing missing.” But it lists 2 points.',
    () => [],
    'the other agent said something else',
  ],
  [
    session(edit('pay')),
    'group',
    'Archived, nothing is deleted',
    () => ['away'],
    'nobody put the session away',
  ],
  [
    session(edit('pay'), edit('cart'), commit('pay')),
    'leftOut',
    'Changes to 2 files are in no recorded commit of this session: src/pay.ts and src/cart.ts.',
    ({ facts }) => [facts],
    'counts a file as left out of the commits that is in one',
  ],
  [
    session(edit('pay'), edit('cart'), edit('rate'), commit('pay')),
    'leftOut',
    'Changes to 1 file are in no recorded commit of this session: src/cart.ts.',
    ({ facts }) => [facts],
    'does not say that the commit leaves out a change',
  ],
  [
    session(edit('pay'), edit('pay')),
    'earlierLines',
    NOT_HERE,
    firstFile,
    'does not say that the list of files has the lines of the last change',
  ],
  [
    session(edit('pay'), remove('pay')),
    'earlierLines',
    `${NOT_HERE} Changed files has the lines of the last change to this file.`,
    firstFile,
    'sends to the list of files for lines that are not recorded',
  ],
  [
    session(edit('pay'), run('test')),
    'lostTests',
    'The test file pay.test.ts was deleted, and no check shows what it tested.',
    ({ facts }) => [facts.lostTests],
    'says other lost tests than its facts hold',
  ],
  ...Object.entries(OF_NONE).map(
    ([text, why]) => [session(run('test')), 'notes', text, itsNotes, why] as const,
  ),
];

/** The same sentence with another number, time or quoted name, once for each that it has. */
const exchanged = (text: string): string[] =>
  [...text.matchAll(/\d\d:\d\d|\d[\d,]*|“[^”]+”/g)].map(({ 0: said, index }) => {
    const more = said.includes(':') ? '23:59' : String(number(said) + 40);
    const other = said.startsWith('“') ? '“something else”' : more;
    return text.slice(0, index) + other + text.slice(index + said.length);
  });

describe('what the page of a session says is true', () => {
  const kinds = new Map<string, { sessions: number; least: Session }>();
  const groups = new Map<string, number>();
  const unread = new Set<string>();
  const strange = new Set<string>();
  const lost = new Set<string>();
  const parts = new Set<string>();
  const shapes = new Set<string>();
  /** Each number, time, name and choice of words in a form, and whether its row compares it. */
  const compared = new Map<string, boolean>();
  const rare: string[] = [];
  let said: ReadonlySet<string> = new Set();
  let answers: string[][] = [];

  const count = (of: Session, { seen, faults, strangers, misplaced }: Judged) => {
    for (const words of strangers) strange.add(words);
    for (const row of misplaced) lost.add(`${row}\n  ${inWords(of)}`);
    for (const { group, sentence } of faults)
      if (group === 'unread') unread.add(`${sentence.name}: ${sentence.text}`);
    for (const group of new Set(faults.map((one) => one.group)))
      groups.set(group, (groups.get(group) ?? 0) + 1);
    for (const kind of new Set(faults.map((one) => one.kind))) {
      const { sessions, least } = kinds.get(kind) ?? { sessions: 0, least: of };
      const isLess = of.steps.length < least.steps.length;
      kinds.set(kind, { sessions: sessions + 1, least: isLess ? of : least });
    }
    parts.add(of.program);
    for (const step of of.steps)
      for (const one of step.do === 'together' ? [step, ...step.steps] : [step]) parts.add(one.do);
    for (const [why, isThere] of Object.entries(FINDING_6))
      if (isThere(seen.truth)) shapes.add(why);
  };

  /** What a page says of one session is mostly not true of another, and each row has to see that. */
  const mistake = ({ seen, sentences }: Judged, truth: PageTruth) => {
    for (const sentence of sentences) faultsIn({ ...seen, truth }, sentence);
  };

  const compare = ({ seen, faults, sentences }: Judged) => {
    for (const sentence of sentences) {
      const { name, text } = sentence;
      const form = formOf(name, text);
      if (!form || faults.some((one) => one.sentence === sentence)) continue;
      // Where the form has no words of its own, those of the sentence say which one it is.
      const words = form === '@X' ? text.replace(/\d\d:\d\d|\d[\d,]*|“[^”]+”/g, '@') : form;
      const others = [
        ...exchanged(text).map((other, i) => [`${words} (${i + 1})`, other] as const),
        ...withOtherWords(form, text),
      ];
      for (const [place, other] of others) {
        const key = `${name}: ${place}`;
        if (!compared.get(key))
          compared.set(key, faultsIn(seen, { ...sentence, text: other }).length > 0);
      }
    }
  };

  beforeAll(
    () => {
      let last: Judged | undefined;
      for (let i = 0; i < (LONG || 500); i += 1) {
        const made = madeUp(SEED + i);
        const found = judged(made);
        count(made, found);
        compare(found);
        if (last) mistake(last, found.seen.truth);
        last = found;
      }
      const { truth } = judged(session()).seen;
      for (const one of RARE) {
        const found = judged(one);
        rare.push(...found.faults.map(({ why }) => why));
        compare(found);
        mistake(found, truth);
      }
      said = new Set(REACHED);
      answers = EXAMPLES.map(([of, name, text, from]) => {
        const { seen } = judged(of);
        const whys = faultsIn(seen, { name, text, from: from(seen.page) }).map((one) => one.why);
        return [...new Set(whys)];
      });
      if (!LONG) return;
      console.log([...groups].map(([group, sessions]) => `${sessions} ${group}`).join('\n'));
      for (const [kind, { sessions, least }] of [...kinds].sort(
        ([, a], [, b]) => b.sessions - a.sessions,
      ))
        console.log(`${sessions} ${kind}\n  ${inWords(least)}`);
    },
    LONG ? 3_600_000 : 120_000,
  );

  it('except the sentences that are known to be false', () => {
    const counts = new Map([...kinds].map(([kind, { sessions }]) => [kind, sessions]));
    const { above, below } = LONG
      ? { above: [...kinds.keys()].filter((kind) => !isKnown(whyOf(kind))), below: [] }
      : holdToCeilings(CEILINGS, counts);
    const ceilings = readCeilings(CEILINGS);
    const news = above.map((kind) => {
      const { sessions, least } = kinds.get(kind) as { sessions: number; least: Session };
      const falseIn = (one: Session) => judged(one).faults.find((fault) => fault.kind === kind);
      const small = smallest(least, (one) => falseIn(one) !== undefined);
      const more = `${sessions} sessions, and the ceiling is ${ceilings.get(kind) ?? 0}`;
      return `${kind}\n  ${more}\n  ${inWords(small)}\n  ${falseIn(small)?.sentence.text}`;
    });
    expect(news, 'false sentences that are new or show more often').toEqual([]);
    expect(below, 'shown less often: write the lower numbers down with LOWER=1').toEqual([]);
    const unnamed = [...[...ceilings.keys()].map(whyOf), ...rare].filter((why) => !isKnown(why));
    expect(unnamed, 'no line in pageKnown.ts says what repairs them').toEqual([]);
  });

  it.each(known)('and it still %s (%s)', (why, _, shown) => {
    const whys = judged(shown).faults.map((one) => one.why);
    expect(whys, 'repaired: take its line out of pageKnown.ts').toContain(why);
    expect(whys.filter((one) => !isKnown(one))).toEqual([]);
  });

  it('and each sentence has a row that knows its words', () => {
    expect(Object.keys(ROWS).sort()).toEqual(Object.keys(wordsIn('UTC')).sort());
    expect([...unread]).toEqual([]);
    const tells = Object.entries(LABELS).filter(([, text]) =>
      /\b(?:chang|check|commit|delet|fail|new\b|pass|push|result|test|verif)/i.test(text),
    );
    expect(tells.map(([name]) => name).sort()).toEqual(Object.keys(LABELS_THAT_TELL).sort());
  });

  it('and its row compares each number, time, quoted name and choice of words in it', () => {
    expect([...compared].filter(([, isIt]) => !isIt).map(([place]) => place)).toEqual([]);
  });

  it('and nothing else stands in the terminal, in the answer for agents and in the copies', () => {
    expect([...strange]).toEqual([]);
    expect([...lost]).toEqual([]);
  });

  it('and the sessions here have every sentence, program and step', () => {
    const missing = FORMS.filter((form) => !said.has(form));
    expect(LONG ? [] : missing.sort()).toEqual(LONG ? [] : Object.keys(UNSAID).sort());
    const steps: ReadonlyArray<Session['program'] | Step['do']> = [
      ...(['claude-code', 'codex', 'opencode'] as const),
      ...(['edit', 'make', 'remove', 'sed', 'script', 'undo', 'keep', 'bring', 'theirs'] as const),
      ...(['stash', 'unstash', 'switch', 'restore', 'commit', 'push', 'copy', 'print'] as const),
      ...(['check', 'serve', 'together', 'plan', 'turn', 'say'] as const),
    ];
    expect([...parts].sort()).toEqual([...steps].sort());
  });

  it('and the made-up sessions have both things of finding 6', () => {
    expect([...shapes].sort()).toEqual(Object.keys(FINDING_6).sort());
    // As long as they are known to be false, these sessions show it too.
    expect([...kinds.keys()].map(whyOf)).toEqual(
      expect.arrayContaining(Object.keys(FINDING_6).filter(isKnown)),
    );
  });

  it('and each row can find a sentence to be false', () => {
    expect(answers).toEqual(EXAMPLES.map(([, , , , why]) => (why ? [why] : [])));
    expect(FORMS.filter((form) => !DOUBTED.has(form))).toEqual([]);
  });
});

const listed = (...steps: Step[]): Session => ({ ...session(...steps), lists: true });

describe('what a page may say of a run', () => {
  it.each<[about: string, last: Step[], isMissing: boolean]>([
    ['one after a change', [edit('pay'), run('test')], true],
    ['one after a stash came back', [edit('pay'), stash(), apply, run('test')], true],
    ['one beside a stash', [edit('pay'), stash(), run('test'), pop, edit('pay')], false],
    ['one on another commit', [goTo('before'), run('test'), goTo('main'), edit('cart')], false],
    ['a trial', [together(sed('pay'), run('test'), undo('pay')), edit('pay')], false],
  ])('it has to show %s, unless it may tell it apart', (_, last, isMissing) => {
    const { seen } = judged(session(run('test'), ...last));
    const { page, truth } = seen;
    const [shown] = page.facts.runs;
    const [first] = truth.runs;
    if (!shown || !first) throw new Error('no run');
    // The page without its last run, so that the one before stands in its place.
    const before = { ...shown, step: `c${first.step}`, at: first.to };
    const facts = { ...page.facts, runs: [before] };
    const isNamed = () => false;
    const at = { ...seen, page: { ...page, facts } };
    const found = standing(at, before, { saysLater: false, isNamed });
    expect(found.some((one) => one?.why === 'leaves out a later run of the same check')).toBe(
      isMissing,
    );
  });

  it('it may show one on a change that is gone, when it says that this file changed since', () => {
    const whys = judged(session(edit('pay'), run('test'), undo('pay'))).faults.map(
      ({ why }) => why,
    );
    expect(whys).toEqual(['counts a file that is as before']);
  });

  const names = new Map<string, string>(Object.entries(FILES).map(([name, path]) => [path, name]));
  it.each<[about: string, of: Session, others: { [name in FileName]?: Way }, aside?: Way]>([
    ['on the last change', session(edit('pay'), run('test')), {}],
    ['before an edit', session(run('test'), edit('pay')), { pay: 'later' }],
    ['while a file was edited', session(run('test', 'pass', { during: 'pay' })), { pay: 'later' }],
    ['before another session edited', session(run('test'), theirs('pay')), { pay: 'later' }],
    ['before an edit elsewhere', session(run('testA'), edit('pay'), edit('readme')), {}],
    [
      'with a file that is gone',
      session(make('fresh'), run('test'), remove('fresh')),
      { fresh: 'deleted' },
    ],
    [
      'on a change that was taken back',
      session(edit('pay'), run('test'), undo('pay')),
      { pay: 'undone' },
      'undone',
    ],
    [
      'on a change that Git took back',
      session(edit('pay'), run('test'), restore('pay')),
      { pay: 'restored' },
      'restored',
    ],
    [
      'on a change that its command took back with a copy',
      session(together(keep('pay'), sed('pay'), run('test'), bring('pay'))),
      { pay: 'tried' },
      'tried',
    ],
    [
      'on a change that its command took back with the words turned round',
      session(together(sed('pay'), run('test'), undo('pay'))),
      { pay: 'undone' },
      'undone',
    ],
    [
      'the same with a list that does not name the file',
      listed(together(sed('pay'), run('test'), undo('pay'), sed('cart'))),
      { pay: 'tried', cart: 'later' },
      'tried',
    ],
    [
      'on a change that Git took back in its command, with such a list',
      listed(together(sed('pay'), run('test'), restore('pay'), sed('cart'))),
      { pay: 'restored', cart: 'later' },
      'restored',
    ],
    [
      'the same when an earlier list names the file',
      listed(sed('pay'), commit(), together(sed('pay'), run('test'), restore('pay'), sed('cart'))),
      { pay: 'tried', cart: 'later' },
      'tried',
    ],
    [
      'without the changes, which came back',
      session(edit('pay'), stash(), run('test'), pop),
      { pay: 'stash' },
      'stash',
    ],
    [
      'without the change of one file, which came back',
      session(edit('pay'), edit('cart'), stash('pay'), run('test'), pop),
      { pay: 'alone' },
      'alone',
    ],
    ['before the changes went', session(edit('pay'), run('test'), stash()), { pay: 'aside' }],
    ['after the changes went', session(edit('pay'), stash(), run('test')), {}],
    [
      'on another commit',
      session(goTo('before'), run('part'), goTo('main')),
      { cart: 'commit' },
      'commit',
    ],
    [
      'in a copy with the same files',
      session(copy('copy'), run('test', 'pass', { in: 'copy' })),
      {},
    ],
    [
      'in a copy in which one was broken',
      session(copy('copy', 'pay'), run('test', 'pass', { in: 'copy' })),
      { pay: 'broken' },
      'broken',
    ],
    [
      'in a copy without the last change',
      session(copy('copy'), edit('pay'), run('test', 'pass', { in: 'copy' })),
      { pay: 'copy' },
      'copy',
    ],
    [
      'in a working tree without the last change',
      session(edit('pay'), copy('tree'), run('test', 'pass', { in: 'tree' })),
      { pay: 'tree' },
      'tree',
    ],
  ])('it ran %s', (_, of, others, aside) => {
    const { truth } = judged(of).seen;
    const [ran] = truth.runs;
    if (!ran) throw new Error('no run');
    const seen = [...truth.others(ran)].map(([path, way]) => [names.get(path), way]);
    expect(Object.fromEntries(seen)).toEqual(others);
    expect(truth.asideOf(ran)).toBe(aside);
  });
});
