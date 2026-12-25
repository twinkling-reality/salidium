import { basename } from 'node:path/posix';
import { copiedCommands, type Say } from '../../packages/core/src/facts/index.ts';
import type { After, Run, ShortRun } from '../../packages/protocol/src/index.ts';
import { changes } from './folderModel.ts';
import {
  BACK,
  branchIs,
  cameAfterAll,
  cameAfterLast,
  commitAt,
  countOf,
  type Fault,
  falseBadUnless,
  falseGoodUnless,
  folderOf,
  isAnswer,
  isAt,
  isCutOff,
  isLike,
  isSaidIn,
  LOOKED,
  lastCommit,
  lateInRow,
  linesOf,
  missingIn,
  namesFile,
  namesTheirs,
  needlessUnless,
  number,
  patternOf,
  playedAt,
  resultOf,
  runsWith,
  type Seen,
  saidOf,
  silentOn,
  standing,
  UNREAD,
  type Verdict,
  wholePath,
  writersIn,
  wrongUnless,
} from './pageJudge.ts';
import { NOT_KNOWN, type Ran, shortName } from './pageTruth.ts';
import { stepOf } from './record.ts';
import { CHECKS, CWD, FILES, output, PLACES, type Step } from './session.ts';

/*
 * Every sentence that `packages/core/src/facts/words.ts` can make, with what has to hold for it. The
 * name of a row is the name of its function there. In a form `@N` is a number, `@T` a time, `@W` a
 * word and `@X` any words. What stands in square brackets may be missing, and of words in curly ones
 * one stands there. A function that needs no row has the reason instead. What its words claim is
 * said once, here, and `pageJudge.ts` knows whether it holds.
 */

type Said = ReadonlyArray<string | undefined>;
type From<Name extends keyof Say> = Parameters<Say[Name]>;
type Form<Name extends keyof Say> = readonly [
  says: string,
  when: (seen: Seen, said: Said, ...from: From<Name>) => Verdict | readonly Verdict[],
];
type Rows = { readonly [Name in keyof Say]: string | ReadonlyArray<Form<Name>> };

/** The forms that a sentence had, and of these the ones that found something not to be true. */
export const REACHED = new Set<string>();
export const DOUBTED = new Set<string>();
const reached = (form: string, faults: readonly Verdict[]) => {
  REACHED.add(form);
  if (faults.some((one) => one)) DOUBTED.add(form);
};

const WAITS = 'counts a command that waits for the permission and did not run';

/* What stands beside a result, on the page as sentences of their own and in the list behind it. */

type Note = readonly [says: string, when: (seen: Seen, said: Said, ran: Ran) => Verdict];

/** No end of it is recorded. */
const isOpen = ({ truth }: Seen, { end }: Ran) =>
  end === 'open' || (end === 'stopped' && truth.session.program === 'codex');
const began = (seen: Seen, ran: Ran, clock: string | undefined) =>
  falseBadUnless(
    isOpen(seen, ran) && isAt(clock, ran.from),
    'says that a run has no end, and it has one',
  );
const cutOff = (ran: Ran, end: string) =>
  needlessUnless(ran.end === end, 'says that a run was cut off, and it was not');
const unknown = ({ truth }: Seen, ran: Ran) =>
  needlessUnless(
    truth.resultsOf(ran).includes(NOT_KNOWN),
    'says that no result is known, and the record shows one',
  );
/** The last check of a command that ran. Behind `&&` it is the one that failed. */
const lastOf = ({ truth }: Seen, ran: Ran) =>
  truth.runs.findLast(({ step }) => step === ran.step) ?? ran;

const AMONG: readonly Note[] = [
  [
    'One of these checks failed: @X. The record does not show which one.',
    (seen, [names = ''], ran) =>
      falseBadUnless(
        ran.code !== 0 && ran.isChained && names.includes(shortName(lastOf(seen, ran).check)),
        'names checks of which none failed',
      ),
  ],
  [
    'The command failed. The record does not show whether @X or another step of it failed.',
    (_, __, ran) =>
      ran.code === 0
        ? falseBadUnless(false, 'the command did not fail')
        : needlessUnless(
            !ran.isAlone,
            'names another step that may have failed, and there is none',
          ),
  ],
];
const SUM: readonly Note[] = [
  [
    'Combined numbers of {@N|several} runs.',
    () => wrongUnless(false, 'says that numbers are added up, and one run printed them'),
  ],
];
const PARTLY: readonly Note[] = [
  [
    'The command exceeded its time limit, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'hung'),
  ],
  [
    'The command was interrupted before it finished, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'stopped'),
  ],
  [
    'The recorded output is incomplete, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'hung'),
  ],
];
const PART: readonly Note[] = [
  [
    'This run covered only a part of the tests.',
    (_, __, ran) =>
      falseBadUnless(ran.check.scope === 'part', 'calls a run of all tests a part of them'),
  ],
];
const BROKE: readonly Note[] = [
  [
    'The command itself reported an error.',
    (_, __, ran) =>
      falseBadUnless(
        ran.code !== 0,
        ran.end === 'hung'
          ? 'says that the command reported an error, and a time limit ended it'
          : 'the command reported no error',
      ),
  ],
];
const CONFLICT: readonly Note[] = [
  [
    'The records of this run contradict each other.',
    () => needlessUnless(false, 'says that two records differ, and there is one'),
  ],
];
const PLACE: readonly Note[] = [
  [
    'Run in the folder “@X”.',
    (_, [name], ran) => wrongUnless(folderOf(ran) === `${CWD}/${name}`, 'names another folder'),
  ],
  [
    'Run in another folder, “@X”.',
    (_, [name], ran) =>
      wrongUnless(!!ran.in && basename(PLACES[ran.in]) === name, 'names another folder'),
  ],
  [
    'The folder in which it ran is not recorded.',
    () => needlessUnless(false, 'says that no folder is recorded, and the command names it'),
  ],
];
const WHY: readonly Note[] = [
  ['Running since @T.', (seen, [time], ran) => began(seen, ran, time)],
  ['Started @T. No completion is recorded.', (seen, [time], ran) => began(seen, ran, time)],
  ['No tests ran.', (_, __, ran) => falseBadUnless(ran.end === 'empty', 'tests ran')],
  [
    'The check did not start. Its script or program was not found.',
    (_, __, ran) => falseBadUnless(ran.end === 'absent', 'the check started'),
  ],
  [
    'A program that the command needs was not found. The result of the check is not known.',
    (_, __, ran) => falseBadUnless(ran.end === 'absent', 'the check started'),
  ],
  [
    'The output was not kept, because the command read a file that can hold credentials.',
    () => needlessUnless(false, 'the command read no such file'),
  ],
  [
    'The command exceeded its time limit.',
    (_, __, ran) =>
      falseBadUnless(ran.end === 'timeout' || ran.end === 'hung', 'it was within its limit'),
  ],
  [
    'The command was interrupted before it finished.',
    (_, __, ran) => falseBadUnless(ran.end === 'stopped', 'nobody stopped it'),
  ],
  [
    'Salidium could not determine the result of this run, @X @T.',
    (seen, [, time], ran) =>
      isAt(time, ran.to) ? unknown(seen, ran) : wrongUnless(false, 'names another time'),
  ],
  ['Salidium could not determine the result.', (seen, _, ran) => unknown(seen, ran)],
];
const LATER: readonly Note[] = [
  [
    'Files may have changed since.',
    (seen, _, ran) =>
      needlessUnless(
        writersIn(seen).some(({ step }) => step >= ran.step) ||
          seen.truth.steps
            .slice(ran.step)
            .some(({ done: { command = '' } }) =>
              Object.values(FILES).some((path) => namesFile(command, path)),
            ) ||
          seen.truth.theirs.some(({ at }) => at > ran.from),
        seen.truth.session.end === 'waiting'
          ? WAITS
          : 'nothing that can change files came after the run',
      ),
  ],
  [
    'A later run has no result.',
    ({ truth }, _, ran) =>
      falseBadUnless(
        truth.runs.some((one) => isAnswer(one, ran) && truth.resultsOf(one).includes(NOT_KNOWN)),
        'every later run has a result',
      ),
  ],
];
const NOTES = [AMONG, SUM, PARTLY, PART, BROKE, CONFLICT, PLACE, WHY, LATER].flat();

/** One sentence after another, each with a form of its own. */
function notesIn(
  seen: Seen,
  text: string,
  run: Pick<ShortRun, 'at'>,
  notes: readonly Note[] = NOTES,
): Verdict[] {
  const ran = seen.truth.ran(run);
  const found: Verdict[] = [];
  let rest = text;
  while (rest) {
    const [says, when] = notes.find(([says]) => patternOf(says, true).test(rest)) ?? [];
    const said = says && patternOf(says, true).exec(rest);
    if (!said || !when) return [...found, UNREAD];
    const isAsked = seen.truth.session.end === 'asks' && /^(?:Started|Running) /.test(says);
    const missing = isAsked ? 'the check waits for the permission' : 'the check did not run';
    const verdict = ran ? when(seen, said.slice(1), ran) : wrongUnless(false, missing);
    reached(`notes: ${says}`, [verdict]);
    found.push(verdict);
    rest = rest.slice(said[0].length);
  }
  return found;
}
const noted = (notes: readonly Note[]) => {
  const when = (seen: Seen, [text = '']: Said, run: ShortRun) => notesIn(seen, text, run, notes);
  return [['@X', when]] as const;
};

const RESULT = /^(?:(?:failed, )?\d+\u00a0\w+(?:, \d+\u00a0\w+)*|passed|failed|no result recorded)/;

/** A run in one line: its result, what limits it in brackets or behind it, and sentences. */
function lineOf(seen: Seen, text: string, run: ShortRun): Verdict[] {
  const [result = ''] = RESULT.exec(text) ?? [];
  if (!result) return notesIn(seen, text, run);
  let rest = text.slice(result.length);
  const found = [resultOf(seen, run, result), ...missingIn(seen, run, text)];
  const take = (pattern: RegExp, says: (words: string) => string) => {
    const [all = '', words = ''] = pattern.exec(rest) ?? [];
    if (all) found.push(...notesIn(seen, says(words), run));
    rest = rest.slice(all.length);
  };
  take(/^ \(([^)]*)\)/, (words) =>
    words
      .replace(/partial run(?:, )?/, 'This run covered only a part of the tests. ')
      .replace(/(\S+) runs combined/, 'Combined numbers of $1 runs.')
      .trim(),
  );
  take(/^ in a folder that is not recorded/, () => 'The folder in which it ran is not recorded.');
  take(/^ in ((?:the folder|another folder,) “[^”]*”)/, (words) => `Run in ${words}.`);
  take(/^, but the command reported an error/, () => 'The command itself reported an error.');
  if (rest) found.push(...(rest.startsWith('. ') ? notesIn(seen, rest.slice(2), run) : [UNREAD]));
  return found;
}

/** The numbers of a run as they stand on the page, with its notes below them. */
const RESULTS = [
  [
    '@X',
    (seen: Seen, [text = '']: Said, run: ShortRun): Verdict[] => {
      const own = seen.page.facts.runs.find((one) => one.at === run.at && one.check === run.check);
      if (RESULT.exec(text)?.[0] !== text) return [UNREAD];
      if (!own) return [resultOf(seen, run, text)];
      // The page shows the numbers of a run without an end, and beside its command this word.
      const isBeside = own.counts && !run.counts;
      return [
        isBeside && run.end === 'unknown' ? undefined : resultOf(seen, own, text),
        ...saidOf(seen, own).flatMap(({ notes, after }) => [
          ...missingIn(seen, own, [text, ...notes].join(' ')),
          ...silentOn(seen, own, isSaidIn(after)),
        ]),
      ];
    },
  ],
] as const;

/* What the agent is at. */

const isWaiting = ({ truth: { session } }: Seen) =>
  wrongUnless(session.end === 'waiting' || session.end === 'asks', 'nothing waits for the person');
const isWorking = ({ truth: { session } }: Seen) =>
  wrongUnless(session.end === 'working', 'the agent does not work');
const isOver = ({ truth: { session } }: Seen) =>
  wrongUnless(['failed', 'stopped', 'silent'].includes(session.end), 'the agent gave an answer');
const ENDED = [
  [
    'The agent stopped with an error[ @T].',
    ({ truth: { session } }: Seen) =>
      wrongUnless(session.end === 'failed', 'the agent did not end with an error'),
  ],
  [
    '{You stopped the agent|The agent was stopped}[ @T].',
    ({ truth: { session } }: Seen) => wrongUnless(session.end === 'stopped', 'nobody stopped it'),
  ],
  [
    'The last recorded activity was @T.',
    ({ truth }: Seen, [time]: Said) => wrongUnless(isAt(time, truth.last), 'names another time'),
  ],
] as const;

/** What was printed is the run's own, unless the words say that the command printed it. */
const isOwn = ({ truth }: Seen, [whose]: Said, run: Run) => {
  const ran = truth.ran(run);
  const own = ran && output(ran.check.kind, 'fail', ran.tests).text.trim();
  return wrongUnless(
    whose !== 'this run' || !!ran?.isAlone || own === run.printed?.text.trim(),
    'other steps printed it too',
  );
};

/** The lines end with the last one that this run printed. */
const endsWithResult = ({ truth }: Seen, _: Said, run: Run) => {
  const ran = truth.ran(run);
  const own = ran && output(ran.check.kind, 'fail', ran.tests).text.trim();
  return wrongUnless(
    !!own && !!run.printed?.text.trimEnd().endsWith(own.split('\n').at(-1) ?? own),
    'ends with what another step printed',
  );
};

/** The last plan of the agent. */
const hasPlan = ({ truth }: Seen, done: number, all: number) => {
  const last = truth.session.steps.findLast((step) => step.do === 'plan');
  const isIt = last?.do === 'plan' && last.done === done && last.all === all;
  return wrongUnless(isIt, 'the plan says something else');
};

const isNew = ({ truth }: Seen, path: string) =>
  wrongUnless(!truth.begin.files.has(wholePath(path)), 'calls a file new that was there');

/** An edit that found no such lines. */
const isInVain = (step: Step | undefined) => step?.do === 'edit' && step.fails === true;

/** The steps from which on a line about later commands counts: that of each run it is about. */
function stepsAfter(
  seen: Seen,
  isLater: boolean,
  name: 'perhaps' | 'wrote',
  list: readonly unknown[],
  since: string | undefined,
): number[] {
  if (!isLater) return [0];
  const isIt = ({ after, since: own }: { after: After; since?: string }) =>
    isLike(after[name], list) && own === since;
  return runsWith(seen, isIt).map(({ step }) => step);
}

/* The words by which a line names runs and their folders. */
const SINCE = '{after this run|after these @N runs|after the run @T}';
const OR_LATER = '{later|after these @N runs|after the run @T}';
const IN = '{in the folder of the session|in the folder “@X”|in another folder, “@X”}';

/* Why a function needs no row. */
const TIME = 'gives a time its form, and the rows of what stands beside it compare the time';
const SPEAKS = 'says who speaks and when, and nothing of checks or files';
const AGENT = 'is about the question to another agent';
const PRESS = 'answers a press in the interface';
const LIST = 'is about the list and not about a session';
const QUOTED = 'says how much of a quoted text is there';
const WRITTEN = 'is about the explanation that a model wrote';

export const ROWS: Rows = {
  clock: TIME,
  day: TIME,
  moment: TIME,
  shown: TIME,
  shownOver: TIME,
  shownAt: TIME,
  many: 'gives a number its form, and the rows of the sentences around it compare the number',

  asked: SPEAKS,
  added: SPEAKS,
  noRequest: SPEAKS,
  nth: SPEAKS,
  answered: SPEAKS,
  addedLater: SPEAKS,
  goesOn: SPEAKS,
  spoke: SPEAKS,
  above: SPEAKS,
  there: 'names the program in which the agent runs',
  recorded: 'names the first and the last entry of the record',
  agent: 'names the program and the model of the record',

  notAll: 'counts what is left out of a very long command that waits',
  waits: [['The agent has been waiting for your {permission|answer|input} since @T', isWaiting]],
  works: [['The agent is working.[ The last recorded activity was @T.]', isWorking]],
  silent: [['No answer is recorded.', isOver]],
  ended: ENDED,

  lastRun: [
    [
      '{Last run[ with a result]|Last {run|result} of each of these @N commands}',
      (seen, [n], { runs, more }) => [
        wrongUnless(number(n ?? '1') === runs.length + more, 'counts other checks than it lists'),
        ...runs.flatMap((run) => standing(seen, run)),
      ],
    ],
  ],
  result: RESULTS,
  results: RESULTS,
  among: noted(AMONG),
  sum: noted(SUM),
  partly: noted(PARTLY),
  part: noted(PART),
  broke: noted(BROKE),
  conflict: noted(CONFLICT),
  place: noted(PLACE),
  why: [['@X', (seen, [text = ''], _, run) => notesIn(seen, text, run, WHY)]],
  notes: [['@X', (seen, [text = ''], _, run) => notesIn(seen, text, run)]],
  ofAll: [
    [
      'These @N [passed ]runs covered only a part of the tests.',
      (seen, [n], runs) => [
        wrongUnless(number(n) === runs.length, 'counts other runs than it stands under'),
        ...runs.flatMap((run) => notesIn(seen, 'This run covered only a part of the tests.', run)),
      ],
    ],
    [
      `These @N [passed ]runs took place ${IN}.`,
      (seen, [n], runs) => [
        wrongUnless(number(n) === runs.length, 'counts other runs than it stands under'),
        ...runs.flatMap((run) => notesIn(seen, seen.say.place(run) ?? '', run)),
      ],
    ],
  ],
  whyShort: noted(WHY),
  brief: [['@X', (seen, [text = ''], run) => lineOf(seen, text, run)]],
  again: [
    [
      'The same check ran {once more|@N more times, most recently} @T. @X',
      (seen, [n = '1', time, why = ''], run) => {
        const { truth } = seen;
        const ran = truth.ran(run);
        const last = truth.runs.find(({ from, to }) => isAt(time, from) || isAt(time, to));
        if (!ran || !last) return wrongUnless(false, 'names a run that nobody made');
        const later = truth.runs.filter((one) => isAnswer(one, ran));
        return [
          wrongUnless(later.includes(last), 'names a run of another check'),
          wrongUnless(number(n) <= later.length, 'counts more runs than there were'),
          ...notesIn(seen, why, { at: last.to }, WHY),
        ];
      },
    ],
  ],
  reason: [
    [
      'from the output @T',
      ({ truth }, [time], run) =>
        wrongUnless(truth.stepAt(time) !== stepOf(run.step), 'names the step of the run itself'),
    ],
  ],
  output: [
    ['{Output|End of the output} of {@X}', isOwn],
    ['{Output|Last lines of the output} up to this result', endsWithResult],
  ],
  tried: [
    [
      'Temporary change @T in @X, reverted afterwards[. With “@X” instead of “@X”]: @X.',
      (seen, [, file = '', , , result = ''], { run }) => {
        const ran = seen.truth.ran(run);
        const changed = ran && [...seen.truth.others(ran)].find(([path]) => path.endsWith(file));
        return [
          wrongUnless(changed?.[1] === 'undone', 'the run did not see a change that is gone'),
          resultOf(seen, run, result),
        ];
      },
    ],
    [
      '@X ran @T while the changes were stashed (git stash): @X.',
      (seen, [, , result = ''], { run }) => {
        const { truth } = seen;
        const ran = truth.ran(run);
        // Of an entry that is still open the run saw the files as they are.
        const isAside = ran && (truth.asideOf(ran) === 'stash' || truth.end.asides.length > 0);
        return [
          wrongUnless(!!isAside, 'nothing was put aside when it ran'),
          resultOf(seen, run, result),
        ];
      },
    ],
  ],
  none: [
    [
      'A check is waiting for your permission. None has run yet.',
      ({ truth }) => [
        wrongUnless(truth.session.end === 'asks', 'no check waits'),
        falseBadUnless(truth.runs.length === 0, 'a check has run'),
      ],
    ],
    [
      'A check was not permitted. None has run.',
      ({ truth }) => falseBadUnless(truth.runs.length === 0, 'a check has run'),
    ],
    [
      'Salidium recognizes none of the recorded commands as a test or other check.',
      ({ truth }) => falseBadUnless(truth.runs.length === 0, 'a check has run'),
    ],
    [
      'No commands are recorded.',
      ({ truth }) =>
        wrongUnless(!truth.steps.some(({ done }) => done.command), 'a command has run'),
    ],
    [
      'No commands and no changes are recorded.',
      ({ truth }) =>
        wrongUnless(
          !truth.recorded.size && !truth.steps.some(({ done }) => done.command),
          'something is recorded',
        ),
    ],
  ],
  claim: [
    [
      'The agent reports passing tests: “@X” Salidium recognized no passing run in this session.',
      ({ truth }, [quote = '']) => [
        wrongUnless(
          truth.session.steps.some((step) => step.do === 'say' && step.text.includes(quote)),
          'the agent did not say it',
        ),
        wrongUnless(/test/.test(quote), 'takes words about a build for words about tests'),
        falseBadUnless(
          !truth.runs.some((ran) => ran.check.kind === 'test' && truth.shows(ran) === 'passed'),
          'tests passed',
        ),
      ],
    ],
  ],
  cutOff: 'counts commands of thousands of characters, which `pageOf.test.ts` has',
  started: [['@X', (seen, [text = ''], _, { at }) => notesIn(seen, text, { at }, WHY)]],
  andMore: 'counts what a list leaves out, and the list of a small session leaves nothing out',
  uncompared: 'counts later sessions, which only the daemon knows',

  since: [
    [
      'after these @N runs',
      ({ truth }, [n], runs) =>
        wrongUnless(
          number(n) === runs.filter((run) => truth.ran(run)).length,
          'counts other runs than it stands under',
        ),
    ],
    [
      'after the run @T',
      ({ truth }, [time], [run]) =>
        wrongUnless(isAt(time, run && truth.ran(run)?.to), 'names another time'),
    ],
  ],
  after: [
    [
      `Changed ${SINCE}`,
      (seen, _, after, since) =>
        cameAfterAll(
          seen,
          { after, since },
          after.changed.filter((one) => !one.gone),
        ),
    ],
  ],
  gone: [
    [
      `Deleted ${SINCE}`,
      (seen, _, after, since) =>
        cameAfterAll(
          seen,
          { after, since },
          after.changed.filter((one) => one.gone),
        ),
    ],
  ],
  document: 'is the word before the names of texts, and the row `after` compares which file is one',
  perhaps: [
    [
      'Referenced by {commands|a later command|a command {after these @N runs|after the run @T}}. Whether {it was|they were} changed is not recorded.',
      (seen, _, list, isLater, since) =>
        stepsAfter(seen, isLater, 'perhaps', list, since).flatMap((from) =>
          list.map((path) =>
            wrongUnless(
              seen.truth.steps
                .slice(from)
                .some(({ done: { command = '' } }) => namesFile(command, path)),
              'no command names the file',
            ),
          ),
        ),
    ],
  ],
  shared: [
    [
      `Changed [${OR_LATER}, ]while another command or session was also at work. Which of them changed {it|them} is not recorded.`,
      ({ truth }, _, list = []) =>
        list.map((path) =>
          needlessUnless(
            truth.line.some(
              ({ part }) =>
                part.do === 'check' &&
                part.whose === 'theirs' &&
                FILES[part.during ?? 'pay'] === wholePath(path),
            ),
            'nobody else was at work when the file changed',
          ),
        ),
    ],
  ],
  wrote: [
    [
      `{Executed ${OR_LATER} and may|May} have modified files.`,
      (seen, _, list, isLater, since) => {
        /** A command without an end may still write. */
        const goesOn = (step: number) =>
          seen.truth.runs.some((ran) => ran.step === step && isOpen(seen, ran));
        const writers = writersIn(seen).map(({ step }) => step);
        return stepsAfter(seen, isLater, 'wrote', list, since).flatMap((from) =>
          list.map((one) => {
            const step = stepOf(one.step);
            return one.step === 'waits'
              ? wrongUnless(false, WAITS)
              : wrongUnless(
                  writers.includes(step) && (step >= from || goesOn(step)),
                  'no command that can write files ran then',
                );
          }),
        );
      },
    ],
  ],
  other: [
    [
      `Changed ${OR_LATER} by {another session|@N other sessions} in this folder, most recently @T.`,
      (seen, [, , , time], list, _, __, since) => {
        const { theirs } = seen.truth;
        const runs = runsWith(seen, (one) => isLike(one.after.others, list) && one.since === since);
        const named = theirs.filter((one) => list.some(({ path }) => path === one.path));
        const last = named.map(({ at }) => at).sort();
        return [
          wrongUnless(isAt(time, last.at(-1)), 'names another time'),
          ...list.map(({ path, at }) =>
            wrongUnless(
              theirs.some((one) => one.path === path) && runs.every(({ from }) => from < at),
              'no other session changed the file then',
            ),
          ),
        ];
      },
    ],
  ],
  repeat: [
    [
      'Copy the [@N ][oldest ][entire ]command[s] to run {it|them|[@N of ]{these|the} @N [oldest ]checks} again',
      (seen, _, { checks, oldest, entire }) => {
        const { truth, page } = seen;
        const { runs } = page.facts;
        const { text = '' } = copiedCommands(seen.say, page.facts) ?? {};
        const isCopied = ({ rerun }: Run) => !rerun || text.includes(rerun.command);
        // Two of one command have one time.
        const inTime = truth.runs.flatMap((ran) => runs.filter((run) => truth.ran(run) === ran));
        const others = Object.values(CHECKS)
          .map(({ command }) => command)
          .filter((command) => truth.steps.some(({ done }) => done.command?.includes(command)))
          .sort((a, b) => b.length - a.length)
          .reduce((rest, command) => rest.replaceAll(command, ''), text)
          .replace(/cd \S+|> \/dev\/null 2>&1|--passWithNoTests|&&|[()\s]/g, '');
        return [
          wrongUnless(oldest || checks === runs.length, 'counts other checks than it stands under'),
          wrongUnless(inTime.slice(0, checks).every(isCopied), 'calls other checks the oldest'),
          wrongUnless(!others || !!entire, 'copies something beside the checks of this session'),
          // What this session changed after a run that is not among them.
          ...runs
            .filter((run) => !isCopied(run))
            .flatMap((run) =>
              silentOn(seen, run, (path) => !truth.wroteAfter(path, truth.ran(run)?.place ?? 0)),
            ),
        ];
      },
    ],
  ],
  held: [
    [
      'No later changes are recorded in this session.',
      (seen, _, after) =>
        runsWith(seen, (one) => isLike(one.after, after)).map(({ place }) =>
          falseGoodUnless(
            !changes(seen.truth.before(place).files, seen.truth.end.files).some(({ path }) =>
              path.startsWith(`${CWD}/`),
            ),
            'says that nothing changed later, and a file did',
          ),
        ),
    ],
  ],

  numbers: [
    [
      '{A number in a test file was|Numbers in test files were} changed',
      ({ truth }, _, { numbers }) =>
        numbers.flatMap(({ path: below, before, now }) => {
          const path = wholePath(below);
          const [own] = truth.written.get(path) ?? [];
          const begin = own ? truth.before(truth.line.indexOf(own)) : truth.begin;
          const [first, last] = [begin, truth.end].map(
            ({ files }) => files.get(path)?.split('\n')[1],
          );
          return [
            wrongUnless(
              first === before,
              'quotes a line as the old one that a command had changed before',
            ),
            wrongUnless(
              first !== last || truth.isSaved(path),
              `says that a number changed that is the old one: ${BACK[truth.wayBack(path)]}`,
            ),
            wrongUnless(
              first === last || last === now,
              'quotes a line as the present one that was changed again since',
            ),
          ];
        }),
    ],
  ],
  line: 'is the word before a quoted line, and the row `numbers` compares the lines',
  atLine: 'gives the place of quoted lines out of the record',
  files: [
    [
      '{@N file[s][, [@N ]new][, [@N ]deleted][, possibly @N more]|possibly @N file[s]}',
      (seen, [n], sum) => {
        const { files } = seen.page;
        const isHinted = sum.perhaps > 0 || (sum === files.sum && files.wrote.length > 0);
        return countOf(seen, number(n), sum, isHinted);
      },
    ],
  ],
  newOrGone: [
    ['new', (seen, _, { path }) => isNew(seen, path)],
    [
      'deleted',
      ({ truth }, _, { path }) =>
        falseBadUnless(
          !truth.end.files.has(wholePath(path)),
          `calls a file deleted that is there: ${BACK[truth.wayBack(wholePath(path))]}`,
        ),
    ],
  ],
  movedFrom: 'names the old path out of the record, and no step here moves a file',
  noFiles: [
    [
      'No file changes [in the project ]are recorded.',
      ({ truth }) =>
        falseGoodUnless(
          ![...truth.recorded].some(([path, steps]) => {
            const last = truth.written.get(path)?.at(-1);
            return last && steps.includes(last.step) && truth.linesOf(path).added > 0;
          }),
          'says that no change is recorded, and one is',
        ),
    ],
  ],
  lines: [
    ['[at least ][+@N][ ][−@N][ line[s]]', (seen, said, of) => linesOf(seen, said.map(number), of)],
  ],
  maybe: [
    [
      '[At least ]@N {command|step}[s] may have modified more files.',
      (seen, [n]) =>
        wrongUnless(
          number(n) <= writersIn(seen).length,
          seen.page.files.wrote.some(({ step }) => step === 'waits')
            ? WAITS
            : 'counts more commands than can write files',
        ),
    ],
  ],
  times: [
    [
      '{ran|used} @N times',
      (seen, [n], { what }) =>
        wrongUnless(
          number(n) <= writersIn(seen).filter(({ command }) => command.includes(what)).length,
          'counts more runs of the command than there were',
        ),
    ],
  ],
  branch: [['Branch @X.', ({ truth }, [name]) => branchIs(name, truth.end.branch)]],
  commits: [
    ['{Commit @W|A commit}, @T.', (seen, [sha, time]) => lastCommit(seen, 1, sha, time)],
    [
      '@N commits, the last[ @W], @T.',
      (seen, [n, sha, time]) => lastCommit(seen, number(n), sha, time),
    ],
    [
      'No commit is recorded in this session.',
      ({ truth }) => wrongUnless(truth.commits.length === 0, 'leaves out a commit'),
    ],
  ],
  commit: [['{Commit @W|A commit}, @T.', (seen, [, time]) => commitAt(seen, time)]],
  behind: [
    [
      '@N file[s] changed after {this|the last} commit.',
      ({ truth, page }, [n]) => {
        const last = truth.commits.at(-1);
        // About a commit that is none, the row `commits` speaks.
        if (!last || last.at !== page.facts.git.last?.at) return undefined;
        const since = truth.line[last.place]?.after.files;
        const later = [...truth.written].filter(([, by]) =>
          by.some((one) => truth.line.indexOf(one) > last.place),
        );
        const isBack = ([path]: (typeof later)[number]) =>
          since?.get(path) === truth.end.files.get(path);
        const back = later.find(isBack);
        const left = later.filter((one) => !isBack(one)).length;
        return [
          wrongUnless(
            number(n) <= later.length,
            namesTheirs(truth, ({ step }) => step > last.step)
              ? 'counts a change of another session'
              : 'counts more files than were changed',
          ),
          wrongUnless(
            number(n) <= left || !back,
            `counts a file that is as in the commit: ${BACK[truth.wayBack(back?.[0] ?? '')]}`,
          ),
          falseGoodUnless(
            number(n) >= left || page.files.wrote.length > 0 || page.files.perhaps.length > 0,
            'counts fewer files than were changed',
          ),
        ];
      },
    ],
  ],
  pushed: [
    [
      'Pushed @T.',
      ({ truth }, [time]) => {
        const { server, head } = truth.steps[truth.stepAt(time)]?.after ?? {};
        return falseGoodUnless(server === head, 'says pushed, and the server has no such commit');
      },
    ],
  ],
  hole: 'gives back the time in which the person paused Salidium',
  plan: [
    [
      'The agent marked @N of the @N steps in its plan as complete.[ Not marked: @X.]',
      (seen, [done, all]) => hasPlan(seen, number(done), number(all)),
    ],
    ['The agent marked the only step in its plan as complete.', (seen) => hasPlan(seen, 1, 1)],
    [
      'The agent did not mark the only step in its plan as complete.[ Not marked: @X.]',
      (seen) => hasPlan(seen, 0, 1),
    ],
  ],

  apart: AGENT,
  offer: AGENT,
  unseen: [
    [
      'It cannot see @N changed file[s] outside the project.',
      ({ truth }, [n]) =>
        wrongUnless(number(n) === truth.outside.length, 'counts other files outside the project'),
    ],
  ],
  busy: AGENT,
  stillLooking: AGENT,
  looking: AGENT,
  failure: AGENT,
  came: AGENT,
  limit: AGENT,
  prompt: AGENT,

  whole: QUOTED,
  older: QUOTED,
  answer: QUOTED,
  gap: QUOTED,
  left: QUOTED,
  printed: QUOTED,
  cutReport: QUOTED,
  withheld: 'says that words were not kept, and no step here reads a file with credentials',

  late: [
    [
      `Changed after the last [completed ]{run of @X|@X run}[ ${IN}]`,
      (seen, _, { late: check, lateWhere: where }) =>
        cameAfterLast(
          seen,
          { check, where },
          seen.page.files.list.filter((one) => one.late === check && isLike(one.lateWhere, where)),
        ),
    ],
  ],
  earlier: [
    [
      'Changed before that run',
      (seen, _, files) => {
        const early = files.filter((one) => !one.late).map(({ path }) => wholePath(path));
        return seen.page.facts.runs.flatMap((run) =>
          saidOf(seen, run).flatMap(({ after }) =>
            silentOn(seen, run, (path) => !early.includes(path) || isSaidIn(after)(path)),
          ),
        );
      },
    ],
  ],
  yours: 'says what the record says of the person, and no step here is an edit by hand',
  outside: [
    [
      '@N file[s] outside the project[, [@N of them ]in temporary folders]',
      ({ truth }, [n]) =>
        wrongUnless(number(n) === truth.outside.length, 'counts other files outside the project'),
    ],
  ],
  noLines: [
    ['New file', (seen, _, { path }) => isNew(seen, path)],
    [
      'New file. Its lines are in the original record.',
      (seen, _, { path }) => [
        isNew(seen, path),
        wrongUnless(
          !!seen.truth.written.get(wholePath(path))?.some(({ part }) => part.do === 'make'),
          'a command made it, and no record has its lines',
        ),
      ],
    ],
    [
      'changed lines not recorded',
      ({ truth }, _, { path: below }) => {
        const path = wholePath(below);
        const by = truth.written.get(path) ?? [];
        // A file that is made or deleted has no lines beside those that it had before.
        const isWhole = by.some((one) =>
          [truth.before(truth.line.indexOf(one)), one.after].some(({ files }) => !files.has(path)),
        );
        return needlessUnless(
          isWhole || by.some(({ step }) => !truth.recorded.get(path)?.includes(step)),
          'says that the changed lines are not recorded, and they are',
        );
      },
    ],
  ],
  lastOf: [
    [
      'The last of @N changes',
      ({ truth }, [n], { path }) =>
        wrongUnless(
          number(n) <= (truth.written.get(wholePath(path))?.length ?? 0),
          'counts more changes than there were',
        ),
    ],
  ],
  batch: 'counts the files that the interface puts together',
  way: [
    [
      '@N step[s], @T[ to @T]',
      ({ truth }, [n]) => {
        const isTool = (step: string) => ['edit', 'make', 'undo'].includes(step);
        const steps = truth.steps.reduce(
          (sum, { step, done }) => {
            const isStep = done.command !== undefined || isTool(step.do);
            return (
              sum + Number(isStep) + Number(step.do === 'check' && !!step.during && !step.whose)
            );
          },
          Number(truth.session.end === 'asks' || truth.session.end === 'waiting'),
        );
        return wrongUnless(number(n) === steps, 'counts other steps than there were');
      },
    ],
  ],
  noSteps: 'stands in the place of a list that is empty',
  whose: 'says who wrote the words of the steps',
  seen: [
    [
      '@N file[s]',
      ({ truth }, [n], { id }) => {
        const own = [...truth.written.values(), ...[...truth.recorded.values()]].filter((by) =>
          by.some((one) => (typeof one === 'number' ? one : one.step) === stepOf(id)),
        );
        return wrongUnless(number(n) <= own.length, 'counts more files than the step changed');
      },
    ],
    [
      'commit[ @W]',
      (seen, [sha = ''], { id }) => {
        const { text = '', code } = playedAt(seen, id)?.done ?? {};
        return falseGoodUnless(code === 0 && text.includes(sha), 'the step made no commit');
      },
    ],
    [
      'exit code @N',
      (seen, [code], { id }) => {
        const { step, done } = playedAt(seen, id) ?? {};
        const isCut = step?.do === 'check' && isCutOff(step.end);
        return wrongUnless(isCut || number(code) === done?.code, 'it ended with another code');
      },
    ],
  ],
  how: [
    [
      'failed',
      (seen, _, { id }) => {
        const { step, done } = playedAt(seen, id) ?? {};
        const isCut = step?.do === 'check' && isCutOff(step.end);
        return falseBadUnless(isCut || isInVain(step) || done?.code !== 0, 'the step worked');
      },
    ],
    [
      'not permitted',
      (seen, _, { id }) => {
        const step = playedAt(seen, id)?.step;
        return falseBadUnless(step?.do === 'check' && step.end === 'refused', 'it ran');
      },
    ],
    [
      'not applied',
      (seen, _, { id }) =>
        falseBadUnless(isInVain(playedAt(seen, id)?.step), 'the change was applied'),
    ],
    [
      '{running|no completion recorded}',
      (seen, _, { id, at }) => {
        const ran = seen.truth.ran({ step: id, at });
        return falseBadUnless(id === 'waits' || (!!ran && isOpen(seen, ran)), 'the step has ended');
      },
    ],
  ],
  helper: 'gives back what the agent calls its helper',
  noReport: 'says that the report of a helper is not there',
  explained: WRITTEN,
  writing: WRITTEN,
  dropped: WRITTEN,
  chosen: WRITTEN,
  help: 'explains the page',
  words: 'explains words of the answer',

  group: [
    ['Waiting for you', isWaiting],
    [
      'The answer contains a question',
      ({ truth }) => wrongUnless(truth.answer.asks !== undefined, 'it contains none'),
    ],
    ['No final answer recorded', isOver],
    [
      'A check failed',
      ({ truth, row: { run } }) => {
        const ran = run && truth.ran(run);
        const aside = ran && truth.asideOf(ran);
        return [
          falseBadUnless(
            !!ran && (truth.shows(ran) === 'failed' || ran.code !== 0),
            ran && isCutOff(ran.end)
              ? 'calls a check failed that was cut off'
              : 'calls a check failed, and none did',
          ),
          aside && falseBadUnless(false, `calls a check failed that ran on ${LOOKED[aside]}`),
        ];
      },
    ],
    [
      'Files changed after a check',
      (seen) => {
        const [first, ...others] = lateInRow(seen);
        // It names no file and no check, so it holds as soon as one file changed.
        const isAsSeen = (one: Verdict) => one?.group === 'falseBad';
        return isAsSeen(first) && others.every(isAsSeen) ? first : undefined;
      },
    ],
    ['Working', isWorking],
    ['Archived, nothing is deleted', () => wrongUnless(false, 'nobody put the session away')],
  ],
  needs: [['{Permission request|Question|Waiting for your input}:', isWaiting]],
  rowEnded: ENDED,
  changedAfter: [
    [
      `@X {changed|deleted|changed or deleted} after the last [completed ]{run of @X|@X run}[ ${IN}]`,
      lateInRow,
    ],
  ],
  latest: [
    [
      '@N requests, most recently:',
      ({ truth }, [n]) =>
        wrongUnless(
          number(n) === truth.session.steps.filter((step) => step.do === 'turn').length + 1,
          'counts other requests than there were',
        ),
    ],
  ],
  ends: [
    [
      'The answer ends with “@X”[ (@N point[s])]',
      ({ truth: { answer } }, [title, points]) =>
        wrongUnless(
          answer.ends?.title === title && answer.ends?.points === number(points),
          'the answer ends otherwise',
        ),
    ],
  ],
  open: [
    [
      'Another agent: “@X”[ {But it|It also} lists @N point[s].]',
      ({ page }, [first = '', points]) => {
        const { text = '' } = page.turns.at(-1)?.heard ?? {};
        return falseGoodUnless(
          text.startsWith(first) && text.split('\n- ').length - 1 === number(points),
          'the other agent said something else',
        );
      },
    ],
  ],
  marks: 'holds the pieces of the row `fact`',
  fact: [
    [
      '@X',
      (seen, [text = ''], row) => {
        const { truth, page } = seen;
        const { run, started, late } = row;
        // A reason alone does not say which check it is about, so its command stands before it.
        const [command = '', reason] = text.split(/: (.*)/);
        const isNamed = (whole: string) => whole.startsWith(command.replace(/…$/, ''));
        if (run)
          return [
            ...lineOf(seen, reason && isNamed(run.command) ? reason : text, run),
            ...standing(seen, run),
            ...silentOn(seen, run, () => late !== undefined || row.perhaps === true),
            falseGoodUnless(
              run.end === 'failed' ||
                !!run.broke ||
                !page.facts.runs.some((one) => one.end === 'failed' && !one.amongStep),
              'names a check that did not fail, and another one failed',
            ),
          ];
        if (started && reason && isNamed(started.label)) return notesIn(seen, reason, started, WHY);
        const outside = /^(.*) @N files? changed outside the project\.$/;
        const line = outside.exec(text.replace(/[\d,]+(?= files? changed outside)/, '@N'))?.[1];
        return [
          ...judge(seen, 'none', line ?? text, [page.facts]),
          wrongUnless(!line || row.outside === truth.outside.length, 'counts other files outside'),
        ];
      },
    ],
  ],
  blank: LIST,
  lost: LIST,
  noRow: LIST,
  newest: LIST,
  reading: LIST,
  found: LIST,
  searching: LIST,
  unsearched: LIST,

  asksNow: PRESS,
  offline: PRESS,
  restart: PRESS,
  deleted: PRESS,
  outdated: PRESS,
  putAway: PRESS,
  notCopied: PRESS,
  notDone: PRESS,

  copyFailed: [
    [
      'This {check|command} failed in @X[, on branch @W], @T:',
      ({ truth }, [place, branch, time], _, run) => {
        const ran = truth.ran(run);
        if (!ran) return undefined;
        const folder = folderOf(ran);
        const name = ran.in
          ? `the folder “${basename(PLACES[ran.in])}”, outside ${CWD}`
          : `the folder “${folder.slice(CWD.length + 1)}” of ${CWD}`;
        return [
          wrongUnless(place === (folder === CWD ? CWD : name), 'names another folder'),
          wrongUnless(isAt(time, ran.to), 'names another time'),
          branch ? branchIs(branch, truth.before(ran.place).branch) : undefined,
        ];
      },
    ],
  ],
  copyTest: [['Failed: @X', () => wrongUnless(false, 'no check here prints the name of a test')]],
  copyText: [
    ['{Output|End of the output} of {@X}[, as far as it was recorded]:', isOwn],
    [
      '{Output|Last lines of the output} up to this result[, as far as it was recorded]:',
      endsWithResult,
    ],
  ],
  forAgent: [
    [
      'An AI agent worked in @X[, {on|most recently on} branch @W[ at the end]]. Below {is|are} @X.',
      ({ truth }, [place, branch]) => [
        wrongUnless(place === CWD, 'names another folder'),
        branch ? branchIs(branch, truth.end.branch) : undefined,
      ],
    ],
  ],
};

/** What is not true of a sentence. The first form that fits decides. */
function judge<Name extends keyof Say>(
  seen: Seen,
  name: Name,
  text: string,
  from: From<Name>,
): Fault[] {
  const row: string | ReadonlyArray<Form<Name>> = ROWS[name];
  if (typeof row === 'string') return [];
  for (const [says, when] of row) {
    const said = patternOf(says).exec(text);
    if (!said) continue;
    const verdicts = [when(seen, said.slice(1), ...from)].flat();
    reached(`${name}: ${says}`, verdicts);
    return verdicts.flatMap((one) => one ?? []);
  }
  return [UNREAD];
}
export const faultsIn = (
  seen: Seen,
  { name, text, from }: { name: keyof Say; text: string; from: readonly unknown[] },
) => judge(seen, name, text, from as never);

/** The names of all forms, as `REACHED` has them. */
export const FORMS: readonly string[] = [
  ...Object.entries(ROWS).flatMap(([name, row]) =>
    typeof row === 'string' ? [] : row.map(([says]) => `${name}: ${says}`),
  ),
  ...NOTES.map(([says]) => `notes: ${says}`),
];

/** The forms that no page here has, and why. The units are those that repair faults in `KNOWN`. */
export const UNSAID: Readonly<Record<string, string>> = {
  'sum: @X': 'no judge adds up the numbers of several runs before T2b',
  'notes: Combined numbers of {@N|several} runs.': 'the same',
  'reason: from the output @T': 'no failed test has a name before T2d',
  'copyTest: Failed: @X': 'the same',
  'tried: @X ran @T while the changes were stashed (git stash): @X.':
    'no run stands apart before T3b',
  'tried: Temporary change @T in @X, reverted afterwards[. With “@X” instead of “@X”]: @X.':
    'no run stands apart before T3c',
  'held: No later changes are recorded in this session.': 'nobody fills it before T4',
  'conflict: @X': 'each run here has one record',
  'notes: The records of this run contradict each other.': 'the same',
  'notes: The command was interrupted before it finished, so these numbers may not be the final result.':
    'nothing that was stopped here had printed numbers',
  'notes: The recorded output is incomplete, so these numbers may not be the final result.':
    'no output here is cut',
  'notes: The folder in which it ran is not recorded.': 'every command here names its folder',
  'notes: The output was not kept, because the command read a file that can hold credentials.':
    'no step here reads such a file',
  'group: Archived, nothing is deleted': 'only a press of the person puts a session there',
};

/** The labels with a word about checks, files or commits. All others name a place or a press. */
export const LABELS_THAT_TELL: Readonly<Record<string, string>> = {
  files: 'stands over the list of files, and the rows `files` and `lines` compare what it holds',
  changed: 'is the word before the same numbers in a copy',
  copyFailure:
    'is a press below a run that failed, and the row `copyFailed` compares what it copies',
  allLines: 'is a press that shows more lines of the record',
  delete: 'is a press that deletes the session',
};
