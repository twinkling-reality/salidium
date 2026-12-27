import { basename } from 'node:path/posix';
import { copiedCommands, type Say } from '../../packages/core/src/facts/index.ts';
import type {
  After,
  ChangedFile,
  Facts,
  Run,
  ShortRun,
  WayStep,
} from '../../packages/protocol/src/index.ts';
import { changes, type Files, history, isFinished, type Played } from './folderModel.ts';
import {
  allStand,
  areOpenTold,
  branchIs,
  cameAfterAll,
  cameAfterLast,
  changedSince,
  changesOf,
  commitAt,
  countAndNames,
  countOf,
  doneIn,
  type Fault,
  falseBadUnless,
  falseGoodUnless,
  filesInRow,
  folderOf,
  inBrief,
  isAnswer,
  isAt,
  isCutOff,
  isLike,
  isOpen,
  isPutBack,
  knowsFolder,
  LAST_RUN,
  LOOKED,
  lastCommit,
  lastElsewhere,
  lateInRow,
  leftOutOf,
  linesOf,
  listedIn,
  mayBeGone,
  missingIn,
  moreIn,
  NO_FOLDER,
  NOT_LAST,
  namesFile,
  namesRuns,
  needlessUnless,
  number,
  patternOf,
  playedAt,
  recordedIn,
  resultOf,
  runsWith,
  type Said,
  type Seen,
  saidOf,
  savedIn,
  silentOn,
  standing,
  standsFor,
  stepsOn,
  thereAgain,
  UNREAD,
  unseenIn,
  type Verdict,
  wasElsewhere,
  wholePath,
  writersIn,
  wrongUnless,
} from './pageJudge.ts';
import { NOT_KNOWN, type Ran, shortName } from './pageTruth.ts';
import { meanwhile, planned, stepOf } from './record.ts';
import { CHECKS, CWD, FILES, output, PLACES, SERVER, type Step } from './session.ts';

/*
 * Every sentence that `packages/core/src/facts/words.ts` can make, with what has to hold for it. The
 * name of a row is the name of its function there. In a form `@N` is a number, `@T` a time, `@W` a
 * word and `@X` any words. What stands in square brackets may be missing. Of the words between `<` and
 * `>` one stands there, and which of them it is says something: the row gets it, as it gets what stands
 * at the signs. In curly brackets stands what grammar alone decides, and no row looks at it. A
 * function that needs no row has the reason instead. What its words claim is said once, here, and
 * `pageJudge.ts` knows whether it holds.
 */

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
const ONE_BRANCH = 'names one branch as if all was done on it';
const MORE_OUTSIDE = 'counts more files outside the project than the commands changed';
const NO_HOOK = 'no hook stopped it';
const isPaused = ({ truth }: Seen, time: string | undefined) =>
  wrongUnless(
    !!truth.paused && isAt(time, truth.paused),
    'says that recording was paused then, and it was not',
  );

/** The commits in the project stand behind those in the other one. */
const moreCommits = (seen: Seen, rest: string | undefined): Verdict[] =>
  rest
    ? faultsIn(seen, { name: 'commits', text: rest, from: [seen.page] })
    : [wrongUnless(seen.truth.commits.length === 0, 'leaves out a commit')];

/** Whether those in the other project stand before the last one in this one. */
const tellsElsewhere = ({ truth, page, say }: Seen) =>
  wrongUnless(
    truth.elsewhere.length === 0 || / in (?:another|other) folders?,/.test(say.commits(page) ?? ''),
    'leaves out a commit',
  );

/* What stands beside a result, on the page as sentences of their own and in the list behind it. */

type Note = readonly [says: string, when: (seen: Seen, said: Said, ran: Ran) => Verdict];

/** A check without an end. Of one that the record only has as a call nobody knows that it began. */
const began = (seen: Seen, ran: Ran, what: string | undefined, clock: string | undefined) =>
  falseBadUnless(
    isOpen(ran) && isAt(clock, ran.from),
    'says that a run has no end, and it has one',
  ) ?? knowsBegin(seen, ran.step, what);
const knowsBegin = ({ truth }: Seen, step: number, what = '') =>
  wrongUnless(
    /^(?:running|started)$/i.test(what) === truth.hasBegun(step),
    truth.hasBegun(step)
      ? 'does not say that it began, and the record shows it'
      : 'says that it began, and the record has only the call',
  );
/**
 * What has no end yet goes on as long as the agent works. Later nobody knows it. Claude Code lets a
 * check run on beside later requests. The others left it behind, and only its end is not recorded.
 */
const goesOn = ({ truth: { session } }: Seen, says: boolean, ran?: Ran) => {
  const isLeft =
    !!ran &&
    session.program !== 'claude-code' &&
    session.steps.slice(ran.step + 1).some((one) => one.do === 'turn');
  return wrongUnless(
    (session.end === 'working' && !isLeft) === says,
    !says
      ? 'does not say that it goes on'
      : isLeft
        ? 'says that it goes on, and the agent went on without it'
        : 'says that it goes on, and the agent does not work',
  );
};
/** Codex has the same words for a command that was not permitted. Only a hook tells that it began. */
const mayBeRefused = ({ truth }: Seen, { step, end }: Pick<Ran, 'step' | 'end'>) =>
  end === 'stopped' && truth.session.program === 'codex' && !truth.hasBegun(step);
/** Behind one whose output is thrown away stands another step, and the code is of that. */
const hasOwnCode = ({ isLast, isChained, end }: Ran) =>
  isLast && (isChained || !end.startsWith('hidden'));
/**
 * Whether a call was perhaps never a run: nobody permitted it, its program was not there, it did not
 * get its turn, or nothing tells that it began. A script whose program is not there did begin.
 */
const wasOnlyCalled = (seen: Seen, ran: Ran) =>
  ran.end === 'unrun' ||
  (isOpen(ran) && !seen.truth.hasBegun(ran.step)) ||
  (ran.end === 'absent' && hasOwnCode(ran) && !/^(?:npm run|sh) /.test(ran.check.command)) ||
  mayBeRefused(seen, ran);
const wasStopped = (seen: Seen, ran: Pick<Ran, 'step' | 'end'>, isSure: boolean) =>
  falseBadUnless(ran.end === 'stopped', 'nobody stopped it') ??
  wrongUnless(
    mayBeRefused(seen, ran) !== isSure,
    isSure
      ? 'does not say that it may not have been permitted'
      : 'says that it may not have been permitted, and the record shows that it began',
  );
const cutOff = (ran: Ran, end: string) =>
  needlessUnless(ran.end === end, 'says that a run was cut off, and it was not');
const unknown = ({ truth }: Seen, ran: Ran) =>
  needlessUnless(
    truth.resultsOf(ran).includes(NOT_KNOWN),
    'says that no result is known, and the record shows one',
  );
/**
 * Whether a later run of the same check came to no result: surely, or as far as one can see. One
 * that did not get its turn has none either, and nobody has to say so.
 */
const hasLater = (
  { truth }: Seen,
  runs: readonly Ran[],
  isSure: boolean,
  listed: readonly Ran[] = [],
) =>
  (isSure ? truth.runs : truth.checks).some((one) => {
    const results = truth.resultsOf(one);
    const isIt = isSure ? results[0] === NOT_KNOWN : results.includes(NOT_KNOWN);
    const isListed = listed.some((last) => last === one || standsFor(last, one));
    return isIt && !isListed && runs.some((ran) => isAnswer(one, ran));
  });
/** The title over the runs of a page. */
function areLast(seen: Seen, what: string | undefined, n: number, facts: Facts) {
  const { truth, page, say } = seen;
  const { runs, more, started } = facts;
  const shown = say.shown(page);
  // One that stands in the same list, or before one that does, takes the last word from no other.
  const listed = listedIn(truth, runs);
  const some = (isSure: boolean) =>
    runs.some((run) => hasLater(seen, listedIn(truth, [run]), isSure, isSure ? listed : []));
  const isNamed = (run: Run) => (path: string) =>
    saidOf(seen, run).every((reader) => reader.isNamed(path));
  return [
    wrongUnless(
      n === runs.length + moreIn(say.andMore(more, 'check')),
      'counts other checks than it lists',
    ),
    what === 'run'
      ? falseGoodUnless(!some(true), NOT_LAST)
      : needlessUnless(some(false), 'says that a later run has no result, and none is there'),
    allStand(seen, runs, more),
    areOpenTold(seen, [
      say.works(page),
      ...started.map((one) => say.started(page, one)),
      ...runs.flatMap((run) => [...say.notes(page, run), say.again(run, shown)]),
    ]),
    ...runs.flatMap((run) =>
      standing(seen, run, { saysLater: !!say.again(run, shown), isNamed: isNamed(run) }),
    ),
  ];
}
/** The last check of a command that ran. Behind `&&` it is the one that failed. */
const lastOf = ({ truth }: Seen, ran: Ran) =>
  truth.runs.findLast(({ step }) => step === ran.step) ?? ran;

/** The runs of the same command that have the name of this one, or whose numbers it adds up. */
const alikeIn = ({ truth }: Seen, ran: Ran) =>
  ran.of ?? truth.runs.filter((one) => one.step === ran.step && shortName(one) === shortName(ran));
/**
 * Whether each name stands there with the number of checks in that command, also of those that did
 * not run any more.
 */
const areCounted = ({ truth }: Seen, ran: Ran, names: string) => {
  const all = truth.line
    .flatMap(({ step, part }) =>
      step === ran.step && part.do === 'check' ? [part, ...(part.and ?? [])] : [],
    )
    .map(({ run, end }) => shortName({ check: CHECKS[run], end }));
  return names.split(/, | and /).every((one) => {
    const [, name, n = '1'] = /^(.*?)(?: \((\S+) runs\))?$/.exec(one) ?? [];
    return all.filter((other) => other === name).length === number(n);
  });
};

const AMONG: readonly Note[] = [
  [
    'One of the @N runs of @X failed. The record does not show which one.',
    (seen, [n, name], ran) =>
      falseBadUnless(
        ran.code !== 0 && areCounted(seen, ran, `${name} (${n} runs)`),
        'names checks of which none failed',
      ),
  ],
  [
    'One of these checks failed: @X. The record does not show which one.',
    (seen, [names = ''], ran) =>
      falseBadUnless(
        ran.code !== 0 &&
          names.includes(shortName(lastOf(seen, ran))) &&
          areCounted(seen, ran, names),
        'names checks of which none failed',
      ),
  ],
  [
    'The command failed. The record does not show whether @X or another step of it failed.',
    (seen, [names = ''], ran) =>
      ran.code === 0 || !areCounted(seen, ran, names)
        ? falseBadUnless(false, 'the command did not fail, or it has other checks')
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
const JOINED: readonly Note[] = [
  [
    'Salidium could not separate the numbers of these @N runs.',
    (seen, [n], ran) =>
      wrongUnless(
        number(n) === alikeIn(seen, ran).length,
        'counts other runs than the command had',
      ),
  ],
];
const isCodeHidden = (_: Seen, __: Said, ran: Ran) =>
  wrongUnless(!hasOwnCode(ran), 'the record shows how the check ended');
const mayBeOfAnother = (_: Seen, __: Said, ran: Ran) =>
  wrongUnless(!ran.isAlone, 'no other step can have printed it');
const isUnseenScript = (_: Seen, __: Said, ran: Ran) =>
  wrongUnless(
    ran.name === 'script' && !hasOwnCode(ran),
    'it is no script, or the record shows how it ended',
  );
const mayNotHaveRun = (_: Seen, __: Said, ran: Ran) =>
  falseBadUnless(ran.end === 'unrun', 'the check ran');
const PARTLY: readonly Note[] = [
  [
    'The exit code of this check is not recorded, so these numbers may not be the final result.',
    isCodeHidden,
  ],
  [
    'No end of this command is recorded, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'open'),
  ],
  [
    'The record does not show whether this check or another step of the command printed these numbers.',
    mayBeOfAnother,
  ],
  ['The record does not show how the script ended after these results.', isUnseenScript],
  [
    'The record does not show whether this check ran, so these numbers may belong to another step.',
    mayNotHaveRun,
  ],
  [
    'The command exceeded its time limit, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'hung'),
  ],
  [
    'The command was interrupted, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'stopped'),
  ],
  [
    'The recorded output is incomplete, so these numbers may not be the final result.',
    (_, __, ran) => cutOff(ran, 'hung'),
  ],
  [
    'The recorded output would not show an error outside these tests, such as a failed hook or a missed coverage limit.',
    () => wrongUnless(false, 'no check here stands before a filter'),
  ],
];
const BEFORE: readonly Note[] = [
  [
    'An earlier run had @X. It ran more tests than this one, so a failed test may be missing here.',
    () => wrongUnless(false, 'every run of a check here runs all of its tests'),
  ],
];
const PARTIAL = 'This run may have covered only a part of the tests.';
const PART: readonly Note[] = [
  [
    PARTIAL,
    (_, __, { check: { scope } }) =>
      needlessUnless(scope !== 'full', 'says that a run of all tests may have left some out'),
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
    'Run in several folders.',
    (seen, _, ran) =>
      wrongUnless(
        alikeIn(seen, ran).some((one) => folderOf(one) !== folderOf(ran)),
        'names several folders, and it ran in one',
      ),
  ],
  ['The folder in which it ran is not recorded.', () => needlessUnless(false, NO_FOLDER)],
];
const WHY: readonly Note[] = [
  [
    '<Running|No result> since @T.',
    (seen, [what, time], ran) => began(seen, ran, what, time) ?? goesOn(seen, true, ran),
  ],
  [
    '<Started|Called> @T. No completion is recorded.',
    (seen, [what, time], ran) => began(seen, ran, what, time) ?? goesOn(seen, false, ran),
  ],
  [
    '<Started|Called> @T. Its result is not known: recording was paused @T.',
    (seen, [what, time, paused], ran) => began(seen, ran, what, time) ?? isPaused(seen, paused),
  ],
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
    'The command was interrupted, and no end of this check is recorded.',
    (seen, _, ran) => wasStopped(seen, ran, true),
  ],
  [
    'The command was interrupted or not permitted. The record does not show which.',
    (seen, _, ran) => wasStopped(seen, ran, false),
  ],
  [
    'Salidium could not determine the result of this run, @X @T.',
    (seen, [, time], ran) =>
      isAt(time, ran.to) ? unknown(seen, ran) : wrongUnless(false, 'names another time'),
  ],
  ['Salidium could not determine the result.', (seen, _, ran) => unknown(seen, ran)],
  [
    'The exit code of this check is not recorded, and its output does not show whether it passed.',
    (seen, said, ran) => unknown(seen, ran) ?? isCodeHidden(seen, said, ran),
  ],
  [
    'The command printed a result, and the record does not show whether it belongs to this check.',
    (seen, said, ran) => unknown(seen, ran) ?? mayBeOfAnother(seen, said, ran),
  ],
  [
    'The command printed a failure, and the record does not show whether it belongs to this check.',
    (seen, said, ran) => unknown(seen, ran) ?? mayBeOfAnother(seen, said, ran),
  ],
  [
    'The recorded output is incomplete. It does not show whether this check passed.',
    () => wrongUnless(false, 'the whole output is recorded'),
  ],
  ['The record does not show how the script ended after its tests.', isUnseenScript],
  [
    'The script ended without an error. The record does not show what it checked.',
    (seen, _, ran) =>
      unknown(seen, ran) ??
      falseGoodUnless(
        ran.name === 'script' && ran.code === 0,
        'it is no script, or it ended with an error',
      ),
  ],
  ['No end of this command is recorded.', (_, __, ran) => cutOff(ran, 'open')],
  ['The record does not show whether this check ran.', mayNotHaveRun],
  ['The check did not run, because an earlier step of the command failed.', mayNotHaveRun],
  [
    'The check did not start, because the address of its server was already in use.',
    () => falseBadUnless(false, 'the check started'),
  ],
];
/** Later runs of the same check of which nobody knows the result, called runs or only calls. */
const laterThan = (seen: Seen, { step }: Ran, what: string | undefined) => {
  const { truth } = seen;
  // One line can stand for all checks of a command.
  const runs = truth.runs.filter((one) => one.step === step);
  return truth.checks.filter(
    (one) =>
      truth.resultsOf(one).includes(NOT_KNOWN) &&
      wasOnlyCalled(seen, one) === (what !== 'run') &&
      runs.some((ran) => isAnswer(one, ran)),
  );
};
const LATER: readonly Note[] = [
  [
    'Files may have changed since.',
    (seen, _, ran) =>
      needlessUnless(
        // One that began before and has no end can still have written.
        writersIn(seen).some(
          ({ step }) =>
            step >= ran.step || seen.truth.runs.some((one) => one.step === step && isOpen(one)),
        ) ||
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
    'A later <run|call of it> has no result.',
    (seen, [what], ran) =>
      falseBadUnless(
        // The numbers of tests are always read, also where they may not be all.
        laterThan(seen, ran, what).some(
          (one) => one.end !== 'hung' || seen.truth.resultsOf(one)[0] === NOT_KNOWN,
        ),
        'every later run has a result, or numbers that may be one',
      ),
  ],
  [
    'The result of a later <run|call of it> is uncertain.',
    (seen, [what], ran) =>
      falseBadUnless(
        laterThan(seen, ran, what).some((one) => /\d/.test(seen.truth.resultsOf(one)[0] ?? '')),
        'no later run printed numbers that may not be its result',
      ),
  ],
];
const NOTES = [AMONG, SUM, JOINED, PARTLY, BEFORE, PART, BROKE, CONFLICT, PLACE, WHY, LATER].flat();

/** One sentence after another, each with a form of its own. */
function notesIn(
  seen: Seen,
  text: string,
  run: Pick<ShortRun, 'at'> & Partial<Pick<ShortRun, 'check'>>,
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
      .replace(/possibly partial(?:, )?/, `${PARTIAL} `)
      .replace(/(\S+) runs combined/, 'Combined numbers of $1 runs.')
      .replace(/^(\d+) runs/, 'Salidium could not separate the numbers of these $1 runs.')
      .trim(),
  );
  take(/^ in a folder that is not recorded/, () => 'The folder in which it ran is not recorded.');
  take(/^ in several folders/, () => 'Run in several folders.');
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
      const own = seen.page.facts.runs.find(
        (one) => one.at === run.at && one.check === run.check && isLike(one.where, run.where),
      );
      if (RESULT.exec(text)?.[0] !== text) return [UNREAD];
      if (!own) return [resultOf(seen, run, text)];
      // The page shows the numbers of a run without an end, and beside its command this word.
      const isBeside = own.counts && !run.counts;
      const { from, to } = seen.truth.ran(own) ?? {};
      return [
        isBeside && run.end === 'unknown' ? undefined : resultOf(seen, own, text),
        // Its time stands beside it, and the row `moment` compares that with this one.
        wrongUnless(own.at === from || own.at === to, 'stands at another time than the run'),
        ...saidOf(seen, own).flatMap(({ notes, isTold }) => [
          ...missingIn(seen, own, [text, ...notes].join(' ')),
          ...silentOn(seen, own, isTold),
        ]),
      ];
    },
  ],
] as const;

/* What the agent is at. */

/** Nothing here waits for anything else than a permission. */
const isWaiting = ({ truth: { session, last } }: Seen, [what, time]: Said) =>
  wrongUnless(
    (session.end === 'waiting' || session.end === 'asks') &&
      /^permission/i.test(what ?? 'permission') &&
      (!time || isAt(time, last)),
    'nothing waits for the person, or for something else',
  );
const isUnanswered = ({ truth: { session, last } }: Seen, [what = '', time]: Said) =>
  wrongUnless(
    session.end === 'left' && /permission/i.test(what) && (!time || isAt(time, last)),
    'the agent did not ask then, or for something else',
  );
const isWorking = ({ truth: { session, last } }: Seen, [time]: Said) =>
  wrongUnless(session.end === 'working' && (!time || isAt(time, last)), 'the agent does not work');
const isOver = ({ truth: { session } }: Seen) =>
  wrongUnless(
    ['failed', 'stopped', 'silent', 'left', 'paused'].includes(session.end),
    'the agent gave an answer',
  );
/** The commands that have no end, by the time of one or all of them. */
const areServers = ({ truth }: Seen, names: string, time?: string) => {
  const begun = truth.steps.flatMap(({ step }, i) => (step.do === 'serve' ? [truth.times[i]] : []));
  const [, all = names, more] = /^(.*), (\S+) more commands?$/.exec(names) ?? [];
  const named = all.split(', ');
  return wrongUnless(
    named.every((one) => one === SERVER) &&
      (time
        ? begun.some((one) => isAt(time, one?.from))
        : named.length + number(more) === begun.length),
    'names a command that has an end, or began at another time',
  );
};
const ENDED = [
  [
    'The agent stopped with an error[ @T].',
    ({ truth: { session, last } }: Seen, [time]: Said) =>
      wrongUnless(
        session.end === 'failed' && (!time || isAt(time, last)),
        'the agent did not end with an error then',
      ),
  ],
  [
    '<You stopped the agent|The agent was stopped>[ @T].',
    // Only the person stops it here.
    ({ truth: { session, last } }: Seen, [who, time]: Said) =>
      wrongUnless(
        session.end === 'stopped' && /^You/.test(who ?? '') && (!time || isAt(time, last)),
        'the person did not stop it then',
      ),
  ],
  [
    'The last recorded activity was @T.',
    ({ truth }: Seen, [time]: Said) => wrongUnless(isAt(time, truth.last), 'names another time'),
  ],
  [
    '[The last recorded activity was @T. ]Recording was paused @T.',
    (seen: Seen, [last, paused]: Said) =>
      last && !isAt(last, seen.truth.last)
        ? wrongUnless(false, 'names another time')
        : isPaused(seen, paused),
  ],
] as const;

/** What was printed is the run's own, unless the words say that the command printed it. */
const isOwn = ({ truth }: Seen, [whose]: Said, run: Run) => {
  const ran = truth.ran(run);
  const own = ran && output(ran.check.kind, 'fail', ran.tests).text.trim();
  const isIts = !!ran?.isAlone || own === run.printed?.text.trim();
  const hasWrapper = ran?.end === 'hiddenPass' || ran?.end === 'hiddenFail';
  return [
    wrongUnless(whose !== 'this run' || isIts, 'other steps printed it too'),
    wrongUnless(
      whose !== 'the entire command' || !ran?.isAlone || hasWrapper,
      'names the whole command, and this run is all that it did',
    ),
  ];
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
/** `Output` begins with the first line of its command, and all other words say that more was before. */
const beginsSo = ({ truth }: Seen, what: string | undefined, run: Run) => {
  const [first = ''] = run.printed?.text.trim().split('\n') ?? [];
  const whole = truth.steps[truth.ran(run)?.step ?? -1]?.done.text.trim();
  return wrongUnless(
    !whole || whole.startsWith(first) === (what === 'Output'),
    'does not say whether more was printed before it',
  );
};

/** The last plan of the agent. `left`: the names of the steps that are not done. */
const hasPlan = ({ truth }: Seen, done: number, all: number, left = '') => {
  const last = truth.session.steps.findLast((step) => step.do === 'plan');
  const names = [...left.matchAll(/“([^”]+)”/g)].map(([, name]) => name);
  const more = number(/(\d+) more$/.exec(left)?.[1]);
  const isIt =
    last?.do === 'plan' &&
    last.done === done &&
    last.all === all &&
    names.length + more === all - done &&
    names.every((name, i) => name === planned(done + i));
  return wrongUnless(isIt, 'the plan says something else');
};

/** Beside its name stands that Git may have taken a change back, and below it which command did. */
const mayBeBack = (seen: Seen, file: ChangedFile, how: string) => [
  isPutBack(seen, file.path, how === 'removed'),
  wrongUnless(!!seen.say.putBack(file), 'does not name the command that may have put it back'),
];

/** Whether a record has the lines of a change of this file, or of its last change. */
const hasLines = ({ truth }: Seen, below: string, isLast: boolean) => {
  const path = wholePath(below);
  const all = truth.written.get(path) ?? [];
  // A file that is made or deleted has no lines beside those that it had before.
  const isWhole = (one: (typeof all)[number]) =>
    [truth.before(truth.line.indexOf(one)), one.after].some(({ files }) => !files.has(path));
  const kept = truth.recorded.get(path) ?? [];
  return (isLast ? all.slice(-1) : all).some((one) => kept.includes(one.step) && !isWhole(one));
};

const isNew = ({ truth }: Seen, path: string) =>
  wrongUnless(!truth.begin.files.has(wholePath(path)), 'calls a file new that was there');

/** One sentence for several runs. */
const areThese = (runs: readonly Run[], n: string | undefined, passed: string | undefined) => [
  wrongUnless(number(n) === runs.length, 'counts other runs than it stands under'),
  falseGoodUnless(
    !passed || runs.every(({ end }) => end === 'passed'),
    'says passed of a run that did not pass',
  ),
];

/** An edit that found no such lines. */
const isInVain = (step: Step | undefined) => step?.do === 'edit' && step.fails === true;
/** Whether a step that did not simply end says so: by a word, by its code, or by its checks. */
const isEndTold = (seen: Seen, one: WayStep) => {
  const { step, done } = playedAt(seen, one.id) ?? {};
  // An edit while a check ran has the place of that check, and is a step of its own.
  const isIt = one.id === `c${stepOf(one.id)}`;
  const isBad =
    isInVain(step) || (step?.do === 'check' && !isFinished(step.end)) || (done?.code ?? 0) !== 0;
  if (!isIt || !isBad) return true;
  const { say } = seen;
  const isWorking = seen.page.state === 'works';
  const own = one.runs.map((run) =>
    say
      .brief(run, isWorking)
      .map(({ text }) => text)
      .join(''),
  );
  return (
    !!say.how(one, isWorking) ||
    own.some((text) => !/^(?:\d+\u00a0)?passed$/.test(text)) ||
    say.seen(one).some(({ text }) => text.startsWith('exit code'))
  );
};

/** The files that the row of the list names behind the run that stands there. */
const namedInRow = ({ say, row }: Seen, ran: Ran) => {
  const late = say.changedAfter(row) ?? '';
  return (path: string) => late.includes(basename(path)) && late.includes(shortName(ran));
};

/** The runs under which a line stands that has such a list. */
const withList =
  (name: 'perhaps' | 'shared' | 'wrote' | 'others', list: readonly unknown[], since?: string) =>
  ({ after, since: own }: { after: After; since?: string }) =>
    isLike(after[name], list) && own === since;
/** The steps from which on a line about later commands counts: that of each run it is about. */
const stepsAfter = (seen: Seen, isLater: boolean, isIt: ReturnType<typeof withList>) =>
  isLater ? runsWith(seen, isIt).map(({ step }) => step) : [0];

/* The words by which a line names the runs above it. In the list of files stands none above. */
const SINCE = 'after <this run|these @N runs|the run @T>';
const OR_LATER = '<later|after these @N runs|after the run @T>';
const isInPlace = (saysLater: boolean, isLater: boolean) =>
  wrongUnless(
    saysLater === isLater,
    isLater
      ? 'does not say that it came later'
      : 'says that it came later, and no run stands above',
  );

/** A time in the form of the page. */
const isTime = (_: Seen, [time]: Said, iso: string) =>
  wrongUnless(isAt(time, iso), 'names another time');

/* Why a function needs no row. */
const SHOWN = 'gives back the day that its reader sees already, and is no text of the page';
const SPEAKS = 'says who speaks and when, and nothing of checks or files';
const AGENT = 'is about the question to another agent';
const PRESS = 'answers a press in the interface';
const LIST = 'is about the list and not about a session';
const QUOTED = 'says how much of a quoted text is there';
const WRITTEN = 'is about the explanation that a model wrote';
const NOT_LOCATED = 'stands there when the daemon found the files in another working tree';

const PUT_BACK = '<put back or removed|put back|removed>';
const BACK_TOO = `[{ and|, @N of them} possibly <put back or removed|put back|removed|deleted>][, @N possibly deleted]`;
const IN_ROW = `@X <changed or deleted|changed|deleted> after ${LAST_RUN}[<, and some of them| and> may have been ${PUT_BACK}]`;

export const ROWS: Rows = {
  clock: [['@T', isTime]],
  day: [
    [
      '@X',
      (_, [day], iso) => {
        const form = { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' } as const;
        return wrongUnless(
          day === new Date(iso).toLocaleDateString('en-GB', form),
          'names another day',
        );
      },
    ],
  ],
  moment: [['@T', isTime]],
  listed: [['[@X, ]@T', (seen, [, time], iso) => isTime(seen, [time], iso)]],
  shown: SHOWN,
  shownOver: SHOWN,
  shownAt: SHOWN,
  many: 'gives a number its form, and the rows of the sentences around it compare the number',

  asked: [
    [
      'You asked[ @T]',
      (seen, [time], page, turn) => {
        const at = page.turns.indexOf(turn);
        const isLast = at === page.turns.length - 1;
        return [
          wrongUnless(!time || isAt(time, seen.truth.asked[at]), 'names another time'),
          // Under an earlier request stands in few words what it did, under the last one the page.
          ...(isLast ? [] : doneIn(seen, turn)),
        ];
      },
    ],
  ],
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
  agent: 'names the program and the model of the record, and when that program was closed',

  notAll: 'counts what is left out of a very long command that waits',
  waits: [
    ['The agent has been waiting for your <permission|answer|input> since @T', isWaiting],
    [
      'The agent <asked for your permission|asked you a question|asked for your input> @T, and no answer is recorded',
      isUnanswered,
    ],
  ],
  works: [
    ['The agent is working.[ The last recorded activity was @T.]', isWorking],
    [
      'The agent is working. <Running|No result> since @T: @X.',
      (seen, [what, time, command = '']) => [
        isWorking(seen, []),
        areServers(seen, command, time),
        knowsBegin(seen, seen.truth.stepAt(time), what),
      ],
    ],
  ],
  silent: [['No answer is recorded.', isOver]],
  ended: [
    ...ENDED,
    [
      '[@X ]You took this request back.[ The record does not show whether its changes were undone.]',
      () => wrongUnless(false, 'says that a request was taken back, and nobody did'),
    ],
  ],

  lastRun: [
    ['Last <run|run with a result>', (seen, [what], facts) => areLast(seen, what, 1, facts)],
    [
      'Earlier run',
      (seen, _, facts) => [
        ...areLast(seen, 'earlier', 1, facts),
        falseGoodUnless(!!facts.runs[0]?.why, 'does not say that it is the last one with a result'),
      ],
    ],
    [
      'Last <run|result> of each of these @N commands',
      (seen, [what, n], facts) => areLast(seen, what, number(n), facts),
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
      'These @N [<passed >]runs may have covered only a part of the tests.',
      (seen, [n, passed], runs) => [
        ...areThese(runs, n, passed),
        ...runs.flatMap((run) => notesIn(seen, PARTIAL, run)),
      ],
    ],
    [
      'These @N [<passed >]runs took place <in the folder “@X”|in another folder, “@X”|in several folders>.',
      (seen, [n, passed, place], runs) => [
        ...areThese(runs, n, passed),
        ...runs.flatMap((run) => notesIn(seen, `Run ${place}.`, run)),
      ],
    ],
  ],
  whyShort: noted(WHY),
  brief: [['@X', (seen, [text = ''], run) => lineOf(seen, text, run)]],
  again: [
    [
      'The same check <ran|was called> <once more|@N more times, most recently> @T[: @X]. @X',
      (seen, [did, , n = '1', time, printed, why = ''], run) => {
        const { truth, page } = seen;
        const its = listedIn(truth, [run]);
        const later = truth.checks.filter((one) => its.some((ran) => isAnswer(one, ran)));
        const isThen = ({ from, to }: Ran) => isAt(time, from) || isAt(time, to);
        const last = later.find(isThen) ?? truth.checks.find(isThen);
        if (!its.length || !last) return wrongUnless(false, 'names a run that nobody made');
        const listed = listedIn(truth, page.facts.runs);
        const apart = listedIn(
          truth,
          page.facts.apart.map((one) => one.run),
        );
        // One with a result is listed itself, and one without an end has a line of its own. Of some
        // the result can be read or not, and a line for several checks can stand for one without it.
        // One that did not get its turn was not called, and can stand there as a call without a run.
        // One that stands apart is listed under its own heading.
        const least = later.filter(
          (one) =>
            one === last ||
            (truth.resultsOf(one)[0] === NOT_KNOWN &&
              !isOpen(one) &&
              one.end !== 'unrun' &&
              !listed.includes(one) &&
              !apart.includes(one)),
        ).length;
        const most = later.filter(
          (one) => one === last || truth.resultsOf(one).includes(NOT_KNOWN),
        ).length;
        return [
          wrongUnless(later.includes(last), 'names a run of another check'),
          wrongUnless(number(n) >= least && number(n) <= most, 'counts other runs than there were'),
          wrongUnless(
            wasOnlyCalled(seen, last) === (did !== 'ran'),
            'says that it ran again, or that it was only called, and the record shows the other',
          ),
          wrongUnless(
            !printed || truth.resultsOf(last).includes(printed),
            'gives other numbers than were printed',
          ),
          ...notesIn(seen, why, { at: last.to, check: shortName(last) }, printed ? PARTLY : WHY),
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
    [
      '<Output|End of the output> of @X',
      (seen, [what, whose], run) => [...isOwn(seen, [whose], run), beginsSo(seen, what, run)],
    ],
    [
      '<Output|Last lines of the output> up to this result',
      (seen, [what], run) => [endsWithResult(seen, [], run), beginsSo(seen, what, run)],
    ],
  ],
  tried: [
    [
      'Temporary change @T in @X, reverted afterwards[. With “@X” instead of “@X”]: @X.',
      (seen, [time, file = '', now, was, result = ''], { run }) => {
        const { truth } = seen;
        const ran = truth.ran(run);
        const path = wholePath(file);
        const isGone =
          ran &&
          (truth.isTried(ran, path) ||
            /^(?:undone|restored)$/.test(truth.others(ran).get(path) ?? ''));
        const hasLine = (files: Files | undefined, line: string | undefined) =>
          !line || !!files?.get(path)?.split('\n').includes(line);
        const usual = [truth.steps[ran?.step ?? -1]?.before.files, truth.end.files];
        return [
          wrongUnless(!!isGone, 'the run did not see a change that is gone'),
          wrongUnless(isAt(time, ran?.to), 'names another time'),
          wrongUnless(
            hasLine(ran?.saw, now) && usual.some((files) => hasLine(files, was)),
            'quotes other lines than the run and the session have',
          ),
          resultOf(seen, run, result),
        ];
      },
    ],
    [
      '@X ran @T while the changes were stashed (git stash): @X.',
      (seen, [check, time, result = ''], { run }) => {
        const ran = seen.truth.ran(run);
        return [
          wrongUnless(!!ran && seen.truth.isWithout(ran), 'nothing was put aside when it ran'),
          wrongUnless(!!ran && isAt(time, ran.to) && check === shortName(ran), 'names another run'),
          resultOf(seen, run, result),
        ];
      },
    ],
    [
      '@X ran @T while another branch or commit was checked out (@X): @X.',
      (seen, [check, time, on, result = ''], { run }) => {
        const { truth } = seen;
        const ran = truth.ran(run);
        const then = ran && truth.before(ran.place);
        const isOther =
          then && (then.branch !== truth.end.branch || then.head.sha !== truth.end.head.sha);
        return [
          wrongUnless(!!isOther, 'it ran on the one that is checked out at the end'),
          wrongUnless(
            on === (then?.branch ?? 'HEAD~1'),
            'names another branch or commit than the one on which it ran',
          ),
          wrongUnless(!!ran && isAt(time, ran.to) && check === shortName(ran), 'names another run'),
          resultOf(seen, run, result),
        ];
      },
    ],
  ],
  stashes: [
    [
      'A stash made @T [in @X ]is still open (git stash).',
      ({ truth }, [time], { stashes }) => [
        wrongUnless((stashes?.length ?? 0) === 1, 'wrong number of open stashes'),
        wrongUnless(truth.end.asides.length > 0, 'no stash is still open'),
        wrongUnless(isAt(time, stashes?.[0]?.at), 'names another stash time'),
      ],
    ],
    [
      '@N stashes are still open (git stash), most recently @T.',
      ({ truth }, [count, time], { stashes }) => [
        wrongUnless(number(count) === stashes?.length, 'wrong number of open stashes'),
        wrongUnless(truth.end.asides.length > 0, 'no stash is still open'),
        wrongUnless(isAt(time, stashes?.at(-1)?.at), 'names another stash time'),
      ],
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
      'A check was waiting for your permission. No run is recorded.',
      ({ truth }) => [
        wrongUnless(truth.session.end === 'left', 'no check waited'),
        falseBadUnless(truth.runs.length === 0, 'a check has run'),
      ],
    ],
    [
      'A check was not permitted. None has run.',
      ({ truth }) => falseBadUnless(truth.runs.length === 0, 'a check has run'),
    ],
    ['A check was blocked by a hook. None has run.', () => falseBadUnless(false, NO_HOOK)],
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
      'The agent reports passing <tests|checks>: “@X” Salidium recognized no passing run in this session.',
      ({ truth }, [of, quote = '']) => [
        wrongUnless(
          truth.session.steps.some((step) => step.do === 'say' && step.text.includes(quote)),
          'the agent did not say it',
        ),
        wrongUnless(
          (of === 'tests') === /test/.test(quote),
          'takes words about a build for words about tests',
        ),
        falseBadUnless(
          !truth.runs.some(
            (ran) =>
              (of === 'checks' || ran.check.kind === 'test') && truth.shows(ran) === 'passed',
          ),
          'tests passed',
        ),
      ],
    ],
  ],
  background: [
    [
      '<Still running in the background|Started in the background, no completion recorded>: @X.',
      (seen, [how = '', names = '']) => [
        areServers(seen, names),
        // After an hour, or behind a pause, nobody knows it any more.
        wrongUnless(
          how.startsWith('Still') !== /^(?:silent|left|paused)$/.test(seen.truth.session.end),
          'says that it still runs, and nobody can know it, or the other way round',
        ),
      ],
    ],
  ],
  cutOff: 'counts commands of thousands of characters, which `pageOf.test.ts` has',
  started: [['@X', (seen, [text = ''], _, { at }) => notesIn(seen, text, { at }, WHY)]],
  andMore:
    'counts what a list leaves out: the row `fact` compares the checks in the list of sessions, the rows `lastRun` and `asked` those of a page, and no other list of a small session leaves anything out',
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
      `Changed ${SINCE}${BACK_TOO}`,
      (seen, said, after, since) => {
        const files = after.changed.filter((one) => !one.gone);
        const back = files.filter((one) => one.back && !one.mayGo);
        const mayGo = files.filter((one) => one.mayGo).length;
        const lost = back.filter((one) => one.lost).length;
        const [n, how, more] = said.slice(3);
        // What is not said of them does not excuse that they are called changed.
        const named = how ? files : files.map(({ back: _, mayGo: __, ...one }) => one);
        const kind = !back.length
          ? 'deleted'
          : lost
            ? lost === back.length
              ? 'removed'
              : 'put back or removed'
            : 'put back';
        return [
          ...cameAfterAll(seen, said, { after, since }, named),
          wrongUnless(
            !how || (n ? number(n) : files.length) === (back.length || mayGo),
            'counts other files that may have been put back than it lists',
          ),
          wrongUnless(
            number(more) === (back.length ? mayGo : 0),
            'counts other files that may have been deleted than it lists',
          ),
          wrongUnless(
            !how || how === kind,
            'says put back of a file that would be gone, or removed of one that would be there',
          ),
        ];
      },
    ],
  ],
  gone: [
    [
      `Deleted ${SINCE}`,
      (seen, said, after, since) =>
        cameAfterAll(
          seen,
          said,
          { after, since },
          // Only beside its name in the list of files stands that it may have been put back.
          after.changed.filter((one) => one.gone).map(({ back: _, ...one }) => one),
        ),
    ],
  ],
  document: 'is the word before the names of texts, and the row `after` compares which file is one',
  perhaps: [
    [
      'Referenced by <commands|a later command|a command {after these @N runs|after the run @T}>. Whether {it was|they were} changed is not recorded.',
      (seen, said, list, isLater, since) => [
        isInPlace(said[0] !== 'commands', isLater),
        namesRuns(seen, withList('perhaps', list, since), said),
        ...stepsAfter(seen, isLater, withList('perhaps', list, since)).flatMap((from) =>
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
  ],
  shared: [
    [
      `Changed [${OR_LATER}, ]while another command or session was also at work. Which of them changed {it|them} is not recorded.`,
      (seen, said, list = [], isLater, since) => [
        isInPlace(!!said[0], isLater),
        namesRuns(seen, withList('shared', list, since), said),
        ...list.map((path) =>
          needlessUnless(
            seen.truth.line.some(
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
  ],
  wrote: [
    [
      `<Executed ${OR_LATER} and may|May> have modified files.`,
      (seen, said, list, isLater, since) => {
        const isIt = withList('wrote', list, since);
        /** A command without an end may still write. */
        const goesOn = (step: number) =>
          seen.truth.runs.some((ran) => ran.step === step && isOpen(ran));
        const writers = writersIn(seen).map(({ step }) => step);
        const verdicts = stepsAfter(seen, isLater, isIt).flatMap((from) =>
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
        return [
          isInPlace(said[0] !== 'May', isLater),
          namesRuns(seen, isIt, said.slice(1)),
          ...verdicts,
        ];
      },
    ],
  ],
  other: [
    [
      `Changed ${OR_LATER} by {another session|@N other sessions} in this folder, most recently @T.`,
      (seen, [which, n, at, by = '1', time], list, _, __, since) => {
        const { theirs } = seen.truth;
        const runs = runsWith(seen, withList('others', list, since));
        const named = theirs.filter((one) => list.some(({ path }) => path === one.path));
        const last = named.map(({ at }) => at).sort();
        return [
          namesRuns(seen, withList('others', list, since), [which, n, at]),
          wrongUnless(number(by) === 1, 'counts more other sessions than the one there is'),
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
      'Copy the [@N ][<oldest> ][entire ]command[s] to run {it|them|[@N of ]{these|the} @N [<oldest> ]checks} again',
      (seen, [commands = '1', old, some, checks = commands, oldest = old], { entire }) => {
        const { truth, page } = seen;
        const { runs } = page.facts;
        const { text = '' } = copiedCommands(seen.say, page.facts) ?? {};
        const lines = text.split('\n').filter((line) => !/^[()]$/.test(line));
        const isCopied = ({ rerun }: Run) => !rerun || text.includes(rerun.command);
        // Two of one command have one time.
        const its = runs.map((run) => ({ run, ran: truth.ran(run) }));
        const inTime = truth.checks.flatMap((ran) =>
          its.flatMap((one) => (one.ran === ran || one.ran?.of?.at(-1) === ran ? [one.run] : [])),
        );
        const named = inTime.slice(0, number(checks));
        const others = Object.values(CHECKS)
          .map(({ command }) => command)
          .filter((command) => truth.steps.some(({ done }) => done.command?.includes(command)))
          .sort((a, b) => b.length - a.length)
          .reduce((rest, command) => rest.replaceAll(command, ''), text)
          .replace(/cd \S+|> \/dev\/null 2>&1|--passWithNoTests|&&|[()\s]/g, '');
        return [
          wrongUnless(number(commands) === lines.length, 'counts other commands than it copies'),
          wrongUnless(
            oldest ? number(checks) < runs.length : number(checks) === runs.length,
            'counts other checks than it stands under',
          ),
          wrongUnless(
            number(some ?? checks) === named.filter(({ rerun }) => rerun).length,
            'counts other checks than it copies',
          ),
          wrongUnless(named.every(isCopied), 'calls other checks the oldest'),
          // In its own folder: the same words elsewhere are another check.
          wrongUnless(
            its.every(
              ({ run: { rerun }, ran }) =>
                !rerun ||
                !ran ||
                [ran.check.command, ran.in ? `cd ${PLACES[ran.in]} ` : ''].every((part) =>
                  rerun.command.includes(part),
                ),
            ),
            'copies the command of another check',
          ),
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

  lostTests: [
    [
      '@X',
      ({ say }, [text = ''], list) => [
        wrongUnless(
          text === (say.lostTests(list) ?? ''),
          'says other lost tests than its facts hold',
        ),
      ],
    ],
  ],

  numbers: [
    [
      '<A number in a test file was|Numbers in test files were> changed',
      ({ truth }, [which = ''], { numbers }) => [
        wrongUnless(which.startsWith('A') === (numbers.length === 1), 'counts other numbers'),
        ...numbers.flatMap(({ path: below, before, now }) => {
          const path = wholePath(below);
          const own = truth.written.get(path) ?? [];
          const lineIn = ({ files }: { files: ReadonlyMap<string, string> }) =>
            files.get(path)?.split('\n')[1];
          const first = lineIn(own[0] ? truth.before(truth.line.indexOf(own[0])) : truth.begin);
          const last = lineIn(truth.end);
          return [
            wrongUnless(
              first === before,
              'quotes a line as the old one that a command had changed before',
            ),
            wrongUnless(
              first !== last || truth.isSaved(path),
              'says that a number changed that is the old one',
            ),
            wrongUnless(
              own.some(({ after }) => lineIn(after) === now),
              'quotes a line as the new one that no change left',
            ),
          ];
        }),
      ],
    ],
  ],
  line: 'is the word before a quoted line, and the row `numbers` compares the lines',
  atLine: 'gives the place of quoted lines out of the record',
  files: [
    [
      '{@N file[s][, <[@N ]new>][, <[@N ]deleted>][, <[@N ]possibly put back>][, <[@N ]possibly removed>][, <[@N ]possibly deleted>][, possibly <more|@N more|@N or more others>]|possibly @N file[s][< or more>]}',
      (seen, [n, ...said], sum) => {
        // Of a single file it says only the word.
        const [made, gone, back, lost, mayGo] = [0, 2, 4, 6, 8].map((i) =>
          said[i] ? number(said[i + 1] ?? '1') : 0,
        ) as [number, number, number, number, number];
        // Of a command that names no file nobody knows how many.
        const [which, only, others, all, orMore] = said.slice(10);
        const isMore = which === 'more' || others !== undefined || orMore !== undefined;
        const more = number(only ?? others ?? all);
        return countOf(seen, { n: number(n), made, gone, back, lost, mayGo, more, isMore }, sum);
      },
    ],
  ],
  newOrGone: [
    [
      'new[, possibly <put back|removed>][, @N [recorded ]change[s]]',
      (seen, [how, n], file) => [
        isNew(seen, file.path),
        ...(how ? mayBeBack(seen, file, how) : []),
        ...(n ? changesOf(seen, number(n), [file.path]) : []),
      ],
    ],
    [
      'deleted[, possibly <put back|removed>][, @N [recorded ]change[s]]',
      (seen, [how, n], file) => [
        ...(how
          ? mayBeBack(seen, file, how)
          : [
              falseBadUnless(
                !seen.truth.end.files.has(wholePath(file.path)),
                thereAgain(seen.truth, wholePath(file.path)),
              ),
            ]),
        ...(n ? changesOf(seen, number(n), [file.path]) : []),
      ],
    ],
    [
      'possibly <put back|removed>[, @N [recorded ]change[s]]',
      (seen, [how = '', n], file) => [
        ...mayBeBack(seen, file, how),
        ...(n ? changesOf(seen, number(n), [file.path]) : []),
      ],
    ],
    [
      'possibly deleted[, @N [recorded ]change[s]]',
      (seen, [n], file) => [
        mayBeGone(seen, file.path),
        wrongUnless(!!seen.say.putBack(file), 'does not name the command that may have deleted it'),
        ...(n ? changesOf(seen, number(n), [file.path]) : []),
      ],
    ],
    ['@N [recorded ]change[s]', (seen, [n], { path }) => changesOf(seen, number(n), [path])],
  ],
  putBack: [
    [
      'Possibly <put back|removed> by a later command.',
      (seen, [how], { path, back }) => {
        const doubt = seen.truth.doubtOf(wholePath(path));
        const taken = seen.truth.takenBy(wholePath(path)).map(({ step }) => step);
        // Of a new one it leads to the command that removed it.
        const steps = doubt ? [...(how === 'removed' ? [doubt.by] : doubt.since)] : [];
        return (
          isPutBack(seen, path, how === 'removed') ??
          wrongUnless(
            [...taken, ...steps].includes(stepOf(back)),
            'leads to another command than the one that did it',
          )
        );
      },
    ],
    [
      'Possibly moved or deleted by a later command.',
      (seen, _, { path, back }) =>
        mayBeGone(seen, path) ??
        wrongUnless(
          seen.truth.doubtOf(wholePath(path))?.by === stepOf(back),
          'leads to another command than the one that did it',
        ),
    ],
  ],
  folder: NOT_LOCATED,
  movedFrom: 'names the old path out of the record, and no step here moves a file',
  passed: [
    [
      '@N file[s] {was|were} created and later deleted: @X.',
      ({ truth }, [n, names]) => {
        const { written, begin, end } = truth;
        const passed = [...written].flatMap(([path, by]) => {
          const isThere = by.map(({ after }) => after.files.has(path));
          const [made, gone] = [isThere.indexOf(true), isThere.lastIndexOf(false)];
          // A script can have made it again since, and no record shows that.
          const isUnseen =
            gone > made && by.slice(gone + 1).every(({ part }) => part.do === 'script');
          const isIt = !begin.files.has(path) && made >= 0 && (!end.files.has(path) || isUnseen);
          return isIt ? [path] : [];
        });
        return countAndNames(
          [n, names],
          passed,
          'counts more files as created and deleted',
          'names another file than one that came and went',
        );
      },
    ],
  ],
  noFiles: [
    [
      'No file changes [<in >{the project|this folder} ]are recorded.',
      ({ truth }, [isInside]) =>
        falseGoodUnless(
          ![...truth.recorded.keys()].some((path) => !isInside || !truth.outside.includes(path)),
          'says that no change is recorded, and one is',
        ),
    ],
  ],
  lines: [
    [
      '[<at least >][+@N][ ][−@N][ line[s]][ in @N [recorded ]change[s]]',
      (seen, [least, ...said], of) => linesOf(seen, said.map(number), of, !!least),
    ],
  ],
  maybe: [
    [
      '[<At least >]@N <command|step>[s] may have modified more files.',
      (seen, [least, n, what]) => [
        needlessUnless(!least, 'says at least, and no list of a small session is cut'),
        wrongUnless(what === 'command', 'counts steps of a tool, and commands did it'),
        wrongUnless(
          number(n) <= writersIn(seen).length,
          seen.page.files.wrote.some(({ step }) => step === 'waits')
            ? WAITS
            : 'counts more commands than can write files',
        ),
        falseGoodUnless(
          number(n) >= unseenIn(seen).length,
          'counts fewer commands than changed files unseen',
        ),
      ],
    ],
  ],
  times: [
    [
      '<ran|used> @N times',
      (seen, [how, n], { what }) => {
        // A script is named without its program. Where the output goes stands there or not.
        const nameOf = (command: string) => command.replace(/^python3 | >.*/g, '');
        const same = writersIn(seen).filter(({ command }) => nameOf(command) === nameOf(what));
        return [
          wrongUnless(how === 'ran', 'calls a command a tool'),
          wrongUnless(number(n) <= same.length, 'counts more runs of the command than there were'),
        ];
      },
    ],
  ],
  branch: [
    [
      'Branch @X.',
      (seen, [name]) => [
        branchIs(name, seen.truth.end.branch),
        falseGoodUnless(!wasElsewhere(seen), ONE_BRANCH),
      ],
    ],
    [
      'Most recently on branch @X.',
      ({ truth }, [name]) => [
        branchIs(name, truth.end.branch),
        needlessUnless(
          truth.line.some(({ after }) => after.branch !== truth.begin.branch),
          'tells of several branches, and there was one',
        ),
      ],
    ],
  ],
  commits: [
    [
      'The record does not show whether {the commit @T was made|@N commits were made, the last @T}.[ @X]',
      (seen, [, , , rest]) => [
        needlessUnless(false, 'says that a commit is not known, and every one here is recorded'),
        ...moreCommits(seen, rest),
      ],
    ],
    [
      '<Commit @W|A commit> in another folder, “@X”, @T.[ @X]',
      (seen, [, sha, place, time, rest]) => [
        ...lastElsewhere(seen, 1, { sha, place, time }),
        ...moreCommits(seen, rest),
      ],
    ],
    [
      '@N commits in {another folder, “@X”, the last|other folders, the last in “@X”} @T.[ @X]',
      (seen, [n, one, other, time, rest]) => [
        ...lastElsewhere(seen, number(n), { place: one ?? other, time }),
        ...moreCommits(seen, rest),
      ],
    ],
    [
      '<Commit @W|A commit>[ on branch @X], @T.',
      (seen, [, sha, branch, time]) => [
        ...lastCommit(seen, 1, { sha, branch, time }),
        tellsElsewhere(seen),
        ...savedIn(seen),
      ],
    ],
    [
      '@N commits, the last[ @W][ on branch @X], @T.',
      (seen, [n, sha, branch, time]) => [
        ...lastCommit(seen, number(n), { sha, branch, time }),
        tellsElsewhere(seen),
        ...savedIn(seen),
      ],
    ],
    [
      'No commit is recorded in this session.',
      ({ truth: { commits, elsewhere } }) =>
        wrongUnless(commits.length + elsewhere.length === 0, 'leaves out a commit'),
    ],
  ],
  commit: [
    [
      '<Commit @W|A commit>[ on branch @X][ in another folder, “@X”], @T.',
      (seen, [, sha, branch, place, time]) => commitAt(seen, { sha, branch, place, time }),
    ],
  ],
  behind: [
    [
      '<@N file[s][, possibly @N more,]|Possibly @N file[s]> changed after <this|the last> commit.',
      (seen, [, n, more, only, which]) => [
        wrongUnless(
          (which === 'this') === !/\S+ commits, the/.test(seen.say.commits(seen.page) ?? ''),
          'names one of several commits as if it were the only one, or the other way round',
        ),
        ...changedSince(seen, number(n), number(more ?? only)),
      ],
    ],
  ],
  leftOut: [
    [
      '<Changes|Possibly changes> to [<at least >]@N[ <other>] file[s] are in no recorded commit of this session: @X.',
      (seen, [how, least, n, other, names]) => [
        ...countAndNames(
          [n, names],
          leftOutOf(seen, how !== 'Changes'),
          'counts a file as left out of the commits that is in one',
          'names another file than one that no commit has',
        ),
        falseGoodUnless(
          !!least || how !== 'Changes' || number(n) >= leftOutOf(seen).length,
          'does not say that the commit leaves out a change',
        ),
        needlessUnless(
          how === 'Changes' ||
            leftOutOf(seen, true).some((path) => {
              const [first] = seen.truth.written.get(path) ?? [];
              return first && writersIn(seen).some(({ step }) => step >= first.step);
            }),
          'says possibly, and no command came after the change that can write any file',
        ),
        // One that a command only names after the commit can be one of these.
        wrongUnless(
          !!other === /^\d/.test(seen.say.behind(seen.page.facts) ?? ''),
          'says other files, and no others stand there, or the other way round',
        ),
      ],
    ],
  ],
  pushed: [
    [
      '[Pushed[ branch @X] @T. ]The record does not show whether {the push @T went through|@N pushes went through, the last @T}.',
      () => needlessUnless(false, 'says that a push is not known, and every one here is recorded'),
    ],
    [
      'Pushed[ branch @X] @T[, before <this|the last|these>[ @N] commit[s]].',
      ({ truth, page, say }, [branch, time, which, n]) => {
        const isPush = ({ done: { command = '' } }: Played) =>
          /git push(?! --dry-run)/.test(command);
        // One that found nothing to send changed nothing, and the one before it counts.
        const hasSent = ({ before, after }: Played) => after.server !== before.server;
        const step = truth.steps[truth.stepAt(time)];
        if (!step || !isPush(step)) return wrongUnless(false, 'names a time without a push');
        if (!hasSent(step))
          return falseGoodUnless(false, 'says pushed, and the server has no such commit');
        const last = truth.commits.at(-1);
        const { branch: own, server } = step.after;
        const later = truth.commits.filter(
          (one) => one.step >= truth.stepAt(time) && !history(server).includes(one.commit),
        );
        const said = which ? (n ? number(n) : 1) : 0;
        const isEach = later.length === truth.commits.length;
        return [
          wrongUnless(
            step === truth.steps.findLast(hasSent),
            'names an earlier push than the last one',
          ),
          branch ? branchIs(branch, own) : undefined,
          falseGoodUnless(
            !!branch || !say.branch(page) || page.branch === own,
            'does not say that another branch was pushed',
          ),
          falseGoodUnless(
            said > 0 ||
              !page.facts.git.last ||
              !last ||
              history(truth.end.server).includes(last.commit),
            'says pushed beside a later commit that the server does not have',
          ),
          wrongUnless(
            said <= later.length && said >= later.filter((one) => one.branch === own).length,
            'counts other commits behind a push than there are',
          ),
          wrongUnless(
            !which ||
              !said ||
              said > later.length ||
              (which === 'this' || which === 'these' ? isEach : !isEach),
            'says that a push took a commit with it, or that it took none, and that is not so',
          ),
        ];
      },
    ],
  ],
  hole: 'gives back the time in which the person paused Salidium',
  paused: [
    [
      'Recording has been paused since @T. What happens now is not recorded.',
      (seen, [time]) => isPaused(seen, time),
    ],
  ],
  plan: [
    [
      'The agent marked @N of the @N steps in its plan as complete.[ Not marked: @X.]',
      (seen, [done, all, left]) => hasPlan(seen, number(done), number(all), left),
    ],
    ['The agent marked the only step in its plan as complete.', (seen) => hasPlan(seen, 1, 1)],
    [
      'The agent did not mark the only step in its plan as complete.[ Not marked: @X.]',
      (seen, [left]) => hasPlan(seen, 0, 1, left),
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
      `Changed after ${LAST_RUN}`,
      (seen, said, { late, lateWhere }) => [
        ...cameAfterLast(
          seen,
          said,
          seen.page.files.list.filter(
            (one) => one.late === late && isLike(one.lateWhere, lateWhere),
          ),
        ),
        knowsFolder(said),
      ],
    ],
  ],
  earlier: [
    [
      'Changed before that run',
      (seen, _, files) => {
        const early = files.filter((one) => !seen.say.late(one)).map(({ path }) => wholePath(path));
        return seen.page.facts.runs.flatMap((run) => {
          const ran = seen.truth.ran(run);
          // It is no run after which a file can have changed.
          if (ran?.end === 'unrun') return [];
          const { step = Number.POSITIVE_INFINITY } = ran ?? {};
          const isLater = (path: string) => recordedIn(seen.truth, path).some((one) => one > step);
          return [
            falseGoodUnless(
              !early.some(isLater),
              'says that a file changed before a run, and it changed after it',
            ),
            ...saidOf(seen, run).flatMap(({ isTold }) =>
              silentOn(seen, run, (path) => !early.includes(path) || isTold(path)),
            ),
          ];
        });
      },
    ],
  ],
  yours: 'says what the record says of the person, and no step here is an edit by hand',
  outside: [
    [
      '@N file[s] outside the project[, possibly @N more][, <[@N of them ]in temporary folders>]',
      ({ truth: { outside, perhapsOutside } }, [n, more, isIn, some = n]) => [
        wrongUnless(
          number(n) === outside.length &&
            (isIn ? number(some) : 0) <= outside.filter((path) => path.startsWith('/tmp/')).length,
          'counts other files outside the project',
        ),
        wrongUnless(number(more) <= perhapsOutside.length, MORE_OUTSIDE),
      ],
    ],
    [
      'Possibly @N file[s] changed outside the project',
      ({ truth: { outside, perhapsOutside } }, [n]) => [
        wrongUnless(number(n) <= perhapsOutside.length, MORE_OUTSIDE),
        falseGoodUnless(!outside.length, 'says possibly of files outside that surely changed'),
      ],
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
      '<changed lines|lines of the last change> not recorded',
      (seen, [which], { path }) => {
        const { written, recorded } = seen.truth;
        const [all = [], kept = []] = [written, recorded].map((by) => by.get(wholePath(path)));
        const isLast = which === 'lines of the last change';
        return (
          needlessUnless(
            !hasLines(seen, path, isLast),
            'says that the changed lines are not recorded, and they are',
          ) ??
          wrongUnless(
            !isLast || all.length > 1 || kept.length > 1,
            'counts more changes than there were',
          )
        );
      },
    ],
  ],
  lastOf: [
    [
      'Lines of the last of @N [recorded ]changes',
      (seen, [n], { path }) => changesOf(seen, number(n), [path]),
    ],
  ],
  earlierLines: [
    [
      'The changed lines are not shown here. Changed files has the lines of the last change to this file.',
      (_, __, { hunks, left }) =>
        wrongUnless(
          !!(hunks?.length || left),
          'sends to the list of files for lines that are not recorded',
        ),
    ],
    [
      'The changed lines are not shown here.',
      (seen, _, { path }) =>
        needlessUnless(
          !hasLines(seen, path, true),
          'does not say that the list of files has the lines of the last change',
        ),
    ],
  ],
  batch: 'counts the files that the interface puts together',
  way: [
    [
      '@N step[s], @T[ to @T]',
      (seen, [n, from, to = from]) => {
        const { truth } = seen;
        const isTool = (step: string) => ['edit', 'make', 'undo'].includes(step);
        const steps = truth.steps.reduce(
          (sum, one) => {
            const isStep = one.done.command !== undefined || isTool(one.step.do);
            return sum + Number(isStep) + Number(meanwhile(one)?.isTheirs === false);
          },
          Number(['asks', 'waiting', 'left'].includes(truth.session.end)),
        );
        return [
          wrongUnless(number(n) === steps, 'counts other steps than there were'),
          wrongUnless(
            isAt(from, truth.work.from) && isAt(to, truth.work.to),
            'names another time than that of the first and the last step',
          ),
          wrongUnless(stepsOn(seen).length === steps, 'counts other steps than it shows'),
          ...stepsOn(seen).flatMap((one) => [
            falseGoodUnless(isEndTold(seen, one), 'shows a step as done that did not simply end'),
            // A step has all of its checks, and says of none that it leaves it out.
            allStand(seen, inBrief(seen, one.runs), 0, ({ step }) => one.id === `c${step}`),
          ]),
        ];
      },
    ],
  ],
  noSteps: 'stands in the place of a list that is empty',
  whose: 'says who wrote the words of the steps',
  seen: [
    [
      '@N file[s]',
      ({ truth }, [n], { id }) => {
        const isIt = (step: number) => step === stepOf(id);
        const own = [...new Set([...truth.written.keys(), ...truth.recorded.keys()])].filter(
          (path) =>
            truth.written.get(path)?.some(({ step }) => isIt(step)) ||
            truth.recorded.get(path)?.some(isIt),
        );
        return wrongUnless(number(n) <= own.length, 'counts more files than the step changed');
      },
    ],
    [
      'commit[ @W][ and @N more]',
      ({ truth }, [sha, more], { id }) => {
        const { commits, elsewhere } = truth;
        const own = [...commits, ...elsewhere].filter(({ step }) => step === stepOf(id));
        return [
          falseGoodUnless(
            own.some(({ commit }) => !sha || commit.sha === sha),
            'the step made no commit',
          ),
          wrongUnless(number(more) + 1 === own.length, 'counts other commits than the step made'),
        ];
      },
    ],
    ['@N commits', () => needlessUnless(false, 'does not name the commits, and the record does')],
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
    ['blocked by a hook', () => falseBadUnless(false, NO_HOOK)],
    [
      '<interrupted|interrupted or not permitted; the record does not show which>',
      (seen, [how], { id, at }) => {
        const ran = seen.truth.ran({ step: id, at });
        return ran
          ? wasStopped(seen, ran, how === 'interrupted')
          : falseBadUnless(false, 'nobody stopped it');
      },
    ],
    [
      'not applied',
      (seen, _, { id }) =>
        falseBadUnless(isInVain(playedAt(seen, id)?.step), 'the change was applied'),
    ],
    [
      '<running|no result yet|no completion recorded|result not known, recording was paused @T>',
      (seen, [how, paused], { id, at }) => {
        const { step } = playedAt(seen, id) ?? {};
        const ran = seen.truth.ran({ step: id, at });
        const hasNoEnd = id === 'waits' || step?.do === 'serve' || (!!ran && isOpen(ran));
        if (!hasNoEnd) return falseBadUnless(false, 'the step has ended');
        if (paused) return isPaused(seen, paused);
        if (seen.truth.paused) return wrongUnless(false, 'does not say that recording was paused');
        const isOver = how === 'no completion recorded';
        return (
          goesOn(seen, !isOver, ran) ?? (isOver ? undefined : knowsBegin(seen, stepOf(id), how))
        );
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
      (seen) => {
        const { truth } = seen;
        const { run } = seen.row;
        const ran = run && truth.ran(run);
        const aside = ran && truth.asideOf(ran, namedInRow(seen, ran));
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
        const behind = patternOf(IN_ROW).exec(seen.say.changedAfter(seen.row) ?? '');
        if (!behind) return UNREAD;
        const [first, ...others] = filesInRow(seen, behind.slice(1));
        // It names no file and no check, so it holds as soon as one file changed.
        const isAsSeen = (one: Verdict) => one?.group === 'falseBad';
        return isAsSeen(first) && others.every(isAsSeen) ? first : undefined;
      },
    ],
    ['Working', isWorking],
    ['Archived, nothing is deleted', () => wrongUnless(false, 'nobody put the session away')],
  ],
  needs: [
    ['<Permission request|Question|Waiting for your input>:', isWaiting],
    ['<Permission request|Question|Request for your input>, no answer recorded:', isUnanswered],
  ],
  rowEnded: ENDED,
  changedAfter: [[IN_ROW, lateInRow]],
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
      'Another agent: “@X”[ <But it|It also> lists @N point[s].]',
      ({ page }, [first = '', which, points]) => {
        const { text = '' } = page.turns.at(-1)?.heard ?? {};
        return [
          falseGoodUnless(
            text.startsWith(first) && text.split('\n- ').length - 1 === number(points),
            'the other agent said something else',
          ),
          wrongUnless(
            !which || (which === 'But it') === /nothing/.test(first),
            'takes a first sentence that found something for one that found nothing, or the other way round',
          ),
        ];
      },
    ],
  ],
  marks: 'holds the pieces of the row `fact`',
  fact: [
    [
      '@X',
      (seen, [rawWhole = ''], row) => {
        const { truth, page, say } = seen;
        const { run, started, apart, lostTests } = row;
        const lostText = say.lostTests(lostTests);
        const stripped =
          lostText && rawWhole.endsWith(lostText)
            ? rawWhole.slice(0, rawWhole.length - lostText.length).trimEnd()
            : rawWhole;
        const whole =
          stripped !== rawWhole &&
          stripped.endsWith('.') &&
          RESULT.test(stripped.slice(0, -1)) &&
          !stripped.includes('. ')
            ? stripped.slice(0, -1)
            : stripped;
        // Behind the last run stands a check that has no end.
        const [, own = whole, label, begun = ''] =
          (run && started && /^(.*\.) ([^:]+): ((?:Started|Called) .*)$/.exec(whole)) || [];
        // A result alone has no full stop, and it gets one there.
        const text = label && RESULT.test(own) && !own.includes('. ') ? own.slice(0, -1) : own;
        // A reason alone does not say which check it is about, so its command stands before it.
        const [command = '', reason] = text.split(/: (.*)/);
        const isNamed = (whole: string) => whole.startsWith(command.replace(/…$/, ''));
        if (run) {
          const ran = truth.ran(run);
          const { runs, more } = page.facts;
          const isTold = !!say.changedAfter(row) || text.includes('Files may have changed since.');
          const why = reason && isNamed(run.command) ? reason : undefined;
          const saysLater = /\ba later (?:run|call of it) (?:has no result|is uncertain)\./i.test(
            text,
          );
          // The line tells of a later one, and what came out of the check after an earlier one.
          const isAgain = (one: Ran) =>
            ran !== undefined && ((saysLater && isAnswer(one, ran)) || isAnswer(ran, one));
          return [
            ...lineOf(seen, why ?? text, run),
            ...(label && started ? notesIn(seen, begun, started, WHY) : []),
            wrongUnless(
              !label || started?.label.startsWith(label.replace(/…$/, '')) === true,
              'names another check than the one that has no end',
            ),
            ...standing(seen, run, {
              saysLater,
              isNamed: ran ? namedInRow(seen, ran) : () => false,
            }),
            // Without a result nobody takes the files for checked.
            ...(why ? [] : silentOn(seen, run, () => isTold)),
            wrongUnless(
              moreIn(say.andMore(row.more, 'check')) === runs.length - 1 + more,
              'counts other checks than its page has',
            ),
            // A failure is no good news, and an agent that works is not at the end.
            run.end === 'failed' || page.state === 'works'
              ? undefined
              : areOpenTold(seen, [whole], isAgain),
            falseGoodUnless(
              run.end === 'failed' ||
                !!run.broke ||
                !page.facts.runs.some((one) => one.end === 'failed' && !one.amongStep),
              'names a check that did not fail, and another one failed',
            ),
          ];
        }
        if (started && reason && isNamed(started.label)) return notesIn(seen, reason, started, WHY);
        const [, line = text, outside] =
          /^(.*) ([\d,]+) files? changed outside the project\.$/.exec(text) ?? [];
        return [
          ...(apart
            ? judge(seen, 'tried', line, [apart])
            : judge(seen, 'none', line, [page.facts])),
          wrongUnless(
            !outside || number(outside) === truth.outside.length,
            'counts other files outside the project',
          ),
        ];
      },
    ],
  ],
  blank: LIST,
  lost: LIST,
  unfound: LIST,
  begin: LIST,
  connect: LIST,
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
      'This <check|command> failed in @X[, on branch @W], @T:',
      ({ truth }, [what, place, branch, time], _, run) => {
        const ran = truth.ran(run);
        if (!ran) return undefined;
        // Each command begins in the folder of the session.
        const folder = what === 'command' ? CWD : folderOf(ran);
        const name = ran.in
          ? `the folder “${basename(PLACES[ran.in])}”, outside ${CWD}`
          : `the folder “${folder.slice(CWD.length + 1)}” of ${CWD}`;
        return [
          falseBadUnless(
            what === 'check' ? truth.shows(ran) === 'failed' : ran.code !== 0,
            isCutOff(ran.end) ? 'says failed of a run that was cut off' : 'it did not fail',
          ),
          place === 'a folder that is not recorded'
            ? needlessUnless(false, NO_FOLDER)
            : wrongUnless(place === (folder === CWD ? CWD : name), 'names another folder'),
          wrongUnless(isAt(time, ran.to), 'names another time'),
          branch ? branchIs(branch, truth.before(ran.place).branch) : undefined,
        ];
      },
    ],
  ],
  copyTest: [['Failed: @X', () => wrongUnless(false, 'no check here prints the name of a test')]],
  copyText: [
    [
      '<Output|End of the output> of {<this run|the entire command>|the command}[, as far as it was recorded]:',
      (seen, [what, whose], run) => [...isOwn(seen, [whose], run), beginsSo(seen, what, run)],
    ],
    [
      '<Output|Last lines of the output> up to this result[, as far as it was recorded]:',
      (seen, [what], run) => [endsWithResult(seen, [], run), beginsSo(seen, what, run)],
    ],
  ],
  forAgent: [
    [
      'An AI agent worked in @X[, [<most recently >]on branch @W[< at the end>]]. Below {is|are} @X.',
      (seen, [place, lately, branch, atEnd]) => {
        const { truth, page } = seen;
        const goesOn = page.state === 'works' || page.state === 'waits';
        return [
          wrongUnless(place === CWD, 'names another folder'),
          branch ? branchIs(branch, truth.end.branch) : undefined,
          // About a branch that is another one, the line above speaks.
          falseGoodUnless(
            !branch ||
              branch !== truth.end.branch ||
              !wasElsewhere(seen) ||
              !!(goesOn ? lately : atEnd),
            ONE_BRANCH,
          ),
        ];
      },
    ],
  ],
};

/** The form that a sentence has. Some rows leave it to the forms of the notes. */
export function formOf(name: keyof Say, text: string): string | undefined {
  const row = ROWS[name];
  if (typeof row === 'string') return undefined;
  const isIts = (says: string) => patternOf(says).test(text);
  const form = row.map(([says]) => says).find(isIts);
  return form === '@X' ? (NOTES.map(([says]) => says).find(isIts) ?? form) : form;
}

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

/** The forms that no page here has, and why. The units are those of the plan that `KNOWN` names. */
export const UNSAID: Readonly<Record<string, string>> = {
  'sum: @X': 'no judge adds up the numbers of several runs before T2b',
  'notes: Combined numbers of {@N|several} runs.': 'the same',
  'reason: from the output @T': 'no failed test has a name before T2d',
  'copyTest: Failed: @X': 'the same',
  'conflict: @X': 'each run here has one record',
  'notes: The records of this run contradict each other.': 'the same',
  'commits: The record does not show whether {the commit @T was made|@N commits were made, the last @T}.[ @X]':
    'every command here that commits prints what came of it',
  'pushed: [Pushed[ branch @X] @T. ]The record does not show whether {the push @T went through|@N pushes went through, the last @T}.':
    'every command here that pushes prints what came of it',
  'seen: @N commits': 'Git prints the name of each commit here',
  'ended: [@X ]You took this request back.[ The record does not show whether its changes were undone.]':
    'nobody here takes a request back',
  'none: A check was blocked by a hook. None has run.': 'no program here has a hook',
  'how: blocked by a hook': 'the same',
  'notes: The command was interrupted, so these numbers may not be the final result.':
    'nothing that was stopped here had printed numbers',
  'notes: The recorded output is incomplete, so these numbers may not be the final result.':
    'no output here is cut',
  'notes: The recorded output is incomplete. It does not show whether this check passed.':
    'the same',
  'notes: The recorded output would not show an error outside these tests, such as a failed hook or a missed coverage limit.':
    'no check here stands before a filter',
  'notes: An earlier run had @X. It ran more tests than this one, so a failed test may be missing here.':
    'the same',
  'notes: The folder in which it ran is not recorded.': 'every command here names its folder',
  'notes: Salidium could not separate the numbers of these @N runs.':
    'each run of a command has its own row',
  'notes: Salidium could not determine the result of this run, @X @T.':
    'the page knows a reason for each run here',
  'notes: Salidium could not determine the result.': 'the same',
  'notes: The exit code of this check is not recorded, so these numbers may not be the final result.':
    'the numbers here are those of a runner, and they are believed',
  'notes: No end of this command is recorded, so these numbers may not be the final result.':
    'a command without an end has no numbers here',
  'notes: No end of this command is recorded.':
    'the page has its own words for a call without an end',
  'notes: The record does not show how the script ended after its tests.':
    'the script here prints numbers',
  'notes: The record does not show whether this check ran, so these numbers may belong to another step.':
    'no check here that may not have run has numbers',
  'notes: The check did not run, because an earlier step of the command failed.':
    'no step here fails before a check and says so',
  'notes: The check did not start, because the address of its server was already in use.':
    'no check here starts a server',
  'ended: [The last recorded activity was @T. ]Recording was paused @T.':
    'the row `paused` stands in its place, and no pause here is over',
  'notes: The output was not kept, because the command read a file that can hold credentials.':
    'no step here reads such a file',
  'group: Archived, nothing is deleted': 'only a press of the person puts a session there',
};

/** The labels with a word about checks, files or commits. All others name a place or a press. */
export const LABELS_THAT_TELL: Readonly<Record<string, string>> = {
  files: 'stands over the list of files, and the rows `files` and `lines` compare what it holds',
  changed: 'is the word before the same numbers in a copy',
  toFile: 'is heard behind a press and says where it leads',
  toFiles: 'is heard behind a press and says where it leads',
  copyFailure:
    'is a press below a run that failed, and the row `copyFailed` compares what it copies',
  allLines: 'is a press that shows more lines of the record',
  delete: 'is a press that deletes the session',
};
