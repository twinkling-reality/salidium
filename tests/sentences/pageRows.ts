import { basename } from 'node:path/posix';
import { copiedCommands, type Say } from '../../packages/core/src/facts/index.ts';
import type { After, Facts, Run, ShortRun } from '../../packages/protocol/src/index.ts';
import { changes, type Files } from './folderModel.ts';
import {
  allStand,
  backBy,
  branchIs,
  cameAfterAll,
  cameAfterLast,
  changedAgain,
  changesOf,
  commitAt,
  countOf,
  type Fault,
  falseBadUnless,
  falseGoodUnless,
  filesInRow,
  folderOf,
  isAnswer,
  isAt,
  isCutOff,
  isLike,
  isPutBack,
  isSaidIn,
  knowsFolder,
  LAST_RUN,
  LOOKED,
  lastCommit,
  lateInRow,
  linesOf,
  missingIn,
  NO_FOLDER,
  NOT_LAST,
  namesFile,
  namesRuns,
  namesTheirs,
  needlessUnless,
  number,
  patternOf,
  playedAt,
  resultOf,
  runsWith,
  type Said,
  type Seen,
  saidOf,
  silentOn,
  standing,
  stepsOn,
  UNREAD,
  unseenIn,
  type Verdict,
  wholePath,
  writersIn,
  wrongUnless,
} from './pageJudge.ts';
import { NOT_KNOWN, type Ran, shortName } from './pageTruth.ts';
import { planned, stepOf } from './record.ts';
import { CHECKS, CWD, FILES, output, PLACES, SERVER, type Step } from './session.ts';

/*
 * Every sentence that `packages/core/src/facts/words.ts` can make, with what has to hold for it. The
 * name of a row is the name of its function there. In a form `@N` is a number, `@T` a time, `@W` a
 * word and `@X` any words. What stands in square brackets may be missing, and of words in curly ones
 * one stands there. The row gets what stands at these signs, and between `<` and `>`. A function that
 * needs no row has the reason instead. What its words claim is said once, here, and `pageJudge.ts`
 * knows whether it holds.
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
const isPaused = ({ truth }: Seen, time: string | undefined) =>
  wrongUnless(
    !!truth.paused && isAt(time, truth.paused),
    'says that recording was paused then, and it was not',
  );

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
/** What has no end yet goes on as long as the agent works. Later nobody knows it. */
const goesOn = ({ truth: { session } }: Seen, says: boolean) =>
  wrongUnless(
    (session.end === 'working') === says,
    says ? 'says that it goes on, and the agent does not work' : 'does not say that it goes on',
  );
const cutOff = (ran: Ran, end: string) =>
  needlessUnless(ran.end === end, 'says that a run was cut off, and it was not');
const unknown = ({ truth }: Seen, ran: Ran) =>
  needlessUnless(
    truth.resultsOf(ran).includes(NOT_KNOWN),
    'says that no result is known, and the record shows one',
  );
/** Whether a later run of the same check came to no result: surely, or as far as one can see. */
const hasLater = ({ truth }: Seen, ran: Ran | undefined, isSure: boolean) =>
  truth.runs.some((one) => {
    const results = truth.resultsOf(one);
    const isIt = isSure ? results[0] === NOT_KNOWN : results.includes(NOT_KNOWN);
    return !!ran && isAnswer(one, ran) && isIt;
  });
/** The title over the runs of a page. */
function areLast(seen: Seen, what: string | undefined, n: number, { runs, more }: Facts) {
  const some = (isSure: boolean) => runs.some((run) => hasLater(seen, seen.truth.ran(run), isSure));
  return [
    wrongUnless(n === runs.length + more, 'counts other checks than it lists'),
    what === 'run'
      ? falseGoodUnless(!some(true), NOT_LAST)
      : needlessUnless(some(false), 'says that a later run has no result, and none is there'),
    allStand(seen),
    ...runs.flatMap((run) => standing(seen, run)),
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
    '{Running|No result} since @T.',
    (seen, [time], ran) => began(seen, ran, time) ?? goesOn(seen, true),
  ],
  [
    '{Started|Called} @T. No completion is recorded.',
    (seen, [time], ran) => began(seen, ran, time) ?? goesOn(seen, false),
  ],
  [
    '{Started|Called} @T. Its result is not known: recording was paused @T.',
    (seen, [time, paused], ran) => began(seen, ran, time) ?? isPaused(seen, paused),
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
        // One that began before and has no end can still have written.
        writersIn(seen).some(
          ({ step }) =>
            step >= ran.step ||
            seen.truth.runs.some((one) => one.step === step && isOpen(seen, one)),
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
    'A later run has no result.',
    (seen, _, ran) => falseBadUnless(hasLater(seen, ran, false), 'every later run has a result'),
  ],
];
const NOTES = [AMONG, SUM, JOINED, PARTLY, PART, BROKE, CONFLICT, PLACE, WHY, LATER].flat();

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

const isNew = ({ truth }: Seen, path: string) =>
  wrongUnless(!truth.begin.files.has(wholePath(path)), 'calls a file new that was there');

/** An edit that found no such lines. */
const isInVain = (step: Step | undefined) => step?.do === 'edit' && step.fails === true;

/** The runs under which a line stands that has such a list. */
const withList =
  (name: 'perhaps' | 'shared' | 'wrote' | 'others', list: readonly unknown[], since?: string) =>
  ({ after, since: own }: { after: After; since?: string }) =>
    isLike(after[name], list) && own === since;
/** The steps from which on a line about later commands counts: that of each run it is about. */
const stepsAfter = (seen: Seen, isLater: boolean, isIt: ReturnType<typeof withList>) =>
  isLater ? runsWith(seen, isIt).map(({ step }) => step) : [0];

/* The words by which a line names the runs above it. */
const SINCE = '{after this run|after these @N runs|after the run @T}';
const OR_LATER = '{later|after these @N runs|after the run @T}';

/* Why a function needs no row. */
const TIME = 'gives a time its form, and the rows of what stands beside it compare the time';
const SPEAKS = 'says who speaks and when, and nothing of checks or files';
const AGENT = 'is about the question to another agent';
const PRESS = 'answers a press in the interface';
const LIST = 'is about the list and not about a session';
const QUOTED = 'says how much of a quoted text is there';
const WRITTEN = 'is about the explanation that a model wrote';
const NOT_LOCATED = 'stands there when the daemon found the files in another working tree';

const PUT_BACK = '<put back or removed|put back|removed>';
const BACK_TOO = '[{ and|, @N of them} possibly {put back|removed|put back or removed}]';
const IN_ROW = `@X <changed or deleted|changed|deleted> after ${LAST_RUN}[<, and some of them| and> may have been ${PUT_BACK}]`;

export const ROWS: Rows = {
  clock: TIME,
  day: TIME,
  moment: TIME,
  listed: TIME,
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
      'The agent is working. {Running|No result} since @T: @X.',
      (seen, [time, command = '']) => [isWorking(seen, []), areServers(seen, command, time)],
    ],
  ],
  silent: [['No answer is recorded.', isOver]],
  ended: ENDED,

  lastRun: [
    ['Last <run|run with a result>', (seen, [what], facts) => areLast(seen, what, 1, facts)],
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
      'These @N [passed ]runs may have covered only a part of the tests.',
      (seen, [n], runs) => [
        wrongUnless(number(n) === runs.length, 'counts other runs than it stands under'),
        ...runs.flatMap((run) => notesIn(seen, PARTIAL, run)),
      ],
    ],
    [
      'These @N [passed ]runs took place <in the folder “@X”|in another folder, “@X”|in several folders>.',
      (seen, [n, place], runs) => [
        wrongUnless(number(n) === runs.length, 'counts other runs than it stands under'),
        ...runs.flatMap((run) => notesIn(seen, `Run ${place}.`, run)),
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
    [
      '<Output|End of the output> of @X',
      (seen, [what, whose], run) => [isOwn(seen, [whose], run), beginsSo(seen, what, run)],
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
      `Changed ${SINCE}${BACK_TOO}`,
      (seen, said, after, since) => {
        const files = after.changed.filter((one) => !one.gone);
        const [n] = said.slice(2);
        return [
          ...cameAfterAll(seen, said, { after, since }, files),
          wrongUnless(
            !n || number(n) === files.filter((one) => one.back).length,
            'counts other files that may have been put back than it lists',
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
      'Referenced by {commands|a later command|a command {after these @N runs|after the run @T}}. Whether {it was|they were} changed is not recorded.',
      (seen, said, list, isLater, since) => [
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
      (seen, said, list = [], _, since) => [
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
      `{Executed ${OR_LATER} and may|May} have modified files.`,
      (seen, said, list, isLater, since) => {
        const isIt = withList('wrote', list, since);
        /** A command without an end may still write. */
        const goesOn = (step: number) =>
          seen.truth.runs.some((ran) => ran.step === step && isOpen(seen, ran));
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
        return [namesRuns(seen, isIt, said), ...verdicts];
      },
    ],
  ],
  other: [
    [
      `Changed ${OR_LATER} by {another session|@N other sessions} in this folder, most recently @T.`,
      (seen, [n, at, by = '1', time], list, _, __, since) => {
        const { theirs } = seen.truth;
        const runs = runsWith(seen, withList('others', list, since));
        const named = theirs.filter((one) => list.some(({ path }) => path === one.path));
        const last = named.map(({ at }) => at).sort();
        return [
          namesRuns(seen, withList('others', list, since), [n, at]),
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
        const inTime = truth.runs.flatMap((ran) =>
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
      '<A number in a test file was|Numbers in test files were> changed',
      ({ truth }, [which = ''], { numbers }) => [
        wrongUnless(which.startsWith('A') === (numbers.length === 1), 'counts other numbers'),
        ...numbers.flatMap(({ path: below, before, now }) => {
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
              'says that a number changed that is the old one',
            ),
            wrongUnless(
              first === last || last === now,
              'quotes a line as the present one that was changed again since',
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
      '{@N file[s][, <[@N ]new>][, <[@N ]deleted>][, <[@N ]possibly put back>][, <[@N ]possibly removed>][, possibly @N more]|possibly @N file[s]}',
      (seen, [n, ...said], sum) => {
        // Of a single file it says only the word.
        const [made, gone, back, lost] = [0, 2, 4, 6].map((i) =>
          said[i] ? number(said[i + 1] ?? '1') : 0,
        ) as [number, number, number, number];
        const more = number(said[8] ?? said[9]);
        return countOf(seen, { n: number(n), made, gone, back, lost, more }, sum);
      },
    ],
  ],
  newOrGone: [
    [
      'new[, possibly <put back|removed>][, @N changes]',
      (seen, [how, n], { path }) => [
        isNew(seen, path),
        how ? isPutBack(seen, path, how === 'removed') : undefined,
        ...(n ? changesOf(seen, number(n), [path]) : []),
      ],
    ],
    [
      'deleted[, possibly <put back|removed>][, @N changes]',
      (seen, [how, n], { path }) => [
        how
          ? isPutBack(seen, path, how === 'removed')
          : falseBadUnless(
              !seen.truth.end.files.has(wholePath(path)),
              `calls a file deleted that is there: ${backBy(seen.truth, wholePath(path))}`,
            ),
        ...(n ? changesOf(seen, number(n), [path]) : []),
      ],
    ],
    [
      'possibly <put back|removed>[, @N changes]',
      (seen, [how, n], { path }) => [
        isPutBack(seen, path, how === 'removed'),
        ...(n ? changesOf(seen, number(n), [path]) : []),
      ],
    ],
    ['@N changes', (seen, [n], { path }) => changesOf(seen, number(n), [path])],
  ],
  putBack: [
    [
      'Possibly <put back|removed> by a later command.',
      (seen, [how], { path, back }) => {
        const taken = seen.truth.takenBy(wholePath(path));
        return (
          isPutBack(seen, path, how === 'removed') ??
          wrongUnless(
            taken.some(({ step }) => step === stepOf(back)),
            'leads to another command than the one that did it',
          )
        );
      },
    ],
  ],
  folder: NOT_LOCATED,
  movedFrom: 'names the old path out of the record, and no step here moves a file',
  noFiles: [
    [
      'No file changes [<in the project|in this folder> ]are recorded.',
      ({ truth }, [isInside]) =>
        falseGoodUnless(
          (!!isInside || !truth.outside.length) &&
            ![...truth.recorded].some(([path, steps]) => {
              const last = truth.written.get(path)?.at(-1);
              return last && steps.includes(last.step) && truth.linesOf(path).added > 0;
            }),
          'says that no change is recorded, and one is',
        ),
    ],
  ],
  lines: [
    [
      '[at least ][+@N][ ][−@N][ line[s]][ in @N changes]',
      (seen, said, of) => linesOf(seen, said.map(number), of),
    ],
  ],
  maybe: [
    [
      '[At least ]@N {command|step}[s] may have modified more files.',
      (seen, [n]) => [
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
      '{ran|used} @N times',
      (seen, [n], { what }) => {
        // A script is named without its program. Where the output goes stands there or not.
        const nameOf = (command: string) => command.replace(/^python3 | >.*/g, '');
        const same = writersIn(seen).filter(({ command }) => nameOf(command) === nameOf(what));
        return wrongUnless(
          number(n) <= same.length,
          'counts more runs of the command than there were',
        );
      },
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
  commit: [['{Commit @W|A commit}, @T.', (seen, [sha, time]) => commitAt(seen, sha, time)]],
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
        const left = later.filter(
          ([path]) => since?.get(path) !== truth.end.files.get(path),
        ).length;
        return [
          wrongUnless(
            number(n) <= later.length,
            namesTheirs(truth, ({ step }) => step > last.step)
              ? 'counts a change of another session'
              : 'counts more files than were changed',
          ),
          wrongUnless(
            number(n) <= left || number(n) > later.length,
            'counts a file that is as in the commit',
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
        const { done, after } = truth.steps[truth.stepAt(time)] ?? {};
        return (
          wrongUnless(!!done?.command?.includes('git push'), 'names a time without a push') ??
          falseGoodUnless(
            after?.server === after?.head,
            'says pushed, and the server has no such commit',
          )
        );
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
      '@N file[s] outside the project[, <[@N of them ]in temporary folders>]',
      ({ truth: { outside } }, [n, isIn, some = n]) =>
        wrongUnless(
          number(n) === outside.length &&
            (isIn ? number(some) : 0) <= outside.filter((path) => path.startsWith('/tmp/')).length,
          'counts other files outside the project',
        ),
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
      ({ truth }, [which], { path: below }) => {
        const path = wholePath(below);
        const all = truth.written.get(path) ?? [];
        const by = which === 'changed lines' ? all : all.slice(-1);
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
      'Lines of the last of @N changes',
      (seen, [n], { path }) => changesOf(seen, number(n), [path]),
    ],
  ],
  earlierLines: [
    [
      'The changed lines are not shown here. Changed files has the lines of the last change to this file.',
      (seen) =>
        stepsOn(seen)
          .flatMap((step) => changedAgain(seen.page, step) ?? [])
          .map((file) =>
            wrongUnless(!!file.hunks, 'sends to the list of files for lines that are not recorded'),
          ),
    ],
  ],
  batch: 'counts the files that the interface puts together',
  way: [
    [
      '@N step[s], @T[ to @T]',
      ({ truth }, [n, from, to = from]) => {
        const isTool = (step: string) => ['edit', 'make', 'undo'].includes(step);
        const steps = truth.steps.reduce(
          (sum, { step, done }) => {
            const isStep = done.command !== undefined || isTool(step.do);
            return (
              sum + Number(isStep) + Number(step.do === 'check' && !!step.during && !step.whose)
            );
          },
          Number(['asks', 'waiting', 'left'].includes(truth.session.end)),
        );
        return [
          wrongUnless(number(n) === steps, 'counts other steps than there were'),
          wrongUnless(
            isAt(from, truth.work.from) && isAt(to, truth.work.to),
            'names another time than that of the first and the last step',
          ),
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
      '<running|no result yet|no completion recorded|result not known, recording was paused @T>',
      (seen, [how, paused], { id, at }) => {
        const { step } = playedAt(seen, id) ?? {};
        const ran = seen.truth.ran({ step: id, at });
        const hasNoEnd = id === 'waits' || step?.do === 'serve' || (!!ran && isOpen(seen, ran));
        return (
          falseBadUnless(hasNoEnd, 'the step has ended') ??
          (paused ? isPaused(seen, paused) : goesOn(seen, how !== 'no completion recorded'))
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
        const { run, started, apart, late } = row;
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
      (seen, [what, whose], run) => [isOwn(seen, [whose], run), beginsSo(seen, what, run)],
    ],
    [
      '<Output|Last lines of the output> up to this result[, as far as it was recorded]:',
      (seen, [what], run) => [endsWithResult(seen, [], run), beginsSo(seen, what, run)],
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

/** The form that a sentence has. */
export function formOf(name: keyof Say, text: string): string | undefined {
  const row = ROWS[name];
  if (typeof row === 'string') return undefined;
  return row.map(([says]) => says).find((says) => patternOf(says).test(text));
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
