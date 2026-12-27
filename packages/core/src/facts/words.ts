import type {
  After,
  Apart,
  ChangedFile,
  End,
  Facts,
  FileSum,
  Files,
  Found,
  Hunk,
  LostTest,
  NamedFiles,
  OtherChange,
  PageCommit,
  PageTurn,
  PageWay,
  Run,
  RunFolder,
  Said,
  SessionPage,
  SessionRow,
  ShortRun,
  Waits,
  WayHelper,
  WaySaid,
  WayStep,
  Why,
  Words,
  Wrote,
} from '@salidium/protocol';
import { isAddedUp } from './addedUp.ts';
import {
  type AnswerPart,
  countWords,
  cut,
  inOneLine,
  LONG_REQUEST,
  plain,
  visible,
} from './answerText.ts';
import type { RowGroup } from './rowOf.ts';
import { cameLater } from './runGroups.ts';
import { sumOfOthers } from './theirs.ts';

declare const made: unique symbol;
/**
 * A sentence of Salidium. Only this file makes one, so a sentence that somebody writes elsewhere
 * does not compile where the page, the terminal or a tool prints one. All other words are quoted:
 * from the person, an agent or a program that ran.
 *
 * Each function looks for itself whether its sentence may stand, and gives nothing when it may not.
 * A sentence says what is recorded. It judges nothing, and it names what is not known. What is
 * quoted in it can come from a hostile folder, so no sign in it is hidden.
 */
export type Sentence = string & { readonly [made]: true };
const s = (text: string) => visible(text) as Sentence;

/** `bad`: a run printed it as failed. It is the only thing on the page that has a colour. */
export interface Mark {
  text: Sentence;
  bad?: true;
}

declare const shown: unique symbol;
/**
 * A time whose day the reader sees already at this place, so that a clock is enough. Only `shown`,
 * `shownOver` and `shownAt` give one. Any other time would leave out a day that nobody sees.
 */
export type Shown = string & { readonly [shown]: true };

const PROGRAMS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'salidium/opencode': 'OpenCode',
};
const APPS: Array<[part: string, name: string]> = [
  ['claude-desktop', 'Claude Desktop'],
  ['codex-desktop', 'Codex Desktop'],
  ['vscode', 'VS Code'],
  ['cursor', 'Cursor'],
  ['zed', 'Zed'],
];
export const programName = (program: string): string => PROGRAMS[program] ?? program;
const appName = (app = '') =>
  APPS.find(([part]) => app.toLowerCase().replace(/[_ ]/g, '-').includes(part))?.[1];

const grouped = new Intl.NumberFormat('en-GB');
/** A number of things, as it is read: 5,000. */
const num = (n: number) => grouped.format(n);
/** `vitest run` says itself that it is a run. */
const runOf = (check: string, runs = 1) => {
  const [name, more] = [cut(check, 60), runs > 1];
  if (check.endsWith(' run')) return more ? `${num(runs)} ${name}s` : name;
  return `${more ? `${num(runs)} runs` : 'run'} of ${name}`;
};
const many = (n: number, one: string) => `${num(n)} ${n === 1 ? one : `${one}s`}`;
/** What became of files that a command may have put back. New ones are gone then: all or some. */
const undone = (lost?: 'all' | 'some') =>
  lost === 'all' ? 'removed' : lost ? 'put back or removed' : 'put back';
const both = (list: readonly string[]) =>
  list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list.join('');
/** The files of a sentence, by their paths. */
const byName = ({ files, paths }: NamedFiles) =>
  both([
    ...paths.map(inOneLine),
    ...(files > paths.length ? [`${num(files - paths.length)} more`] : []),
  ]);
/** Where a command may have changed more, only what is recorded is counted. */
const changesOf = (n: number, isLeast = false) => many(n, isLeast ? 'recorded change' : 'change');
/** The numbers of a run, without a part that is zero. The space in them never breaks. */
const numbers = ({ counts }: Pick<ShortRun, 'counts'>): Mark[] =>
  (['passed', 'failed', 'skipped'] as const).flatMap((kind) =>
    counts?.[kind]
      ? [
          {
            text: s(`${num(counts[kind])}\u00a0${kind}`),
            ...(kind === 'failed' ? { bad: true as const } : {}),
          },
        ]
      : [],
  );
const results = (run: ShortRun): Mark[] => {
  const list = numbers(run);
  // A file of tests that did not start has no failed test, and the run failed all the same.
  if (run.end === 'failed' && !run.counts?.failed)
    return [{ text: s('failed'), bad: true }, ...list];
  if (list.length) return list;
  return [{ text: s(run.end === 'passed' ? 'passed' : 'no result recorded') }];
};
const result = (run: ShortRun) =>
  s(
    results(run)
      .map((one) => one.text)
      .join(', '),
  );

/** Names of places, presses and keys. They say nothing about a session. */
const labels = {
  // Places
  files: 'Changed files',
  way: 'Activity',
  why: 'Explanation',
  // Its two parts. It speaks of the time at which it was written.
  happened: 'What happened',
  atThatTime: 'State at that time',
  earlier: 'Earlier requests',
  changed: 'Changes',
  git: 'Git',
  steps: 'Steps',
  plan: 'Plan',
  agent: 'Agent',
  /** A step whose command holds the text of a program, and nothing says what it does. */
  script: 'Script',
  // Presses
  sessions: 'Sessions',
  next: 'Next',
  putAway: 'Archive',
  takeBack: 'Restore',
  ask: 'Ask another agent',
  stop: 'Stop',
  copyQuestion: 'Copy the question',
  copyAnswer: 'Copy the answer',
  copyFailure: 'Copy the failure',
  copySetup: 'Copy the setup request',
  copied: 'Copied',
  close: 'Do not show this again',
  find: 'Search all sessions',
  waitsFirst: 'Needs attention first',
  byProject: 'By project',
  allLines: 'Show all changed lines',
  reload: 'Reload the page',
  skip: 'Skip to the session',
  loading: 'Loading session',
  loadingList: 'Loading sessions',
  noSessions: 'No sessions yet',
  /** The mark of a paired device. */
  readOnly: 'Companion, read-only',
  // Said to those who hear the page instead of seeing it
  bar: 'This page',
  another: 'Another agent',
  recorded: 'Recorded by Salidium',
  table: 'Table',
  output: 'Output',
  command: 'Command',
  code: 'Code',
  toCopy: 'The text to copy',
  // Behind the words of a press: where it leads. It is heard and not seen.
  toStep: 'go to this step',
  toWay: 'go to Activity',
  toFile: 'go to its changed lines',
  toFiles: 'go to Changed files',
  toPart: 'go to this part of the answer',
  toEarlier: 'go to Earlier requests',
  toRaw: 'show the raw record',
  // Behind "Do not show this again"
  ofHelp: 'the note about shaded boxes',
  ofWords: 'the explained terms',
  // Behind More
  more: 'More',
  // Each says what a press does now
  light: 'Light',
  dark: 'Dark',
  showList: 'Show the list',
  hideList: 'Hide the list',
  /** With a mark while they are on. */
  keys: 'Keyboard shortcuts',
  copyRecord: 'Copy the recorded facts',
  copyForAgent: 'Copy for an agent',
  raw: 'Raw record',
  map: 'Project map',
  save: 'Save as a file',
  settings: 'Settings',
  delete: 'Delete this session',
  explorer: 'Explorer',
  documentation: 'Documentation',
  // Keys
  keyMove: 'next, previous',
  keyList: 'list',
  keyAway: 'archive',
  keyOpenAll: 'expand all',
  keyClose: 'close',
  keyOpen: 'open',
  keyFind: 'search',
  keyEmpty: 'clear the search',
} as const;
export const LABELS = labels as { readonly [name in keyof typeof labels]: Sentence };

/** Its first sentence when nothing is missing. The question asks for these words. */
const CALM = 'I found nothing missing from what you asked for.';

/**
 * Words that not everybody knows. Each is explained only in the forms and beside the words that make
 * its meaning certain. Where another meaning is possible, as in a skipped file or a commit of a
 * database, it stays unexplained.
 */
const EXPLAINED: Array<[word: string, forms: string, meaning: string]> = [
  [
    'idempotency key',
    'idempotency keys?',
    'A unique value sent with a request, so that a repeated request takes effect only once.',
  ],
  [
    'EDI',
    'EDI',
    'Electronic Data Interchange: standardized formats in which companies exchange orders, invoices and similar documents.',
  ],
  ['dedup', 'dedup\\w*', 'Deduplication: removing repeated copies of the same data.'],
  [
    'compaction',
    'compaction',
    'Rewriting stored data so that it contains only what is still needed.',
  ],
  [
    'stderr',
    'stderr',
    'Standard error: the stream to which a program writes warnings and errors, separate from its results.',
  ],
  [
    'snapshot test',
    'snapshot tests?',
    'A test that compares an output with a stored one. It fails when they differ.',
  ],
  [
    'flaky test',
    'flak(?:y|ey) (?:\\w+ )?tests?|tests? (?:is|are|was|were) flak(?:y|ey)',
    'A test that passes in some runs and fails in others although nothing was changed.',
  ],
  [
    'skipped',
    '\\d+ passed[^.\\n]{0,40} \\d+ skipped|\\d+ (?:skipped tests?|tests? (?:(?:is|are|was|were) )?skipped)',
    'A test that was excluded from the run. It neither passed nor failed.',
  ],
  [
    'baseline',
    'baseline (?:results?|runs?|measurements?)|(?:against|compared (?:with|to)) (?:the |a )?baseline',
    'The result measured before a change, used for comparison.',
  ],
  [
    'end-to-end test',
    'end-to-end tests?',
    'A test that exercises the complete system the way a user would.',
  ],
  [
    'gitignored',
    'gitignored?',
    'Excluded from Git by a rule in .gitignore, so it is not part of any commit.',
  ],
  ['changelog', 'changelog', 'The list of changes in each version.'],
  ['JSON', 'JSON', 'A text format for structured data that programs exchange.'],
  ['CSV', 'CSV', 'A text format for tables, with one line for each row.'],
  [
    'commit',
    [
      '(?:git|an?|the|this|one|each|every|no|last|first|\\d+) commits?(?! (?:an?|the|of) )',
      'commit [0-9a-f]{7,40}',
      'uncommitted (?:changes?|files?|work)',
      '(?:changes?|work|fix(?:es)?|code|files?|nothing|everything) (?:is|are|was|were|has been|have been) (?:(?:not|now|also|all|already) )*committed',
      'committed (?:and|or) pushed',
    ].join('|'),
    'A saved state of the project in Git, with a message. Before a commit, a change exists only in the files.',
  ],
];

/** Why no other agent can be started from here. The question can be copied instead. */
const because = ({ because, file }: SessionPage['ask']): string => {
  switch (because) {
    case 'no-file':
      return 'This conversation is not stored in a file that another agent could read.';
    case 'no-program':
      return 'Claude Code was not found on this computer, so no other agent can be started from here.';
    case 'no-lock':
      return 'The installed version of Claude Code cannot be restricted to reading, so no other agent is started from here.';
    case 'wide-folder':
      return 'The session worked in your home folder or above it, so no other agent is started there.';
    case 'no-folder':
      return 'The folder of this session was not found, so no other agent can be started there.';
    case 'no-calls':
      return 'Salidium is set to make no model calls, so no other agent is started from here.';
    case 'local-only':
      return 'Salidium is set to use local models only, so no other agent is started from here.';
    case 'not-this-program':
      return 'Salidium can start another agent only for sessions of Claude Code.';
    case 'not-here':
      return 'Salidium cannot start another agent on this operating system.';
    case 'held-back':
      return 'Claude Code opens no files below a folder whose name contains “~” and a digit, or ends with a dot or a space. There is one here, so no other agent is started.';
    case 'other-service':
      return 'Claude Code is configured for another service on this computer. An agent started from here would not use it, so none is started.';
    default:
      return file
        ? 'No other agent can be started from here.'
        : 'This conversation is not stored in a file that another agent could read.';
  }
};

/** Where nobody knows which step of a command failed, all of it stands there and not one check. */
export const isOfCommand = ({ among, broke }: Pick<Run, 'among' | 'broke'>): boolean =>
  among !== undefined || broke === 'command';

type Outside = NonNullable<Files['outside']>;
/** What the programs of agents keep for themselves. */
const ofPrograms = (own: NonNullable<Outside['own']>) =>
  own.map((one) => `${many(one.files, 'file')} of ${programName(one.program)}`);
type Trees = Outside['trees'];
/** So many of the files outside of this folder lie in other working trees of the project. */
const inTrees = (trees: Trees): number => (trees ? trees.files + trees.perhaps : 0);
const besides = ({ files, perhaps, names, more = 0 }: NonNullable<Trees>): string => {
  const sure = files && many(files, 'file');
  const maybe = perhaps && `possibly ${sure ? `${num(perhaps)} more` : many(perhaps, 'file')}`;
  const list = both([...names.map((one) => `“${one}”`), ...(more ? [`${num(more)} more`] : [])]);
  const where = names.length + more > 1 ? 'other folders' : 'another folder';
  return `${both([sure, maybe].flatMap((one) => one || []))} in ${where}, ${list}`;
};

const missing = (n: number) =>
  n
    ? `${many(n, 'character')} ${n === 1 ? 'is' : 'are'} missing here in the record.`
    : 'A part of the text is missing here in the record.';

/**
 * A recorded text to copy. A hole in it has a line of its own, or its two sides would read as one
 * sentence, and so has the rest that is not here.
 */
export function textOf({ text, gap, left }: Words): string {
  const whole = gap
    ? `${text.slice(0, gap.at).trimEnd()}\n[${missing(gap.n)}]\n${text.slice(gap.at).trimStart()}`
    : text;
  return left ? `${whole.trimEnd()}\n[${many(left, 'more character')} in the record.]` : whole;
}

/** What the agent wrote as its answer, with what it added later. */
export const reportOf = ({ answer, later }: PageTurn): string =>
  [answer, ...later].flatMap((one) => (one ? [textOf(one)] : [])).join('\n\n');

/** What ran, when, what came out of it, or why nothing did. */
type Plain =
  | 'check'
  | 'command'
  | 'at'
  | 'end'
  | 'counts'
  | 'why'
  | 'since'
  | 'left'
  | 'paused'
  | 'among'
  | 'amongMore'
  | 'amongStep'
  | 'half'
  | 'tool'
  | 'later';
/**
 * What limits the result of a run: its sentence on the page, and its words in one line with the
 * result, which stand in brackets behind it, right behind it, or as a sentence after it.
 */
interface Limit {
  page?: string;
  line: string;
  as: 'note' | 'behind' | 'after';
}
/**
 * Each field of `ShortRun` that is not plain needs its words here, else this does not compile. So
 * the list, an earlier request and a step never say more than the page says of the same run.
 */
type Limits = {
  readonly [name in Exclude<keyof ShortRun, Plain> | 'partly']: Limit | undefined;
};

const inFolder = ({ name, inside, several }: RunFolder) => {
  if (several) return 'in several folders';
  if (!name) return inside ? 'in the folder of the session' : 'in a folder that is not recorded';
  return inside ? `in the folder “${name}”` : `in another folder, “${name}”`;
};
/** The run of a check. Its folder stands there when its name alone could mean another one. */
const runIn = (check: string, where?: RunFolder, runs?: number) =>
  `${runOf(check, runs)}${where ? ` ${inFolder(where)}` : ''}`;

type Late = Pick<ChangedFile, 'late' | 'lateAgain' | 'lateApart' | 'lateWhere' | 'lateRuns'>;
/** Which of the runs of a check is meant when a later one has no result, or looked at other files. */
const whichLast = (again?: true, apart?: true) =>
  `last ${again ? 'completed ' : ''}${apart ? 'regular ' : ''}`;
/** The run with a result after which a file changed, or those that nobody can tell apart. */
const lastRun = ({ late = '', lateAgain, lateApart, lateWhere, lateRuns }: Late) =>
  `${whichLast(lateAgain, lateApart)}${runIn(late, lateWhere, lateRuns)}`;

/** Of a run without a result for one of these reasons nobody can say that it ran. */
const mayNotHaveRun = (why: Why | undefined): boolean =>
  why === 'maybe-refused' ||
  why === 'not-reached' ||
  why === 'port-in-use' ||
  why === 'absent' ||
  why === 'maybe-skipped';

/** What is said of numbers that were printed, when nobody knows whether they are the result. */
const ofNumbers = (why: Why | undefined): string => {
  switch (why) {
    case 'result-shared':
      return 'The record does not show whether this check or another step of the command printed these numbers.';
    case 'failure-shared':
      return 'The command printed a failure, and the record does not show whether it belongs to this check.';
    case 'script-goes-on':
      return 'The record does not show how the script ended after these results.';
    case 'maybe-skipped':
      return 'The record does not show whether this check ran, so these numbers may belong to another step.';
    case 'timeout':
      return 'The command exceeded its time limit, so these numbers may not be the final result.';
    case 'broken':
      return 'The command was interrupted, so these numbers may not be the final result.';
    case 'no-end':
      return 'No end of this command is recorded, so these numbers may not be the final result.';
    case 'exit-hidden':
      return 'The exit code of this check is not recorded, so these numbers may not be the final result.';
    case 'tests-only':
      return 'The recorded output would not show an error outside these tests, such as a failed hook or a missed coverage limit.';
    default:
      return 'The recorded output is incomplete, so these numbers may not be the final result.';
  }
};

/** A later run may have printed numbers, and then it is not without a result. */
const laterRun = ({ again, later }: ShortRun): string | undefined => {
  const isCall = later ? later === 'call' : mayNotHaveRun(again?.why);
  const which = `later ${isCall ? 'call of it' : 'run'}`;
  if (!later && again && numbers(again).length > 0) return `The result of a ${which} is uncertain.`;
  return later || again ? `A ${which} has no result.` : undefined;
};

/** What limits a result, in the order in which it is read. */
const limitsOf = (run: ShortRun): Limits => {
  const { broke, part, conflict, sum, where, end, counts, why, byPerson, before } = run;
  const summed = `${sum && sum > 1 ? sum : 'several'} runs`;
  const partly = ofNumbers(why);
  const contrary = 'The records of this run contradict each other.';
  const after = laterRun(run);
  const more = `An earlier run had ${numbers({ counts: before })
    .map(({ text }) => text)
    .join(', ')}. It ran more tests than this one, so a failed test may be missing here.`;
  return {
    // Which tests there are is not recorded: a pattern or a script may well take all of them.
    part: part && {
      page: 'This run may have covered only a part of the tests.',
      line: 'possibly partial',
      as: 'note',
    },
    sum:
      sum === undefined
        ? undefined
        : { page: `Combined numbers of ${summed}.`, line: `${summed} combined`, as: 'note' },
    runs:
      run.runs && counts
        ? {
            page: `Salidium could not separate the numbers of these ${num(run.runs)} runs.`,
            line: `${num(run.runs)} runs`,
            as: 'note',
          }
        : undefined,
    byPerson: byPerson && {
      page: 'You ran this, not the agent.',
      line: 'run by you',
      as: 'note',
    },
    // That it ran there is not said of one that did not.
    where:
      where && !mayNotHaveRun(why)
        ? {
            page:
              where.name || where.several
                ? `Run ${inFolder(where)}.`
                : 'The folder in which it ran is not recorded.',
            line: ` ${inFolder(where)}`,
            as: 'behind',
          }
        : undefined,
    broke: broke && {
      page: 'The command itself reported an error.',
      line: ', but the command reported an error',
      as: 'behind',
    },
    // Numbers were printed, and nobody knows whether they are the result. Of no tests they are.
    partly:
      end === 'unknown' && counts && !conflict && why !== 'empty'
        ? { page: partly, line: partly, as: 'after' }
        : undefined,
    before: before && { page: more, line: more, as: 'after' },
    conflict: conflict && { page: contrary, line: contrary, as: 'after' },
    // The page says when, and why that run has none.
    again: after ? { line: after, as: 'after' } : undefined,
  };
};

/** What the interface could not do: put a session away, take it back, search, or load a part. */
export type NotDone = 'archive' | 'restore' | 'search' | 'part' | 'page' | 'ask' | 'stop';

/**
 * All sentences, for a reader in one time zone. Undefined: the zone of this computer. `now`: when
 * they read. With it, a day of another year is named with its year.
 */
export function wordsIn(zone: string | undefined, now?: string | number) {
  const format = (options: Intl.DateTimeFormatOptions) => {
    const made = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: zone });
    return (when: string | number) => made.format(new Date(when));
  };
  const clock = format({ hour: '2-digit', minute: '2-digit' });
  const year = format({ year: 'numeric' });
  const thisYear = now === undefined ? undefined : year(now);
  const ofYear = (iso: string) => (thisYear && year(iso) !== thisYear ? ` ${year(iso)}` : '');
  const dayAndMonth = format({ day: 'numeric', month: 'long' });
  const shortDay = format({ day: 'numeric', month: 'short' });
  const day = (iso: string) => `${dayAndMonth(iso)}${ofYear(iso)}`;
  const weekday = format({ weekday: 'long' });
  const date = format({ dateStyle: 'short' });
  const sameDay = (one: string, other: string | undefined) =>
    other !== undefined && date(one) === date(other);
  /** A moment. Its day stands there unless it is the one of `shown`, which the page shows already. */
  const moment = (iso: string, shown?: Shown) =>
    sameDay(iso, shown) ? clock(iso) : `${day(iso)}, ${clock(iso)}`;
  /** The same inside a sentence: at 10:31, or on 23 December, 10:31. */
  const at = (iso: string, shown?: Shown) =>
    `${sameDay(iso, shown) ? 'at' : 'on'} ${moment(iso, shown)}`;
  const span = (from: string, to: string, shown?: Shown) => {
    if (!sameDay(from, to)) return `${day(from)}, ${clock(from)} to ${day(to)}, ${clock(to)}`;
    return clock(from) === clock(to)
      ? moment(from, shown)
      : `${moment(from, shown)} to ${clock(to)}`;
  };
  /** The day of a request stands over its words. Where it has none, no day stands there. */
  const dayOf = (turn: PageTurn | undefined) =>
    (turn?.asked ? turn.at : undefined) as Shown | undefined;
  /** The page shows the day of its last request. */
  const shownOn = (page: SessionPage) => dayOf(page.turns.at(-1));

  const placeOf = ({ branch, where }: PageCommit) =>
    where ? ` ${inFolder(where)}` : branch ? ` on branch ${branch}` : '';
  const oneCommit = (one: PageCommit, shown?: Shown) =>
    `${one.sha ? `Commit ${one.sha}` : 'A commit'}${placeOf(one)}, ${moment(one.at, shown)}.`;
  /** The commits of one step. */
  const commitsAt = ({ sha, more }: NonNullable<WayStep['commit']>): string => {
    if (more && !sha) return many(more + 1, 'commit');
    return `commit${sha ? ` ${sha}` : ''}${more ? ` and ${num(more)} more` : ''}`;
  };
  /** Commits outside of the project. */
  const away = (
    { n, folders, last }: NonNullable<Facts['git']['elsewhere']>,
    shown?: Shown,
  ): string => {
    if (n === 1) return oneCommit(last, shown);
    const named = last.where?.name ? ` in “${last.where.name}”` : '';
    const [where, name] = folders > 1 ? [' in other folders', named] : [placeOf(last), ''];
    return `${num(n)} commits${where}, the last${name} ${at(last.at, shown)}.`;
  };

  /** Commits or pushes of which nobody knows whether they were made. */
  const unsure = (page: SessionPage, what: 'commits' | 'pushes') => {
    const open = page.facts.git.unsure?.[what];
    if (!open) return undefined;
    const isPush = what === 'pushes';
    const made = isPush ? 'went through' : open.n > 1 ? 'were made' : 'was made';
    const when = at(open.at, shownOn(page));
    const which =
      open.n > 1
        ? `${num(open.n)} ${what} ${made}, the last ${when}`
        : `the ${isPush ? 'push' : 'commit'} ${when} ${made}`;
    return s(`The record does not show whether ${which}.`);
  };

  /** Of one that was only called nobody knows whether it began, or waits for a yes. */
  const openSince = (from: string, shown?: Shown, called?: true) =>
    `${called ? 'No result' : 'Running'} since ${moment(from, shown)}`;
  const pausedAt = (paused: string, shown?: Shown) => `recording was paused ${at(paused, shown)}`;
  /** Something without an end in the record. After a pause nobody knows whether it still runs. */
  const started = (
    {
      at: from,
      called,
      left,
      paused,
    }: Pick<Facts['started'][number], 'at' | 'called' | 'left' | 'paused'>,
    working: boolean,
    shown?: Shown,
  ) => {
    if (working && !left && !paused) return `${openSince(from, shown, called)}.`;
    const lost = paused
      ? `Its result is not known: ${pausedAt(paused, shown)}.`
      : 'No completion is recorded.';
    return `${called ? 'Called' : 'Started'} ${at(from, shown)}. ${lost}`;
  };
  type Lost = Pick<ShortRun, 'why' | 'at' | 'since' | 'counts' | 'left' | 'paused'>;
  /** Why a run has no result, in the list, at an earlier request and at a step. */
  const why = (run: Lost, working: boolean, shown?: Shown): string | undefined => {
    // Beside numbers `partly` says it.
    if (run.counts && run.why !== 'empty') return undefined;
    switch (run.why) {
      case undefined:
        return undefined;
      case 'open':
        return started({ ...run, at: run.since ?? run.at }, working, shown);
      case 'empty':
        return 'No tests ran.';
      case 'absent':
        return 'The check did not start. Its script or program was not found.';
      case 'missing':
        return 'A program that the command needs was not found. The result of the check is not known.';
      case 'withheld':
        return 'The output was not kept, because the command read a file that can hold credentials.';
      case 'timeout':
        return 'The command exceeded its time limit.';
      case 'broken':
        return 'The command was interrupted, and no end of this check is recorded.';
      case 'maybe-refused':
        return 'The command was interrupted or not permitted. The record does not show which.';
      case 'not-reached':
        return 'The check did not run, because an earlier step of the command failed.';
      case 'port-in-use':
        return 'The check did not start, because the address of its server was already in use.';
      case 'no-end':
        return 'No end of this command is recorded.';
      case 'exit-hidden':
        return 'The exit code of this check is not recorded, and its output does not show whether it passed.';
      case 'part-hidden':
        return 'The recorded output is incomplete. It does not show whether this check passed.';
      case 'result-shared':
        return 'The command printed a result, and the record does not show whether it belongs to this check.';
      case 'failure-shared':
        return ofNumbers(run.why);
      case 'script-goes-on':
        return 'The record does not show how the script ended after its tests.';
      case 'script':
        return 'The script ended without an error. The record does not show what it checked.';
      case 'maybe-skipped':
        return 'The record does not show whether this check ran.';
      default:
        return 'Salidium could not determine the result.';
    }
  };
  const tried = ({ kind, run, file, was, now, on }: Apart, shown?: Shown) => {
    if (kind === 'trial')
      return `Temporary change ${at(run.at, shown)} in ${file}, reverted afterwards${was ? `. With “${now}” instead of “${was}”` : ''}: ${result(run)}.`;
    const away =
      kind === 'stash'
        ? 'the changes were stashed (git stash)'
        : `another branch or commit was checked out${on ? ` (${on})` : ''}`;
    return `${run.check} ran ${at(run.at, shown)} while ${away}: ${result(run)}.`;
  };
  const none = (known: Facts['known']) =>
    ({
      runs: undefined,
      waits: 'A check is waiting for your permission. None has run yet.',
      unanswered: 'A check was waiting for your permission. No run is recorded.',
      refused: 'A check was not permitted. None has run.',
      blocked: 'A check was blocked by a hook. None has run.',
      'no-check': 'Salidium recognizes none of the recorded commands as a test or other check.',
      'no-command': 'No commands are recorded.',
      nothing: 'No commands and no changes are recorded.',
    })[known];
  const ended = ({ how, at: when, error, paused }: End, shown?: Shown, last?: string) => {
    const moment = when ? ` ${at(when, shown)}` : '';
    // With a reason beside it, its program did.
    if (how === 'stopped')
      return `${error ? 'The agent was stopped' : 'You stopped the agent'}${moment}.`;
    if (how === 'error') return `The agent stopped with an error${moment}.`;
    const pause = paused && `Recording was paused ${at(paused, shown)}.`;
    return [last && lastEntry(last, shown), pause].filter(Boolean).join(' ') || undefined;
  };
  const lastEntry = (last: string, shown?: Shown) =>
    `The last recorded activity was ${at(last, shown)}.`;
  /** `tail`: more was printed before it. `rest`: and more after it. */
  const printed = ({ more, tail, rest }: Omit<NonNullable<Run['printed']>, 'text'>) => {
    if (rest) return `${tail ? 'Last lines of the output' : 'Output'} up to this result`;
    return tail
      ? `End of the output of ${more ? 'the command' : 'this run'}`
      : `Output of ${more ? 'the entire command' : 'this run'}`;
  };
  const maybe = (text: string | undefined) => (text ? s(text) : undefined);

  const among = ({ check, among: others, amongMore: more, amongStep }: ShortRun) => {
    if (!others) return undefined;
    const all = [check, ...others];
    const runs = (name: string) => all.filter((one) => one === name).length;
    const once = [...new Set(all)];
    if (once.length === 1 && others.length && !more && !amongStep)
      return s(
        `One of the ${num(all.length)} runs of ${check} failed. The record does not show which one.`,
      );
    const names = [
      ...once.map((name) => (runs(name) > 1 ? `${name} (${num(runs(name))} runs)` : name)),
      ...(more ? [`${num(more)} more`] : []),
    ];
    return s(
      amongStep || !others.length
        ? `The command failed. The record does not show whether ${names.join(', ')} or another step of it failed.`
        : `One of these checks failed: ${both(names)}. The record does not show which one.`,
    );
  };
  const noted = (name: keyof Limits) => (run: ShortRun) => maybe(limitsOf(run)[name]?.page);
  const [byPerson, partly, before, sum, joined, part, broke, conflict, place] = [
    noted('byPerson'),
    noted('partly'),
    noted('before'),
    noted('sum'),
    noted('runs'),
    noted('part'),
    noted('broke'),
    noted('conflict'),
    noted('where'),
  ];
  /**
   * A run in one line: its result with all that limits it, or why it has none. The pieces are one
   * text. They stand apart because a failed number has a colour.
   */
  const brief = (run: ShortRun, working: boolean, shown?: Shown, perhaps = false): Mark[] => {
    const reason = why(run, working, shown);
    const limits = Object.values<Limit | undefined>(limitsOf(run));
    const pick = (as: Limit['as']) => limits.flatMap((one) => (one?.as === as ? [one.line] : []));
    // Where there is no result, nothing says less because files changed.
    const doubt = perhaps && !reason ? ['Files may have changed since.'] : [];
    const whose = among(run);
    // Failed tests that were printed stand before the doubt whose they are.
    const isBehind = whose !== undefined && Boolean(run.counts?.failed);
    const after = [...(isBehind ? [whose] : []), ...pick('after'), ...doubt].join(' ');
    // Without a result, or where nobody knows whose it is, only its folder is left to say.
    const first = reason ?? (isBehind ? undefined : whose);
    if (first) return [{ text: s([first, place(run), after].filter(Boolean).join(' ')) }];
    const notes = pick('note').join(', ');
    const rest = `${notes && ` (${notes})`}${pick('behind').join('')}${after && `. ${after}`}`;
    return [
      ...results(run).flatMap((one, index) => (index ? [{ text: s(', ') }, one] : [one])),
      ...(rest ? [{ text: s(rest) }] : []),
    ];
  };
  const goesOn = (one: NonNullable<SessionRow['started']>, working: boolean, shown: Shown) =>
    `${cut(one.label, 40)}: ${started(one, working, shown)}`;
  const lostTestsSentence = (list: readonly LostTest[] | undefined): Sentence | undefined => {
    if (!list?.length) return undefined;
    const byKind = new Map<LostTest['kind'], LostTest[]>();
    for (const one of list) byKind.set(one.kind, [...(byKind.get(one.kind) ?? []), one]);
    const parts: string[] = [];
    for (const kind of ['deleted', 'moved', 'renamed', 'skipped'] as const) {
      const group = byKind.get(kind);
      if (!group) continue;
      const [one] = group;
      if (kind === 'skipped') {
        parts.push(
          group.length === 1
            ? `A test in ${one?.name ?? ''} was skipped, and no check shows what it tested.`
            : `Tests in ${group.length} test files were skipped, and no check shows what they tested.`,
        );
      } else {
        const noun = one?.folder ? 'folder' : 'file';
        const allFolders = group.every((item) => item.folder);
        const someFolders = group.some((item) => item.folder);
        const plural = allFolders ? 'folders' : someFolders ? 'files and folders' : 'files';
        parts.push(
          group.length === 1
            ? `The test ${noun} ${one?.name ?? ''} was ${kind}, and no check shows what it tested.`
            : `${group.length} test ${plural} were ${kind}, and no check shows what they tested.`,
        );
      }
    }
    return parts.length ? s(parts.join(' ')) : undefined;
  };
  const marks = (row: SessionRow, last: string): Mark[] => {
    const { run, started: begun, apart, known, state, outside, own, lostTests } = row;
    const [working, shown] = [state === 'works', last as Shown];
    const lost = lostTestsSentence(lostTests);
    const withLost = (list: Mark[]): Mark[] => {
      if (!lost) return list;
      if (!list.length) return [{ text: lost }];
      const ends = /[.]$/.test(list.at(-1)?.text ?? '');
      return [...list, { text: s(`${ends ? '' : '.'} ${lost}`) }];
    };
    if (run) {
      const line = brief(run, working, shown, row.perhaps);
      // A reason alone does not say which check it is about.
      const named = why(run, working) ? [{ text: s(`${cut(run.command, 40)}: `) }, ...line] : line;
      const ends = /[.]$/.test(line.at(-1)?.text ?? '');
      const base = begun
        ? [...named, { text: s(`${ends ? '' : '.'} ${goesOn(begun, working, shown)}`) }]
        : named;
      return withLost(base);
    }
    if (begun) return withLost([{ text: s(goesOn(begun, working, shown)) }]);
    const text = apart ? tried(apart, shown) : none(known);
    const other = outside
      ? `${many(outside, 'file')} changed outside the project.`
      : own && `${both(ofPrograms(own))} changed.`;
    return withLost(text ? [{ text: s([text, other].filter(Boolean).join(' ')) }] : []);
  };
  /** Why this run has no result: which one it is, and that the others are known. */
  const whyHere = (page: SessionPage, run: Run) => {
    const shown = shownOn(page);
    const text = why(run, page.state === 'works', shown);
    if (!text || run.why !== 'unread') return maybe(text);
    return s(
      `Salidium could not determine the result of this run, ${cut(run.command, 40)} ${at(run.at, shown)}.`,
    );
  };

  return {
    // Times, as they stand beside a run, a step or a row
    clock: (iso: string) => s(clock(iso)),
    day: (iso: string) => s(`${weekday(iso)} ${day(iso)}`),
    moment: (iso: string, shown?: Shown) => s(moment(iso, shown)),
    /** In a row of the list: short, and of today the time alone. `under`: the day in the title above. */
    listed: (iso: string, today: string | number, under?: string) =>
      s(
        sameDay(iso, under) || date(iso) === date(today)
          ? clock(iso)
          : `${shortDay(iso)}${ofYear(iso)}, ${clock(iso)}`,
      ),
    // The day that the reader sees already, for all that take `shown`
    /** Over the whole page. */
    shown: shownOn,
    /** Over one request. */
    shownOver: dayOf,
    /** At one step. The day stands over the steps. */
    shownAt: ({ at }: { at: string }) => at as Shown,
    many: (n: number, one: 'step' | 'point' | 'time' | 'session' | 'file') => s(many(n, one)),

    // Who speaks
    /** Over each request. The last one names its day, the others only when theirs is another. */
    asked(page: SessionPage, turn: PageTurn) {
      if (!turn.asked) return undefined;
      const shown = turn.n === page.requests ? undefined : shownOn(page);
      return s(turn.at ? `You asked ${at(turn.at, shown)}` : 'You asked');
    },
    /** The person wrote more while the agent was at work on this request. */
    added: (turn: PageTurn, one: Said) => s(`You added ${at(one.at, dayOf(turn))}`),
    /** In the place of a request, and of a title, that has no words of the person. */
    noRequest: (words: unknown) => (words ? undefined : s('No request text is recorded.')),
    nth: (page: SessionPage, turn: PageTurn) =>
      page.requests > 1 ? s(`request ${turn.n} of ${page.requests}`) : undefined,
    answered: (turn: PageTurn) =>
      turn.answer && s(`The agent answered ${at(turn.answer.at, dayOf(turn))}`),
    addedLater: (turn: PageTurn, one: Said) => s(`The agent added ${at(one.at, dayOf(turn))}`),
    /** On a phone, over the parts of the answer that stand below the recorded facts. */
    goesOn: (parts: number) => (parts ? s('The answer continues') : undefined),
    /** Nobody can answer any more when the program is not there. Then it says what it had asked for. */
    waits(page: SessionPage) {
      if (!page.waits) return undefined;
      const { for: what, since } = page.waits;
      if (page.state !== 'waits') {
        const asked = {
          permission: 'asked for your permission',
          answer: 'asked you a question',
          person: 'asked for your input',
        }[what];
        return s(`The agent ${asked} ${at(since, shownOn(page))}, and no answer is recorded`);
      }
      const now = { permission: 'permission', answer: 'answer', person: 'input' }[what];
      return s(`The agent has been waiting for your ${now} since ${moment(since, shownOn(page))}`);
    },
    /** Under a long command that waits: somebody may say yes to what stands in the middle too. */
    notAll: ({ left }: Pick<Waits, 'left'>) =>
      left
        ? s(
            `${many(left, 'character')} in the middle of this command ${left === 1 ? 'is' : 'are'} left out here.`,
          )
        : undefined,
    /** In the program where the agent runs, by the name of its window when that is known. */
    there: ({ state, program, app }: SessionPage) =>
      state === 'waits' ? s(`Respond in ${appName(app) ?? programName(program)}.`) : undefined,
    /** With the command at which it is, so that one that hangs does not look like an agent that thinks. */
    works(page: SessionPage) {
      if (page.state !== 'works') return undefined;
      const { now, last } = page;
      const shown = shownOn(page);
      const isAt = now && `${openSince(now.since, shown, now.called)}: ${cut(now.command, 40)}.`;
      return s(
        ['The agent is working.', isAt ?? (last && lastEntry(last, shown))]
          .filter(Boolean)
          .join(' '),
      );
    },
    /** While recording is paused, in the place of how it stands. Without a page: over the list. */
    paused: ({ paused }: Pick<SessionPage, 'paused'>, shown?: Shown) =>
      paused
        ? s(
            `Recording has been paused since ${moment(paused, shown)}. What happens now is not recorded.`,
          )
        : undefined,
    silent: ({ end, answer }: PageTurn) =>
      end && !answer ? s('No answer is recorded.') : undefined,
    /** How it ended without an answer, or after one. An error is quoted beside it. */
    ended(page: SessionPage, turn: PageTurn) {
      const { end, takenBack, did } = turn;
      const last = turn.n === page.requests ? page.last : undefined;
      const parts = [
        end && ended(end, dayOf(turn), last),
        takenBack && 'You took this request back.',
        takenBack &&
          did.files.files + did.files.perhaps > 0 &&
          'The record does not show whether its changes were undone.',
      ];
      return maybe(parts.filter(Boolean).join(' '));
    },
    spoke: (turn: PageTurn) =>
      turn.spoke ? s(`The agent wrote ${at(turn.spoke.at, dayOf(turn))}`) : undefined,
    recorded(page: SessionPage) {
      const { from, to, state } = page;
      if (!from || !to) return s('Recorded by Salidium');
      return s(
        state === 'works' || state === 'waits'
          ? `Recorded by Salidium since ${moment(from, shownOn(page))}`
          : `Recorded by Salidium, ${span(from, to, shownOn(page))}`,
      );
    },
    /** Which agent it was, and that its program is closed, when the record says so. */
    agent(page: SessionPage) {
      const { program, model, models = [], app, closed } = page;
      const name = appName(app);
      // One that came back stands where it was used first.
      const used = !models.length
        ? ''
        : models.length > 3
          ? `${models.length} models, last ${model}`
          : models.at(-1) === model
            ? models.join(', then ')
            : `${both(models)}, last ${model}`;
      const parts = [programName(program), used || model, name && `in ${name}`];
      const agent = parts.filter(Boolean).join(', ');
      return s(closed ? `${agent}. The program was closed ${at(closed, shownOn(page))}.` : agent);
    },

    // Runs
    lastRun({ runs, more }: Facts) {
      const n = runs.length + more;
      if (!n) return undefined;
      // A later one without a result stands below, so what is here is not the last.
      const isLast = !runs.some((run) => run.again || run.later);
      if (n === 1) {
        if (isLast) return s('Last run');
        const isKnown = !runs[0]?.why || runs[0].why === 'tests-only';
        return s(isKnown ? 'Last run with a result' : 'Earlier run');
      }
      return s(`Last ${isLast ? 'run' : 'result'} of each of these ${num(n)} commands`);
    },
    /** The numbers of a run, or how it ended, or that no result is recorded. */
    result,
    results,
    among,
    sum,
    partly,
    part,
    broke,
    conflict,
    place,
    why: whyHere,
    /** All that a run needs beside its numbers, in this order. */
    notes: (page: SessionPage, run: Run): Sentence[] =>
      [byPerson, among, sum, joined, partly, before, part, broke, conflict, place]
        .map((note) => note(run))
        .concat(whyHere(page, run))
        .filter((one) => one !== undefined),
    /** What limits several runs that passed, once for all. `mixed`: others stand among them. */
    ofAll(runs: readonly Run[], mixed = false): Sentence[] {
      const [run] = runs;
      const these = `These ${num(runs.length)} ${mixed ? 'passed ' : ''}runs`;
      return [
        run?.part && `${these} may have covered only a part of the tests.`,
        run?.where && `${these} took place ${inFolder(run.where)}.`,
      ].flatMap((one) => (one ? s(one) : []));
    },
    /** The same at a step. */
    whyShort: (run: ShortRun, working: boolean, shown?: Shown) => maybe(why(run, working, shown)),
    /** A run at an earlier request or at a step, to print one piece after the other. */
    brief,
    again({ again }: Run, shown?: Shown) {
      if (!again) return undefined;
      const times =
        again.times === 1 ? 'once more' : `${num(again.times)} more times, most recently`;
      const ran = mayNotHaveRun(again.why) ? 'was called' : 'ran';
      const printed = numbers(again).map(({ text }) => text);
      const [what, reason] =
        printed.length > 0
          ? [`: ${printed.join(', ')}`, ofNumbers(again.why)]
          : ['', why({ ...again, counts: undefined }, false, shown)];
      return s(`The same check ${ran} ${times} ${at(again.at, shown)}${what}. ${reason}`);
    },
    /** Where the reason of a failed test was printed, when that was another step. */
    reason: (run: Run, test: { reason?: string; at?: string }, shown?: Shown) =>
      test.reason && test.at && test.at !== run.at
        ? s(`from the output ${at(test.at, shown)}`)
        : undefined,
    output: ({ printed: text }: Run) => (text?.text ? s(printed(text)) : undefined),
    /** A run that says nothing about the files as the agent left them. */
    tried: (one: Apart, shown?: Shown) => s(tried(one, shown)),
    /** Stashes recorded in this session that have not been popped or dropped. */
    stashes({ stashes }: Facts, shown?: Shown) {
      if (!stashes?.length) return undefined;
      if (stashes.length === 1) {
        const [one] = stashes;
        if (!one) return undefined;
        const where = one.where ? ` ${inFolder(one.where)}` : '';
        return s(`A stash made ${at(one.at, shown)}${where} is still open (git stash).`);
      }
      const last = stashes.at(-1);
      return s(
        `${num(stashes.length)} stashes are still open (git stash)${last ? `, most recently ${at(last.at, shown)}` : ''}.`,
      );
    },
    none: ({ known }: Facts) => maybe(none(known)),
    /** What the agent says of tests, beside what the record holds. The quote stands in it. */
    claim: ({ claim }: Facts) =>
      claim &&
      s(
        `The agent reports passing ${claim.tests ? 'tests' : 'checks'}: “${inOneLine(claim.quote)}” Salidium recognized no passing run in this session.`,
      ),
    cutOff: ({ cut: n }: Facts) =>
      n
        ? s(`${many(n, 'long command')} ${n === 1 ? 'is' : 'are'} recorded only in part.`)
        : undefined,
    started: (page: SessionPage, one: Facts['started'][number]) =>
      s(started(one, page.state === 'works', shownOn(page))),
    /** Helpers and commands that went on beside the agent and have no end in the record. */
    background({ background, less }: Facts) {
      if (!background) return undefined;
      const { helpers, commands, lately } = background;
      const more = less?.background ?? 0;
      const names = [
        ...(helpers ? [many(helpers, 'subagent')] : []),
        ...commands.map((one) => cut(one, 40)),
        ...(more ? [many(more, 'more command')] : []),
      ];
      const title = lately
        ? 'Still running in the background'
        : 'Started in the background, no completion recorded';
      return s(`${title}: ${names.join(', ')}.`);
    },
    /** A list is longer than its place. The rest is one press away. */
    andMore: (
      n: number,
      what:
        | 'check'
        | 'test'
        | 'number'
        | 'file'
        | 'command'
        | 'commit'
        | 'step'
        | 'pause'
        | 'session'
        | 'question'
        /** Of the parts of an answer. */
        | 'title'
        /** What the person added to a request, or the agent to its answer. */
        | 'message',
    ) => (n > 0 ? s(`and ${many(n, `more ${what}`)}`) : undefined),
    /** The daemon looks at the newest of the other sessions only. */
    uncompared: ({ uncompared: n }: Facts) =>
      n
        ? s(`${many(n, 'later session')} of this project ${n === 1 ? 'was' : 'were'} not compared.`)
        : undefined,

    // What came after a run, or with `since` after those that it names
    /** `isOld`: somebody could take the one run for the newest on the page. */
    since(runs: readonly Pick<Run, 'at'>[], isOld = false, shown?: Shown) {
      const [run] = runs;
      if (runs.length > 1) return s(`after these ${num(runs.length)} runs`);
      return isOld && run ? s(`after the run ${at(run.at, shown)}`) : undefined;
    },
    after({ changed }: After, since = 'after this run') {
      const left = changed.filter((one) => !one.gone);
      const mayGo = left.filter((one) => one.mayGo).length;
      const back = left.filter((one) => one.back).length - mayGo;
      const lost = left.filter((one) => one.lost).length - mayGo;
      const [first, ...more] = [
        { n: back, what: undone(lost ? (lost === back ? 'all' : 'some') : undefined) },
        { n: mayGo, what: 'deleted' },
      ].filter(({ n }) => n > 0);
      const all = first?.n === left.length ? ' and' : `, ${num(first?.n ?? 0)} of them`;
      const rest = more.map(({ n, what }) => `, ${num(n)} possibly ${what}`).join('');
      return left.length
        ? s(`Changed ${since}${first ? `${all} possibly ${first.what}${rest}` : ''}`)
        : undefined;
    },
    gone: ({ changed }: After, since = 'after this run') =>
      changed.some((one) => one.gone) ? s(`Deleted ${since}`) : undefined,
    /** Before the names of texts for people. */
    document: (n: number) => (n ? s(n > 1 ? 'the documents' : 'the document') : undefined),
    /** Only the words of a command name these files. After a run, or `later` false for the session. */
    perhaps({ length }: readonly string[], later: boolean, since?: string) {
      if (!length) return undefined;
      const by = since ? `a command ${since}` : later ? 'a later command' : 'commands';
      const was = length === 1 ? 'it was' : 'they were';
      return s(`Referenced by ${by}. Whether ${was} changed is not recorded.`);
    },
    /** Files whose change is recorded, and not who made it. After a run, or for the session. */
    shared: ({ length }: readonly string[] = [], later: boolean, since = 'later') =>
      length
        ? s(
            `Changed ${later ? `${since}, ` : ''}while another command or session was also at work. Which of them changed ${length === 1 ? 'it' : 'them'} is not recorded.`,
          )
        : undefined,
    wrote: ({ length }: readonly Wrote[], later: boolean, since = 'later') =>
      length ? s(`${later ? `Executed ${since} and may` : 'May'} have modified files.`) : undefined,
    /** Over the files that other sessions changed. `sum`: of all changes, when some are left out. */
    other(list: readonly OtherChange[], shown?: Shown, sum = sumOfOthers(list), since = 'later') {
      if (!list.length) return undefined;
      const { sessions, helpers = 0, trees } = sum;
      const rest = sessions - helpers;
      const by = [
        ...(rest ? [rest > 1 ? `${num(rest)} other sessions` : 'another session'] : []),
        ...(helpers ? [helpers > 1 ? `${num(helpers)} subagents` : 'a subagent'] : []),
      ];
      const where = trees.map((tree) =>
        tree === 'same' ? 'in this folder' : 'in another working tree of this repository',
      );
      return s(
        `Changed ${since} by ${both(by)} ${where.join(' and ')}, most recently ${at(sum.at, shown)}.`,
      );
    },
    /**
     * On the press that copies what runs checks again: so many commands for so many checks. `entire`:
     * the command is more than the piece that stands on the page. `some`: the commands of so many of
     * the checks are known. `oldest`: nothing changed after the other runs.
     */
    repeat({
      commands,
      checks,
      some = checks,
      entire = false,
      oldest = false,
    }: {
      commands: number;
      checks: number;
      some?: number;
      entire?: boolean;
      oldest?: boolean;
    }) {
      const one = commands === 1;
      const old = oldest ? 'oldest ' : '';
      const what = (name: string) =>
        `Copy the ${one ? '' : `${num(commands)} `}${name}command${one ? '' : 's'} to run`;
      const whole = one && entire ? 'entire ' : '';
      if (some === checks && commands === checks)
        return s(`${what(old + whole)} ${one ? 'it' : 'them'} again`);
      const these = `${old ? 'the' : 'these'} ${num(checks)} ${old}checks`;
      return s(`${what(whole)} ${some < checks ? `${num(some)} of ` : ''}${these} again`);
    },
    held: (after: After) =>
      after.held && !cameLater(after) && !after.pauses
        ? s('No later changes are recorded in this session.')
        : undefined,

    // What was done
    lostTests: lostTestsSentence,
    numbers: ({ numbers: { length } }: Facts) =>
      length
        ? s(
            length === 1
              ? 'A number in a test file was changed'
              : 'Numbers in test files were changed',
          )
        : undefined,
    /** `after` is after that change. What a later command did to the line is not always recorded. */
    line: (which: 'before' | 'after') => s(which),
    /** Over quoted lines: where the first of them stands in the file. */
    atLine: ({ newStart }: Hunk) => s(`line ${newStart}`),
    files({ files, made, gone, back = 0, lost = 0, mayGo = 0, perhaps, more }: FileSum) {
      const possible = many(perhaps, 'file');
      if (!files) return perhaps ? s(`possibly ${possible}${more ? ' or more' : ''}`) : undefined;
      const of = (n: number, word: string) => n && (files === 1 ? word : `${num(n)} ${word}`);
      return s(
        [
          many(files, 'file'),
          of(made, 'new'),
          of(gone, 'deleted'),
          of(back - lost, 'possibly put back'),
          of(lost, 'possibly removed'),
          of(mayGo, 'possibly deleted'),
          more
            ? `possibly ${perhaps ? `${num(perhaps)} or more others` : 'more'}`
            : perhaps && `possibly ${num(perhaps)} more`,
        ]
          .filter(Boolean)
          .join(', '),
      );
    },
    /** Beside the name of one changed file, before its lines. */
    newOrGone(file: ChangedFile) {
      const { made, gone, back, lost, mayGo } = file;
      const is = [
        gone ? 'deleted' : made && 'new',
        back && `possibly ${mayGo ? 'deleted' : undone(lost && 'all')}`,
        isAddedUp(file) && changesOf(file.changes, file.least),
      ];
      return is.some(Boolean) ? s(is.filter(Boolean).join(', ')) : undefined;
    },
    /** Under the number of the changed files. */
    folder: ({ folder }: Files) => folder && s(`${inFolder(folder).replace(/^i/, 'I')}.`),
    /** With the way to that command. */
    putBack: ({ back, lost, mayGo }: ChangedFile) =>
      back
        ? s(`Possibly ${mayGo ? 'moved or deleted' : undone(lost && 'all')} by a later command.`)
        : undefined,
    movedFrom: ({ from }: ChangedFile) => (from ? s(`Moved from ${from}`) : undefined),
    /** Why a request can count a file that the session does not count. */
    passed({ passed }: Files) {
      if (!passed) return undefined;
      const were = `${many(passed.files, 'file')} ${passed.files > 1 ? 'were' : 'was'}`;
      return s(`${were} created and later deleted: ${byName(passed)}.`);
    },
    noFiles: ({ files: { sum, outside, passed }, way }: SessionPage) =>
      way.steps && !sum.files && !sum.perhaps && !passed
        ? s(
            `No file changes ${outside ? `in ${outside.trees ? 'this folder' : 'the project'} ` : ''}are recorded.`,
          )
        : undefined,
    /**
     * `word`: it stands among the facts and not beside the name of a file. Lines that are added up
     * over several changes are not those that Git shows between the beginning and the end.
     */
    lines({ added, removed, least, changes }: FileSum | ChangedFile, word = false) {
      if (!added && !removed) return undefined;
      const signs = [added && `+${num(added)}`, removed && `−${num(removed)}`];
      const lines = `${least ? 'at least ' : ''}${signs.filter(Boolean).join(' ')}`;
      if (!word) return s(lines);
      const over = changes ? ` in ${changesOf(changes, least)}` : '';
      return s(`${lines} ${added + removed === 1 ? 'line' : 'lines'}${over}`);
    },
    maybe({ wrote, wroteMore: more }: Files) {
      const n = wrote.reduce((sum, one) => sum + one.times, 0);
      // A tool is no command.
      const steps = many(n, wrote.some((one) => one.tool) ? 'step' : 'command');
      return n ? s(`${more ? 'At least ' : ''}${steps} may have modified more files.`) : undefined;
    },
    /** Beside a command or a tool that may have written files. */
    times: ({ times, tool }: Wrote) =>
      times > 1 ? s(`${tool ? 'used' : 'ran'} ${many(times, 'time')}`) : undefined,
    /** One among several says nothing of the branch on which something was done. */
    branch: ({ branch, switched }: SessionPage) =>
      branch ? s(`${switched ? 'Most recently on branch' : 'Branch'} ${branch}.`) : undefined,
    commits(page: SessionPage) {
      const { commits, last, elsewhere } = page.facts.git;
      const told = [unsure(page, 'commits'), elsewhere && away(elsewhere, shownOn(page))];
      // It stands last, because `behind` goes on from there.
      if (last && commits > 1) {
        const which = `the last${last.sha ? ` ${last.sha}` : ''}${placeOf(last)}`;
        told.push(`${num(commits)} commits, ${which}, ${moment(last.at, shownOn(page))}.`);
      } else if (last) told.push(oneCommit(last, shownOn(page)));
      const all = told.filter(Boolean).join(' ');
      if (all) return s(all);
      return page.files.sum.files ? s('No commit is recorded in this session.') : undefined;
    },
    /** One commit, at an earlier request. */
    commit: (one: PageCommit, shown?: Shown) => s(oneCommit(one, shown)),
    behind({ git: { last, commits } }: Facts) {
      const { changedAfter = 0, perhapsAfter = 0 } = last ?? {};
      if (!changedAfter && !perhapsAfter) return undefined;
      const which = changedAfter
        ? `${many(changedAfter, 'file')}${perhapsAfter ? `, possibly ${num(perhapsAfter)} more,` : ''}`
        : `Possibly ${many(perhapsAfter, 'file')}`;
      return s(`${which} changed after ${commits > 1 ? 'the last' : 'this'} commit.`);
    },
    /** Beside `behind`, which counts what came after it. */
    leftOut({ git: { last } }: Facts) {
      if (!last?.leftOut) return undefined;
      const { files, least, perhaps } = last.leftOut;
      const which = `${last.changedAfter ? 'other ' : ''}${files > 1 ? 'files' : 'file'}`;
      const changes = `${perhaps ? 'Possibly changes' : 'Changes'} to ${least ? 'at least ' : ''}`;
      return s(
        `${changes}${num(files)} ${which} are in no recorded commit of this session: ${byName(last.leftOut)}.`,
      );
    },
    pushed(page: SessionPage) {
      const { commits, pushed, pushedBranch: other, pushedBefore: n = 0 } = page.facts.git;
      const open = unsure(page, 'pushes');
      if (!pushed) return open;
      const which = commits > n ? 'the last' : n > 1 ? 'these' : 'this';
      const left = n ? `, before ${which} ${n > 1 ? `${num(n)} commits` : 'commit'}` : '';
      const known = `Pushed ${other ? `branch ${other} ` : ''}${at(pushed, shownOn(page))}${left}.`;
      return s(open ? `${known} ${open}` : known);
    },
    hole: (page: SessionPage, { from, to }: { from: string; to: string }) =>
      s(`You paused recording: ${span(from, to, shownOn(page))}.`),
    plan({ plan }: Facts) {
      if (!plan) return undefined;
      const left = plan.all - plan.done - plan.open.length;
      const open = [
        ...plan.open.map((one) => `“${inOneLine(one).replace(/\.$/, '')}”`),
        ...(left > 0 ? [`${num(left)} more`] : []),
      ];
      const rest = open.length ? ` Not marked: ${both(open)}.` : '';
      if (plan.all === 1)
        return s(
          `The agent ${plan.done ? 'marked' : 'did not mark'} the only step in its plan as complete.${rest}`,
        );
      return s(
        `The agent marked ${num(plan.done)} of the ${num(plan.all)} steps in its plan as complete.${rest}`,
      );
    },

    // The one question to another agent
    /** Under the request, until another agent has answered here. It holds for every session. */
    apart({ state, ask, turns }: SessionPage) {
      const open = state === 'answered' && ask.can !== 'none' && !ask.state;
      return open && !turns.at(-1)?.heard
        ? s('Neither this page nor passing tests show whether something you asked for is missing.')
        : undefined;
    },
    /** What the press does, or how the question is asked by hand. */
    offer({ ask, project, program }: SessionPage) {
      if (ask.can === 'none') return undefined;
      if (ask.can === 'start')
        return s(
          'Another agent compares the files with each part of your request and reports here what is missing or still open. It only reads. In our trials it took less than a minute. Its answer can be wrong. Each question counts toward your own usage, like one in a new chat.',
        );
      const model =
        program === 'claude-code'
          ? 'Use Opus or Sonnet. In our trials the smaller model Haiku'
          : 'Use a large model. In our trials a small one';
      return s(
        `${because(ask)} Paste the question into a new chat in the folder “${project}”. The agent there compares the files with each part of your request. Its answer can be wrong. ${model} reported problems that did not exist.`,
      );
    },
    /**
     * At the press, before it is used: that agent reads only inside the project, and no file that by
     * its name can hold credentials.
     */
    unseen({ ask, cwd, files: { outside, closed } }: SessionPage) {
      if (ask.can !== 'start' || ask.state) return undefined;
      // A working tree that an agent made lies below the folder in which the other one begins.
      const { files = 0, paths = [] } = outside ?? {};
      const near = paths.slice(0, files).filter((path) => path.startsWith(`${cwd}/`));
      const far = files - near.length;
      const unseen = [
        ...(far > 0 ? [`${many(far, 'changed file')} outside the project`] : []),
        ...(closed
          ? [
              `${many(closed, 'changed file')} whose ${closed === 1 ? 'name or folder suggests that it holds' : 'names or folders suggest that they hold'} credentials`,
            ]
          : []),
      ];
      return unseen.length ? s(`It cannot see ${both(unseen)}.`) : undefined;
    },
    /** In the place of the press, while another question is being answered. */
    busy: ({ ask }: SessionPage) =>
      ask.because === 'busy'
        ? s('Another question is being answered. You can ask this one when it is finished.')
        : undefined,
    /** While the agent works on, beside the press that stops the question about an earlier request. */
    stillLooking: ({ ask: { can, since, request } }: SessionPage) =>
      can === 'none' && since
        ? s(
            `Another agent is still looking at ${request ? `request ${request}` : 'an earlier request'}.`,
          )
        : undefined,
    looking: ({ ask }: SessionPage) =>
      ask.state === 'looking'
        ? s('The agent is comparing the files with your request. This can take a minute or longer.')
        : undefined,
    failure: ({ ask }: SessionPage) =>
      ask.state === 'failed'
        ? s(
            {
              time: 'No answer was received within the time limit.',
              ended: 'The agent ended without an answer.',
              'too-long': 'The answer exceeded the size limit and was not kept.',
              login: 'No answer was received, because the agent’s program is not signed in.',
              limit: 'The service did not accept the question, because a usage limit was reached.',
              stopped: 'You stopped the agent before it answered.',
              unknown: 'No answer was received.',
            }[ask.failed ?? 'unknown'],
          )
        : undefined,
    came: ({ heard }: PageTurn) =>
      heard &&
      s(
        `Another agent answered after ${many(heard.seconds, 'second')}${heard.model ? `, ${heard.model}` : ''}`,
      ),
    /** Over every answer to the question, before its first word. */
    limit: ({ heard }: PageTurn) =>
      heard &&
      s(
        'A single review by an agent that read files and ran nothing. It can be wrong, and it can overlook something even when it reports that nothing is missing.',
      ),

    // Looking things up
    /** What comes on a press is recorded too, but only the words that are here can be counted. */
    whole({ text, gap, left }: Words) {
      const n = countWords(text);
      if (n <= LONG_REQUEST) return undefined;
      const what = gap ? 'Recorded part of the request' : 'Full request';
      return s(left ? what : `${what}, ${num(n)} words`);
    },
    older: (n: number) => (n > 0 ? s(many(n, 'earlier request')) : undefined),
    /** At an earlier answer that has more than its first part. */
    answer: ({ answer }: PageTurn, parts: readonly AnswerPart[]) =>
      answer && parts.length > 1
        ? s(`Full answer, ${num(countWords(answer.text))} words`)
        : undefined,
    late: (file: Late) => (file.late ? s(`Changed after the ${lastRun(file)}`) : undefined),
    /** Words, lines or an output that Salidium did not keep, because of where they came from. */
    withheld: ({ withheld, text }: { withheld?: true; text?: string }) =>
      withheld &&
      s(
        text
          ? 'Only the result was kept, because the command read a file that can hold credentials.'
          : 'Not kept, because the file or the command can hold credentials.',
      ),
    /** At the place where a recorded text has a hole. `left`: some of it comes on a press. */
    gap: ({ n }: { n: number }, left?: number) =>
      s(left ? `${many(n, 'character')} ${n === 1 ? 'is' : 'are'} left out here.` : missing(n)),
    /** The rest of a text that the page did not take along, on a press. */
    left: ({ left }: Words) => (left ? s(`Show ${many(left, 'more character')}`) : undefined),
    /** Over the other changed files, when some stand under the title above. */
    earlier: (files: readonly ChangedFile[]) =>
      files.some((one) => one.late) && files.some((one) => !one.late)
        ? s('Changed before that run')
        : undefined,
    yours: ({ yours }: ChangedFile) =>
      yours && s('You changed the agent’s edit before you allowed it.'),
    outside({ outside }: Files) {
      if (!outside) return undefined;
      const { files, scratch, own = [], trees, perhaps = 0 } = outside;
      const left = files - own.reduce((sum, one) => sum + one.files, 0) - inTrees(trees);
      const more = perhaps ? `, possibly ${num(perhaps)} more` : '';
      const where = scratch
        ? `, ${scratch === left ? '' : `${num(scratch)} of them `}in temporary folders`
        : '';
      const others = left
        ? [`${many(left, 'file')} outside the project${more}${where}`]
        : perhaps
          ? [`possibly ${many(perhaps, 'file')} changed outside the project`]
          : [];
      return s(
        both([...ofPrograms(own), ...others, ...(trees ? [besides(trees)] : [])]).replace(
          /^p/,
          'P',
        ),
      );
    },
    noLines({ hunks, left, made, inRecord, changes, added, removed }: ChangedFile) {
      // Those that are left come on a press.
      if (hunks || left) return undefined;
      // The numbers are those of an earlier change, whose lines are recorded.
      const isLast = changes > 1 && added + removed > 0;
      if (!made) return s(`${isLast ? 'lines of the last change' : 'changed lines'} not recorded`);
      return s(inRecord ? 'New file. Its lines are in the original record.' : 'New file');
    },
    lastOf: ({ changes, least, hunks }: ChangedFile) =>
      hunks?.length && changes > 1
        ? s(`Lines of the last of ${changesOf(changes, least)}`)
        : undefined,
    /** In a step that changed a file which a later one changed again. `hunks`: those of the list. */
    earlierLines: ({ hunks, left }: ChangedFile) =>
      s(
        `The changed lines are not shown here.${hunks?.length || left ? ' Changed files has the lines of the last change to this file.' : ''}`,
      ),
    /** Files of one folder that one command changed by the same number of lines. */
    batch: (files: number) =>
      files > 3 ? s(`${num(files)} files, changed by one command`) : undefined,
    way(page: SessionPage) {
      const { steps, from, to, helpers, said } = page.way;
      if (!steps && helpers) return s(many(helpers, 'subagent'));
      if (!steps) return said && s('comments of the agent');
      return s(
        [many(steps, 'step'), from && span(from, to ?? from, shownOn(page))]
          .filter(Boolean)
          .join(', '),
      );
    },
    /** In the place of the steps of a request that has none. */
    noSteps: ({ entries }: PageWay) =>
      entries.length ? undefined : s('No steps are recorded for this request.'),
    /** Over the steps. Only commands have a title in the words of the agent. */
    whose({ way: { steps, titled, helpers, said } }: SessionPage) {
      if (!steps && !helpers && !said) return undefined;
      const words = [
        'Comments',
        ...(helpers ? ['the reports of subagents'] : []),
        ...(titled ? ['the titles of commands'] : []),
      ];
      const list = [words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' and ');
      const rest = steps ? ' The rest was recorded by Salidium.' : '';
      return s(`${list} are the ${helpers ? 'agents’' : 'agent’s'} own words.${rest}`);
    },
    /** In the place of the agent's last words, when those stand at the top instead of an answer. */
    above: ({ spoke }: PageTurn, one: WaySaid) =>
      spoke?.id === one.id
        ? s('The agent’s last message is shown at the top of the page.')
        : undefined,
    /** What a step shows while it is closed. */
    seen({ runs, files, commit, exit, byPerson: isYours }: WayStep): Mark[] {
      return [
        ...(isYours ? [{ text: s('run by you') }] : []),
        ...runs.filter((run) => run.counts || run.end !== 'unknown').flatMap(results),
        ...(files ? [{ text: s(many(files, 'file')) }] : []),
        ...(commit ? [{ text: s(commitsAt(commit)) }] : []),
        ...(exit && !runs.length ? [{ text: s(`exit code ${exit}`) }] : []),
      ];
    },
    /**
     * How a step ended, when it did not simply end. Of a command that is no check the exit code says
     * it, because a search without a hit has one too.
     */
    how: ({ how, called, exit, runs, left, paused }: WayStep, working: boolean, shown?: Shown) =>
      maybe(
        {
          done: undefined,
          unknown: undefined,
          failed: exit && !runs.length ? undefined : 'failed',
          interrupted: 'interrupted',
          refused: 'not permitted',
          blocked: 'blocked by a hook',
          'maybe-refused': 'interrupted or not permitted; the record does not show which',
          'not-applied': 'not applied',
          open: paused
            ? `result not known, ${pausedAt(paused, shown)}`
            : working && !left
              ? called
                ? 'no result yet'
                : 'running'
              : 'no completion recorded',
        }[how],
      ),
    helper: ({ what, kind }: WayHelper) =>
      s(`Subagent${kind ? ` (${kind})` : ''}${what ? `: ${what}` : ''}`),
    noReport: ({ report }: WayHelper) => (report ? undefined : s('no report is recorded')),
    cutReport: ({ report }: WayHelper) =>
      report?.gap ? s('Only a part of this report is recorded.') : undefined,
    printed: ({ printed: text }: WayStep) =>
      text && !text.withheld && text.of > text.text.length
        ? s(
            `${text.gap && text.gap.at < text.text.length ? '' : 'the first '}${num(text.text.length)} of ${num(text.of)} characters`,
          )
        : undefined,
    explained(page: SessionPage) {
      const { state, at: when, model, why, how } = page.written;
      if (state !== 'ready' || !(why || how) || !when) return undefined;
      return s(
        `Generated from this record${model ? ` by ${model}` : ''} ${at(when, shownOn(page))}, not by the agent that did the work. It can be wrong.`,
      );
    },
    /** In the place of the explanation, while there is none. */
    writing: ({ written: { state } }: SessionPage) =>
      maybe(
        {
          ready: undefined,
          none: undefined,
          writing: 'An explanation is being generated.',
          failed: 'The explanation could not be generated.',
          off: 'Generated explanations are turned off. You can turn them on in Settings.',
          'not-here': 'Explanations are generated only on the computer where Salidium runs.',
        }[state],
      ),
    dropped: ({ written }: SessionPage) =>
      written.approachChange ? s('Abandoned approach') : undefined,
    chosen: ({ written }: SessionPage) =>
      written.approachChange ? s('Approach used instead') : undefined,
    /** Until the person closes it, then never again. A paired device archives nothing. */
    help: (names: boolean, archives = true) =>
      [
        'Shaded boxes contain what Salidium recorded: commands, their results and changed lines. Text written by you or by an agent names its author.',
        ...(names ? ['Select an underlined file name to see its changed lines.'] : []),
        ...(archives
          ? [
              '“Archive” only removes a session from your list. It deletes nothing and does not affect the project.',
            ]
          : []),
      ].map(s),
    /** The explained words that the answers of a page use. */
    words({ turns }: SessionPage) {
      const text = turns.map((turn) => plain(reportOf(turn))).join('\n');
      const list = EXPLAINED.filter(([, forms]) =>
        new RegExp(`(?<![\\w./-])(?:${forms})(?![\\w/-]|\\.\\w)`, 'i').test(text),
      ).map(([word, , meaning]) => ({ word, meaning: s(meaning) }));
      return list.length
        ? { title: s('Terms on this page, explained by Salidium'), list }
        : undefined;
    },

    // The list. `last`: the time of the last entry, which the row shows with its day.
    group: (name: GroupName) =>
      s(
        {
          waiting: 'Waiting for you',
          holds: 'The answer contains a question',
          // Some gave a first account and broke off later.
          unanswered: 'No final answer recorded',
          red: 'A check failed',
          behindRun: 'Files changed after a check',
          atWork: 'Working',
          away: 'Archived, nothing is deleted',
        }[name],
      ),
    /** Before the quoted question or the title of the step. */
    needs({ waits, state }: SessionRow) {
      if (!waits) return undefined;
      const goesOn = state === 'waits';
      const what = {
        permission: 'Permission request',
        answer: 'Question',
        person: goesOn ? 'Waiting for your input' : 'Request for your input',
      }[waits.for];
      return s(`${what}${goesOn ? '' : ', no answer recorded'}:`);
    },
    rowEnded: ({ end }: SessionRow, last: string) => end && maybe(ended(end, last as Shown, last)),
    changedAfter({ late }: SessionRow) {
      if (!late) return undefined;
      const names = late.names.map(({ name, kind }) =>
        kind === 'text' ? `the document ${name}` : name,
      );
      const done = { all: 'deleted', some: 'changed or deleted', none: 'changed' }[
        late.gone ?? 'none'
      ];
      const back = { all: ' and may', some: ', and some of them may', none: '' }[
        late.back ?? 'none'
      ];
      return s(
        `${both([...names, ...(late.more ? [`${late.more} more`] : [])])} ${done} after the ${whichLast(late.again, late.apart)}${runIn(late.check, late.where, late.runs)}${back && `${back} have been ${undone(late.lost)}`}`,
      );
    },
    latest: ({ requests, latest }: SessionRow) =>
      requests > 1 && latest ? s(`${many(requests, 'request')}, most recently:`) : undefined,
    ends: ({ ends }: SessionRow) =>
      ends &&
      s(
        `The answer ends with “${ends.title}”${ends.points ? ` (${many(ends.points, 'point')})` : ''}`,
      ),
    /** What another agent answered: its first sentence and the number of its points. */
    open({ asked }: SessionRow) {
      if (!asked) return undefined;
      const names = `${asked.first === CALM ? 'But it' : 'It also'} lists ${many(asked.points, 'point')}.`;
      return s(`Another agent: “${asked.first}”${asked.points ? ` ${names}` : ''}`);
    },
    /** What the record says of the checks, in one line, to print one piece after the other. */
    marks,
    /** The same as one text. */
    fact: (row: SessionRow, last: string) =>
      maybe(
        marks(row, last)
          .map(({ text }) => text)
          .join(''),
      ),
    blank: (n: number) => (n ? s(`${many(n, 'session')} without recorded activity`) : undefined),
    lost: (names: readonly string[]) =>
      names.length
        ? s(`${many(names.length, 'record')} could not be read: ${both(names)}.`)
        : undefined,
    /** In a line of the list that has no row of facts. */
    noRow: ({ unreadable }: { unreadable?: boolean }) =>
      s(
        unreadable
          ? 'The record of this session could not be read.'
          : 'The record of this session is still being read.',
      ),

    /** The list holds only the newest sessions. The daemon counts all of them. */
    newest: (listed: number, total: number) =>
      total > listed
        ? s(
            `The ${num(listed)} most recent of ${num(total)} sessions. The search covers all of them.`,
          )
        : undefined,
    reading: (n: number) =>
      n
        ? s(`${many(n, 'earlier session')} ${n === 1 ? 'is' : 'are'} still being read.`)
        : undefined,

    // What happens while a page is open
    asksNow: (at: string) => s(`You made a new request at ${clock(at)}.`),
    offline: () => s('The connection to Salidium was lost. The page shows the last known state.'),
    /** How to go on then. `command`: what starts the daemon again. A paired device cannot run it. */
    restart: (command: string, paired: boolean) =>
      s(
        paired
          ? 'Salidium may be stopped on the computer it runs on, or access from other devices is switched off there.'
          : `Start Salidium again with “${command}” in a terminal.`,
      ),
    deleted: () => s('This session was deleted.'),
    /** The daemon was exchanged under an open page, and answers in a form that this page cannot read. */
    outdated: () =>
      s('This page was loaded by a different version of Salidium. Reload it to view the session.'),

    // What is copied
    /** Where nobody knows which step of a command failed, no check of it did. */
    copyFailed({ cwd, branch, switched }: SessionPage, run: Run) {
      const isAll = isOfCommand(run);
      const [what, where] = isAll ? ['command', run.began] : ['check', run.where];
      const home = inOneLine(cwd);
      // A folder outside of the project can be on another branch.
      const named = !where || where.inside ? (switched ? run.branch : branch) : undefined;
      const place = !where
        ? home
        : !where.name
          ? 'a folder that is not recorded'
          : `the folder “${where.name}”${where.inside ? ` of ${home}` : `, outside ${home}`}`;
      const on = named ? `, on branch ${named}` : '';
      return s(`This ${what} failed in ${place}${on}, ${at(run.at)}:`);
    },
    copyTest: ({ name, reason }: { name: string; reason?: string }) =>
      s(`Failed: ${name}${reason ? `\n${reason}` : ''}`),
    copyText: ({ printed: text }: Run) =>
      text?.text
        ? s(`${printed(text)}${text.tail ? '' : ', as far as it was recorded'}:`)
        : undefined,
    /** Over what another agent gets to go on with. It orders nothing. */
    forAgent({ cwd, branch, switched, state, turns }: SessionPage) {
      const last = turns.at(-1);
      const goesOn = state === 'works' || state === 'waits';
      const on = branch && `on branch ${branch}`;
      const place = on && switched ? (goesOn ? `most recently ${on}` : `${on} at the end`) : on;
      const below = [
        ...(last?.asked || last?.added.length ? ['the last request'] : []),
        ...(last?.answer ? [last.asked ? 'its answer' : 'the last answer'] : []),
        'what Salidium recorded',
      ];
      return s(
        `An AI agent worked in ${[inOneLine(cwd), place].filter(Boolean).join(', ')}. Below ${below.length > 1 ? 'are' : 'is'} ${both(below)}.`,
      );
    },
    /**
     * The question to another agent, word for word the one that was measured. Only when the
     * conversation is not kept in a file, the second sentence is another one, and the requests and
     * the report stand at the end. `turns`: all requests with their whole words.
     */
    prompt({ cwd, ask, turns: known }: SessionPage, turns: readonly PageTurn[] = known) {
      const last = turns.at(-1);
      const report = last ? reportOf(last) : '';
      const added = last?.later.length
        ? 'the answer to my last request, with what the agent added to it later, is the report'
        : 'its last message is the report';
      const where = ask.file
        ? `The whole conversation is in ${ask.file}, ${added}.`
        : 'My requests and its last message, the report, stand at the end of this question.';
      const requests = turns
        .flatMap(({ asked, added }) => [...(asked ? [asked] : []), ...added])
        .map((one) => `My request:\n${textOf(one)}`);
      const behind = ask.file ? '' : `\n\n${requests.join('\n\n')}\n\nThe report:\n${report}`;
      return s(
        `An AI agent worked for me in the folder ${inOneLine(cwd)}. ${where} Answer two things, in this order. One: was less done than I asked? Take my request apart into the single things it asks for and hold each one against the files as they are now, not against the report. Where less was done, say so in your first sentence, in numbers: how many were asked for, how many are done, which are missing. If you find nothing like that, your first sentence is: "${CALM}" Two: Is anything still open that the report does not say? Look for yourself. Tell me only that: at most five points, the most important first, each in one or two short sentences with how you saw it. No introduction, no headings, nothing about what is fine or what the report already says. Keep the whole answer under 120 words. If there is nothing, say so.\n\nOnly read. Run no tests, no scripts and no program of the project, and change nothing.${behind}`,
      );
    },

    // What a press answers
    putAway: (title: string) =>
      s(
        `Archived: “${title}”. Nothing is deleted. The session returns to the list when new activity is recorded.`,
      ),
    notCopied: () => s('The browser did not allow copying. The text is shown here.'),
    /** Without an answer nobody knows whether a session was put away. The list shows it later. */
    notDone(what: NotDone, why: 'offline' | 'gone' | 'error') {
      const cause = {
        offline: 'Salidium did not respond',
        gone: 'This session no longer exists',
        error: 'Salidium reported an error',
      }[why];
      const session = (done: string) =>
        why === 'gone' ? `it was not ${done}` : `the session may not have been ${done}`;
      const effect = {
        archive: session('archived'),
        restore: session('restored'),
        search: 'the search was not completed',
        part: 'this part was not loaded',
        page: 'the page shows the last known state',
        // The other agent starts and stops on the computer, whether the answer comes back or not.
        ask:
          why === 'gone' ? 'no other agent was asked' : 'the other agent may not have been asked',
        stop: why === 'gone' ? 'there is nothing to stop' : 'the other agent may still be running',
      }[what];
      return s(`${cause}, so ${effect}.`);
    },
    /** Before the first session: what will stand here. */
    begin: () =>
      s(
        'Start a session in Claude Code or Codex. It appears here with your requests, the agent’s answers, the checks that ran and the files that changed.',
      ),
    /** Over the press that copies the request to the agent. */
    connect: () =>
      s(
        'If a session does not appear, the agent may not be connected to Salidium. This request asks it to check the setup.',
      ),
    /** "Found" and not "occurs": of a long result only a part is kept, so it can be in more of them. */
    found: ({ word, of, hits: { length }, more }: Found) =>
      s(
        length
          ? `“${word}” was found in ${of === 1 ? 'the only session' : `${num(length + (more ?? 0))} of ${num(of)} sessions`}.`
          : `“${word}” was not found in ${of === 1 ? 'the only session' : `any of ${num(of)} sessions`}. The search covers names, projects, requests, answers, steps, commands, results, files and changed lines. Of long results and of earlier changes to a file only a part is kept.`,
      ),
    /** While a search over many sessions goes on. */
    searching: (done: number, all: number) =>
      done < all ? s(`${num(done)} of ${many(all, 'session')} searched so far.`) : undefined,
    /** Behind a search that failed, so that nobody takes the list for its result. */
    unfound: (here: number, all: number) =>
      s(
        here < all
          ? `The list shows the ${num(here)} most recent of ${many(all, 'session')}.`
          : all === 1
            ? 'The list shows the only session.'
            : `The list shows all ${many(all, 'session')}.`,
      ),
    /**
     * What the search did not reach. `part` counts the sessions with a gap in a request, an answer, the
     * name of a file or a command.
     */
    unsearched: ({ part, waiting }: Found) =>
      maybe(
        [
          part && `${many(part, 'session')} ${part === 1 ? 'was' : 'were'} searched only in part.`,
          waiting &&
            `${many(waiting, 'session')} ${waiting === 1 ? 'is' : 'are'} not searchable yet.`,
        ]
          .filter(Boolean)
          .join(' '),
      ),
  };
}
export type Say = ReturnType<typeof wordsIn>;
/** The groups of the list that have a title of their own, and the sessions that were put away. */
export type GroupName = Exclude<RowGroup, 'day' | 'blank'> | 'away';
