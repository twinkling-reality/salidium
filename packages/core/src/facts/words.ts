import type {
  After,
  Apart,
  ChangedFile,
  End,
  Facts,
  FileSum,
  Found,
  OtherChange,
  PageTurn,
  Run,
  Said,
  SessionPage,
  SessionRow,
  ShortRun,
  WayHelper,
  WaySaid,
  WayStep,
  Words,
  Wrote,
} from '@salidium/protocol';
import { type AnswerPart, countWords, cut, LONG_REQUEST, plain } from './answerText.ts';
import type { RowGroup } from './rowOf.ts';

declare const made: unique symbol;
/**
 * A sentence of Salidium. Only this file makes one, so a sentence that somebody writes elsewhere
 * does not compile where the page, the terminal or a tool prints one. All other words are quoted:
 * from the person, an agent or a program that ran.
 *
 * Each function looks for itself whether its sentence may stand, and gives nothing when it may not.
 * A sentence says what is recorded. It judges nothing, and it names what is not known.
 */
export type Sentence = string & { readonly [made]: true };
const s = (text: string) => text as Sentence;

/** `bad`: a run printed it as failed. It is the only thing on the page that has a colour. */
export interface Mark {
  text: Sentence;
  bad?: true;
}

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

const many = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const both = (list: readonly string[]) =>
  list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list.join('');
/** The numbers of a run, without a part that is zero. The space in them never breaks. */
const numbers = ({ counts }: ShortRun): Mark[] =>
  (['passed', 'failed', 'skipped'] as const).flatMap((kind) =>
    counts?.[kind]
      ? [
          {
            text: s(`${counts[kind]}\u00a0${kind}`),
            ...(kind === 'failed' ? { bad: true as const } : {}),
          },
        ]
      : [],
  );
const results = (run: ShortRun): Mark[] => {
  const list = numbers(run);
  if (list.length) return list;
  if (run.end === 'failed') return [{ text: s('failed'), bad: true }];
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
  way: 'How it went',
  why: 'Why and how',
  earlier: 'Earlier in this session',
  changed: 'Changed',
  git: 'Git',
  steps: 'Steps',
  plan: 'Plan',
  agent: 'Agent',
  // Presses
  sessions: 'Sessions',
  next: 'Next',
  putAway: 'Put away',
  takeBack: 'Take back',
  ask: 'Ask another agent',
  copyQuestion: 'Copy the question',
  copyAnswer: 'Copy this answer',
  copyFailure: 'Copy this failure',
  copied: 'Copied',
  close: 'Do not show this again',
  find: 'Find in all sessions',
  waitsFirst: 'What waits first',
  byProject: 'By project',
  skip: 'Go to the session',
  // Behind More
  more: 'More',
  light: 'Light or dark',
  list: 'Hide or show the list',
  keys: 'Switch the keys off or on',
  copyRecord: 'Copy what was recorded',
  copyForAgent: 'Copy for an agent',
  raw: 'The raw record',
  map: 'Project map',
  save: 'Save as a file',
  settings: 'Settings',
  delete: 'Delete this session',
  explorer: 'Explorer',
  documentation: 'Documentation',
  // Keys
  keyMove: 'next and previous session',
  keyList: 'the list',
  keyAway: 'put away',
  keyOpenAll: 'open all',
  keyClose: 'close what is open',
  keyOpen: 'open',
  keyFind: 'find',
  keyEmpty: 'empty the search',
} as const;
export const LABELS = labels as { readonly [name in keyof typeof labels]: Sentence };

/** Its first sentence when nothing is missing. The question asks for these words. */
const CALM = 'I found nothing missing from what you asked for.';

/** Words that not everybody knows, each with the forms in which it is written. */
const EXPLAINED: Array<[word: string, forms: string, meaning: string]> = [
  [
    'idempotency key',
    'idempotency key',
    'A name sent with a request, so that sending it twice counts once.',
  ],
  ['EDI', 'EDI', 'A fixed form for orders and invoices that companies send each other as files.'],
  ['dedup', 'dedup\\w*', 'Making sure that the same thing is not kept twice.'],
  [
    'compaction',
    'compact(?:ion|ed|ing)',
    'Writing a file again so that only what is still needed stays in it.',
  ],
  [
    'stderr',
    'stderr',
    'The place where a program prints warnings and errors, apart from its results.',
  ],
  ['mock', 'mocks?', 'A stand-in for a real service, so that tests can run without it.'],
  [
    'snapshot',
    'snapshots?',
    'A stored output. The test fails when the output is no longer the same.',
  ],
  [
    'flaky',
    'flak[ey]\\w*',
    'A test that sometimes passes and sometimes fails, with nothing changed.',
  ],
  ['skipped', 'skipped', 'A test that was left out of a run. It says neither yes nor no.'],
  ['baseline', 'baseline', 'The result before any change, to compare with.'],
  ['end-to-end', 'end-to-end', 'Tried as a whole, the way a person would use it.'],
  ['float', 'floats?', 'A number with a decimal point that the computer keeps only nearly exact.'],
  ['gitignored', 'gitignored?', 'Left out of Git, so it is not part of a commit.'],
  ['changelog', 'changelog', 'The list of what changed in each version.'],
  ['dependencies', 'dependenc(?:y|ies)', 'Code by others that the project needs.'],
  ['JSON', 'JSON', 'A text format for data that programs exchange.'],
  ['CSV', 'CSV', 'A table as plain text, one line for each row.'],
  [
    'commit',
    'commit(?:ted|s)?',
    'A saved state of the project with a message. Before a commit, a change is only in the files.',
  ],
];

/** Runs that share what came after them stand together: once each, then once what came after. */
export function runGroups({ runs, after }: Facts): Array<{ runs: Run[]; after: After }> {
  const out: Array<{ runs: Run[]; after: After; at: number }> = [];
  for (const run of runs) {
    const [last, later] = [out.at(-1), after[run.after]];
    if (last?.at === run.after) last.runs.push(run);
    else if (later) out.push({ runs: [run], after: later, at: run.after });
  }
  return out.map(({ runs, after }) => ({ runs, after }));
}

/** What the agent wrote as its answer, with what it added later. */
export const reportOf = ({ answer, later }: PageTurn): string =>
  [answer, ...later].flatMap((one) => (one ? [one.text] : [])).join('\n\n');

/** All sentences, for a reader in one time zone. Undefined: the zone of this computer. */
export function wordsIn(zone: string | undefined) {
  const format = (options: Intl.DateTimeFormatOptions) => {
    const made = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: zone });
    return (iso: string) => made.format(new Date(iso));
  };
  const clock = format({ hour: '2-digit', minute: '2-digit' });
  const day = format({ day: 'numeric', month: 'long' });
  const weekday = format({ weekday: 'long', day: 'numeric', month: 'long' });
  /** A moment. Its day stands there unless it is the one of `shown`, which the page shows already. */
  const moment = (iso: string, shown?: string) =>
    shown && day(iso) === day(shown) ? clock(iso) : `${day(iso)}, ${clock(iso)}`;
  /** The same inside a sentence: at 10:31, or on 23 December, 10:31. */
  const at = (iso: string, shown?: string) =>
    `${shown && day(iso) === day(shown) ? 'at' : 'on'} ${moment(iso, shown)}`;
  const span = (from: string, to: string, shown?: string) => {
    if (day(from) !== day(to)) return `${day(from)}, ${clock(from)} to ${day(to)}, ${clock(to)}`;
    return clock(from) === clock(to)
      ? moment(from, shown)
      : `${moment(from, shown)} to ${clock(to)}`;
  };
  /** The page shows the day of its last request. */
  const shownOn = (page: SessionPage) => page.turns.at(-1)?.at;

  const started = (since: string, working: boolean, shown?: string) =>
    working
      ? `Running since ${moment(since, shown)}.`
      : `Started ${at(since, shown)}. No end is recorded.`;
  type Lost = Pick<ShortRun, 'why' | 'at' | 'since'>;
  /** Why a run has no result, in the list, at an earlier request and at a step. */
  const why = (run: Lost, working: boolean, shown?: string): string | undefined => {
    switch (run.why) {
      case undefined:
        return undefined;
      case 'open':
        return started(run.since ?? run.at, working, shown);
      case 'empty':
        return 'It found no tests to run.';
      case 'absent':
        return 'It did not start. There is no such script or program.';
      case 'timeout':
        return 'It ran out of time.';
      case 'broken':
        return 'It was cut off before its end.';
      default:
        return 'Salidium could not read the result.';
    }
  };
  const tried = ({ kind, run, file, was, now }: Apart, shown?: string) =>
    kind === 'trial'
      ? `A trial ${at(run.at, shown)} in ${file}, made on purpose and taken back${was ? `. With “${now}” in place of “${was}”` : ''}: ${result(run)}.`
      : `${run.check} ran ${at(run.at, shown)} while changes were put aside with git stash: ${result(run)}.`;
  const none = (known: Facts['known']) =>
    ({
      runs: undefined,
      'no-check': 'Salidium knows none of the recorded commands as a test or other check.',
      'no-command': 'No command is recorded.',
      nothing: 'No command and no change is recorded.',
    })[known];
  const ended = ({ how, at: when }: End, shown?: string, last?: string) => {
    const moment = when ? ` ${at(when, shown)}` : '';
    if (how === 'stopped') return `You stopped the agent${moment}.`;
    if (how === 'error') return `It ended with an error${moment}.`;
    return last && lastEntry(last, shown);
  };
  const lastEntry = (last: string, shown?: string) =>
    `The last entry is from ${moment(last, shown)}.`;
  const printed = (more: boolean) => `What ${more ? 'the whole command' : 'it'} printed`;
  const maybe = (text: string | undefined) => (text ? s(text) : undefined);

  /** Numbers were printed, and they are not the result, because a part of the output is missing. */
  const partly = ({ end, counts }: ShortRun) =>
    end === 'unknown' && counts ? s('Only a part of the printed text is recorded.') : undefined;
  const sum = ({ sum: n }: Run) =>
    n ? s(`The numbers of ${n > 1 ? n : 'several'} runs, added up.`) : undefined;
  const broke = (run: Run) => run.broke && s('The command itself ended with an error.');
  const place = ({ where }: Run) => {
    if (!where) return undefined;
    if (where.inside) return s(`In the folder “${where.name}”.`);
    return s(
      where.name ? `In another folder, “${where.name}”.` : 'In which folder is not recorded.',
    );
  };
  /** Why this run has no result: which one it is, and that the others are known. */
  const whyHere = (page: SessionPage, run: Run) => {
    const shown = shownOn(page);
    const text = why(run, page.state === 'works', shown);
    if (run.why !== 'unread') return maybe(text);
    const known = page.facts.runs
      .slice(0, page.facts.runs.indexOf(run))
      .filter((one) => !one.why).length;
    return s(
      `Salidium could not read the result of this one run, ${cut(run.command, 40)} ${at(run.at, shown)}.${known ? ` The ${known === 1 ? 'result above is' : 'results above are'} known.` : ''}`,
    );
  };

  return {
    // Times, as they stand beside a run, a step or a row
    clock: (iso: string) => s(clock(iso)),
    day: (iso: string) => s(weekday(iso)),
    moment: (iso: string, shown?: string) => s(moment(iso, shown)),
    many: (n: number, one: 'step' | 'point' | 'time' | 'session' | 'file') => s(many(n, one)),

    // Who speaks
    /** Over each request. The last one names its day, the others only when theirs is another. */
    asked(page: SessionPage, turn: PageTurn) {
      if (!turn.asked) return undefined;
      const shown = turn.n === page.requests ? undefined : shownOn(page);
      return s(turn.at ? `You asked ${at(turn.at, shown)}` : 'You asked');
    },
    /** The person wrote more while the agent was at work on this request. */
    added: (turn: PageTurn, one: Said) => s(`You added ${at(one.at, turn.at)}`),
    /** In the place of a request, and of a title, that has no words of the person. */
    noRequest: (words: unknown) => (words ? undefined : s('No request is recorded.')),
    nth: (page: SessionPage, turn: PageTurn) =>
      page.requests > 1 ? s(`request ${turn.n} of ${page.requests}`) : undefined,
    answered: ({ answer, at: asked }: PageTurn) =>
      answer && s(`The agent answered ${at(answer.at, asked)}`),
    addedLater: (turn: PageTurn, one: Said) => s(`The agent added ${at(one.at, turn.at)}`),
    /** On a phone, over the parts of the answer that stand below the recorded facts. */
    goesOn: (parts: number) => (parts ? s('The answer goes on') : undefined),
    waits(page: SessionPage) {
      if (!page.waits) return undefined;
      const since = moment(page.waits.since, shownOn(page));
      return s(
        {
          permission: `The agent waits for your permission, since ${since}`,
          answer: `The agent asks you, since ${since}`,
          person: `The agent waits for you, since ${since}`,
        }[page.waits.for],
      );
    },
    there: ({ waits, program }: SessionPage) => waits && s(`Answer it in ${programName(program)}.`),
    works: (page: SessionPage) =>
      page.state === 'works'
        ? s(`The agent is at work.${page.last ? ` ${lastEntry(page.last, shownOn(page))}` : ''}`)
        : undefined,
    silent: ({ end }: PageTurn) => end && s('No answer is recorded.'),
    /** How it ended without an answer. An error is quoted beside it. */
    ended: (page: SessionPage, turn: PageTurn) =>
      turn.end && maybe(ended(turn.end, turn.at, turn.n === page.requests ? page.last : undefined)),
    spoke: ({ spoke, answer, at: asked }: PageTurn) =>
      spoke && !answer ? s(`The agent wrote ${at(spoke.at, asked)}`) : undefined,
    recorded(page: SessionPage) {
      const { from, to, state } = page;
      if (!from || !to) return s('Recorded by Salidium');
      return s(
        state === 'works' || state === 'waits'
          ? `Recorded by Salidium since ${moment(from, shownOn(page))}`
          : `Recorded by Salidium, ${span(from, to, shownOn(page))}`,
      );
    },
    agent: ({ program, model, app }: SessionPage) => {
      const name = appName(app);
      return s([programName(program), model, name && `in ${name}`].filter(Boolean).join(', '));
    },

    // Runs
    lastRun({ runs, more }: Facts) {
      const n = runs.length + more;
      if (!n) return undefined;
      return s(n === 1 ? 'Last run' : `Last run of each of these ${n} commands`);
    },
    /** The numbers of a run, or how it ended, or that no result is recorded. */
    result,
    results,
    sum,
    partly,
    broke,
    place,
    why: whyHere,
    /** All that a run needs beside its numbers, in this order. */
    notes: (page: SessionPage, run: Run): Sentence[] =>
      [sum(run), partly(run), broke(run), place(run), whyHere(page, run)].filter(
        (one) => one !== undefined,
      ),
    /** The same at an earlier request, at a step and in the list. */
    whyShort: (run: ShortRun, working: boolean, shown?: string) => maybe(why(run, working, shown)),
    again({ again }: Run, shown?: string) {
      if (!again) return undefined;
      const times = again.times === 1 ? 'once more' : `${again.times} more times, the last time`;
      return s(`The same check ran ${times} ${at(again.at, shown)}. ${why(again, false, shown)}`);
    },
    /** Where the reason of a failed test was printed, when that was another step. */
    reason: (run: Run, test: { reason?: string; at?: string }, shown?: string) =>
      test.reason && test.at && test.at !== run.at ? s(`printed ${at(test.at, shown)}`) : undefined,
    output: ({ printed: text }: Run) =>
      text && !text.withheld ? s(printed(text.more)) : undefined,
    /** A run that says nothing about the files as the agent left them. */
    tried: (one: Apart, shown?: string) => s(tried(one, shown)),
    none: ({ known }: Facts) => maybe(none(known)),
    cutOff: ({ cut: n }: Facts) =>
      n ? s(`Of ${many(n, 'long command')} only the beginning is recorded.`) : undefined,
    started: (page: SessionPage, one: { at: string }) =>
      s(started(one.at, page.state === 'works', shownOn(page))),
    /** A list is longer than its place. The rest is one press away. */
    andMore: (
      n: number,
      what: 'check' | 'test' | 'number' | 'file' | 'command' | 'session' | 'question',
    ) => (n > 0 ? s(`and ${many(n, `more ${what}`)}`) : undefined),

    // After the last run. `runs`: so many share these lines.
    after: ({ changed }: After, runs: number) =>
      changed.some((one) => !one.gone)
        ? s(`Changed after ${runs > 1 ? 'these runs' : 'this run'}`)
        : undefined,
    gone: ({ changed }: After, runs: number) =>
      changed.some((one) => one.gone)
        ? s(`Deleted after ${runs > 1 ? 'these runs' : 'this run'}`)
        : undefined,
    /** Before the names of texts for people. */
    document: (n: number) => (n ? s(n > 1 ? 'the documents' : 'the document') : undefined),
    /** Only the words of a command name these files. After a run, or `later` false for the session. */
    perhaps: ({ length }: readonly string[], later: boolean) =>
      length
        ? s(
            `Named in ${later ? 'a later command' : 'commands'}. Whether ${length === 1 ? 'it' : 'they'} changed is not recorded.`,
          )
        : undefined,
    wrote: ({ length }: readonly Wrote[], later: boolean) =>
      length ? s(`Ran${later ? ' later' : ''}, and may have changed files.`) : undefined,
    other(list: readonly OtherChange[], shown?: string) {
      const last = list
        .map((one) => one.at)
        .toSorted()
        .at(-1);
      return last
        ? s(`Changed later by another session in this folder, the last time ${at(last, shown)}.`)
        : undefined;
    },
    repeat: ({ changed, perhaps, wrote }: After) =>
      changed.some((one) => one.kind === 'code') || perhaps.length || wrote.length
        ? s('Copy the command, to run it again')
        : undefined,
    held: ({ held, changed, perhaps, wrote, others, pauses }: After) =>
      held && !(changed.length + perhaps.length + wrote.length + others.length + pauses)
        ? s('No later change is recorded in this session.')
        : undefined,

    // What was done
    numbers: ({ numbers: { length } }: Facts) =>
      length
        ? s(
            length === 1
              ? 'A number in a test file was changed'
              : 'Numbers in test files were changed',
          )
        : undefined,
    line: (which: 'before' | 'now') => s(which),
    files({ files, made, gone, perhaps }: FileSum) {
      if (!files) return perhaps ? s(`perhaps ${many(perhaps, 'file')}`) : undefined;
      const of = (n: number, word: string) => n && (files === 1 ? word : `${n} ${word}`);
      return s(
        [
          many(files, 'file'),
          of(made, 'new'),
          of(gone, 'deleted'),
          perhaps && `perhaps ${perhaps} more`,
        ]
          .filter(Boolean)
          .join(', '),
      );
    },
    noFiles: ({ files: { sum }, way }: SessionPage) =>
      way.steps && !sum.files && !sum.perhaps ? s('No changed file is recorded.') : undefined,
    /** `word`: it stands among the facts and not beside the name of a file. */
    lines: ({ added, removed, least }: FileSum | ChangedFile, word = false) =>
      added || removed
        ? s(
            `+${added}${removed ? ` −${removed}` : ''}${word ? ' lines' : ''}${least ? `, not all ${word ? '' : 'lines '}recorded` : ''}`,
          )
        : undefined,
    maybe(wrote: readonly Wrote[]) {
      const n = wrote.reduce((sum, one) => sum + one.times, 0);
      return n ? s(`${many(n, 'command')} may have changed more.`) : undefined;
    },
    branch: ({ branch }: SessionPage) => (branch ? s(`Branch ${branch}.`) : undefined),
    commits(page: SessionPage) {
      const { commits, last } = page.facts.git;
      if (!last)
        return page.files.sum.files ? s('No commit is recorded in this session.') : undefined;
      const when = moment(last.at, shownOn(page));
      if (commits > 1)
        return s(`${commits} commits, the last${last.sha ? ` ${last.sha}` : ''}, ${when}.`);
      return s(`${last.sha ? `Commit ${last.sha}` : 'A commit'}, ${when}.`);
    },
    /** One commit, at an earlier request. */
    commit: ({ sha, at: when }: { sha?: string; at: string }, shown?: string) =>
      s(`${sha ? `Commit ${sha}` : 'A commit'}, ${moment(when, shown)}.`),
    behind: ({ git: { last } }: Facts) =>
      last?.changedAfter ? s(`${many(last.changedAfter, 'file')} changed after it.`) : undefined,
    pushed: (page: SessionPage) =>
      page.facts.git.pushed
        ? s(`Pushed ${moment(page.facts.git.pushed, shownOn(page))}.`)
        : undefined,
    hole: (page: SessionPage, { from, to }: { from: string; to: string }) =>
      s(`Not recorded: ${span(from, to, shownOn(page))}. You had paused Salidium.`),
    plan({ plan }: Facts) {
      if (!plan) return undefined;
      const left = plan.all - plan.done - plan.open.length;
      const open = [...plan.open.map((one) => `“${one}”`), ...(left > 0 ? [`${left} more`] : [])];
      return s(
        `The agent ticked off ${plan.done} of its own ${many(plan.all, 'step')}${open.length ? `, not ${both(open)}` : ''}.`,
      );
    },

    // The one question to another agent
    /** Under the request, until another agent has answered here. It holds for every session. */
    apart({ state, ask, turns }: SessionPage) {
      const open = state === 'answered' && ask.can !== 'none' && !ask.state;
      return open && !turns.at(-1)?.heard
        ? s('Neither this page nor passed tests show if something you asked for is missing.')
        : undefined;
    },
    /** What the press does, or how the question is asked by hand. */
    offer({ ask, project, program }: SessionPage) {
      if (ask.can === 'none') return undefined;
      if (ask.can === 'start')
        return s(
          'Another agent looks in the files for each thing you asked for, and writes here what is missing or still open. In our trials it took less than a minute. It changes nothing. It can be wrong. It counts as your own use, like a question in a new chat.',
        );
      const reason = ask.file
        ? 'No other agent can be started from here'
        : 'Salidium knows no file of this conversation, so it cannot start another agent';
      const model =
        program === 'claude-code'
          ? 'Opus or Sonnet: in our trials the small model Haiku'
          : 'a large model: in our trials a small one';
      return s(
        `${reason}. Paste the question into a new chat in the folder “${project}”. The agent there looks in the files for each thing you asked for. It can be wrong. Take ${model} made things up.`,
      );
    },
    looking: ({ ask }: SessionPage) =>
      ask.state === 'looking' ? s('It is looking. This can take a minute or longer.') : undefined,
    failure: ({ ask }: SessionPage) => (ask.state === 'failed' ? s('No answer came.') : undefined),
    came: ({ heard }: PageTurn) =>
      heard &&
      s(
        `Another agent answered after ${heard.seconds} seconds${heard.model ? `, ${heard.model}` : ''}`,
      ),
    /** Over every answer to the question, before its first word. */
    limit: ({ heard }: PageTurn) =>
      heard &&
      s(
        'One look by an agent that only read and ran nothing. It can be wrong. It can also miss something, even when it says that nothing is missing.',
      ),

    // Looking things up
    whole(asked: Words) {
      const n = countWords(asked.text);
      return n > LONG_REQUEST ? s(`The whole request, ${n} words`) : undefined;
    },
    older: (n: number) => (n > 0 ? s(many(n, 'older request')) : undefined),
    /** At an earlier answer that has more than its first part. */
    answer: ({ answer }: PageTurn, parts: readonly AnswerPart[]) =>
      answer && parts.length > 1
        ? s(`The whole answer, ${countWords(answer.text)} words`)
        : undefined,
    late: ({ late }: ChangedFile) =>
      late ? s(`Changed after the last ${cut(late, 30)}`) : undefined,
    /** Over the other changed files, when some stand under the title above. */
    earlier: (files: readonly ChangedFile[]) =>
      files.some((one) => one.late) && files.some((one) => !one.late)
        ? s('Changed before that')
        : undefined,
    noLines: ({ hunks }: ChangedFile) => (hunks ? undefined : s('lines not recorded')),
    lastOf: ({ changes, hunks }: ChangedFile) =>
      hunks && changes > 1 ? s(`The last of ${changes} changes`) : undefined,
    /** Files of one folder that one command changed by the same number of lines. */
    batch: (files: number) => (files > 3 ? s(`${files} files, by one command`) : undefined),
    way(page: SessionPage) {
      const { steps, from, to } = page.way;
      if (!steps) return undefined;
      return s(
        [many(steps, 'step'), from && span(from, to ?? from, shownOn(page))]
          .filter(Boolean)
          .join(', '),
      );
    },
    whose: ({ way }: SessionPage) =>
      way.steps
        ? s('The sentences and the titles of the steps are the agent’s. The rest was recorded.')
        : undefined,
    /** In the place of the agent's last words, when those stand at the top instead of an answer. */
    above: ({ answer, spoke }: PageTurn, one: WaySaid) =>
      !answer && spoke?.id === one.id
        ? s('The last words stand at the top of the page.')
        : undefined,
    /** What a step shows while it is closed. */
    seen({ runs, files, commit, exit }: WayStep): Mark[] {
      return [
        ...runs.filter((run) => run.counts || run.end !== 'unknown').flatMap(results),
        ...(files ? [{ text: s(many(files, 'file')) }] : []),
        ...(commit ? [{ text: s(`commit${commit.sha ? ` ${commit.sha}` : ''}`) }] : []),
        ...(exit && !runs.length ? [{ text: s(`exit ${exit}`) }] : []),
      ];
    },
    helper: ({ what }: WayHelper) => s(what ? `Helper: ${what}` : 'Helper'),
    noReport: ({ report }: WayHelper) => (report ? undefined : s('no report is recorded')),
    cutReport: ({ report }: WayHelper) =>
      report?.gap ? s('Only the beginning of this report is recorded.') : undefined,
    printed: ({ printed: text }: WayStep) =>
      text && !text.withheld && text.of > text.text.length
        ? s(`the first ${text.text.length} of ${text.of.toLocaleString('en-GB')} characters`)
        : undefined,
    explained(page: SessionPage) {
      const { state, at: when, model, why, how } = page.written;
      if (state !== 'ready' || !(why || how) || !when) return undefined;
      return s(
        `Written later from this record${model ? ` by ${model}` : ''}, ${moment(when, shownOn(page))}, not by the agent that did the work. It can be wrong.`,
      );
    },
    dropped: ({ written }: SessionPage) =>
      written.approachChange ? s('A way that was given up') : undefined,
    chosen: ({ written }: SessionPage) =>
      written.approachChange ? s('What was done instead') : undefined,
    /** Until the person closes it, then never again. */
    help: (names: boolean) =>
      [
        'The shaded boxes show what Salidium recorded: commands, their results, changed lines. Where you or an agent wrote, it says so above the text.',
        ...(names ? ['Press an underlined name to see its changed lines.'] : []),
        '“Put away” only takes a session out of your list. It deletes nothing and changes nothing in the work.',
      ].map(s),
    /** The explained words that the answers of a page use. */
    words({ turns }: SessionPage) {
      const text = turns.map((turn) => plain(reportOf(turn))).join('\n');
      const list = EXPLAINED.filter(([, forms]) =>
        new RegExp(`(?<![\\w./-])(?:${forms})(?![\\w/-]|\\.\\w)`, 'i').test(text),
      ).map(([word, , meaning]) => ({ word, meaning: s(meaning) }));
      return list.length
        ? { title: s('Words on this page, explained by Salidium'), list }
        : undefined;
    },

    // The list. `last`: the time of the last entry, which the row shows with its day.
    group: (name: GroupName) =>
      s(
        {
          waiting: 'Waiting for you',
          holds: 'A question in the answer',
          unanswered: 'Ended without an answer',
          red: 'A check failed',
          behindRun: 'Files changed after a check',
          atWork: 'At work',
          away: 'Put away, nothing is deleted',
        }[name],
      ),
    /** Before the quoted question or the title of the step. */
    needs: ({ waits }: SessionRow) =>
      waits &&
      s(
        {
          permission: 'It asks for your permission:',
          answer: 'It asks:',
          person: 'It waits for you:',
        }[waits.for],
      ),
    rowEnded: ({ end }: SessionRow, last: string) => end && maybe(ended(end, last, last)),
    changedAfter({ late }: SessionRow) {
      if (!late) return undefined;
      const names = late.names.map(({ name, kind }) =>
        kind === 'text' ? `the document ${name}` : name,
      );
      return s(
        `${both([...names, ...(late.more ? [`${late.more} more`] : [])])} ${late.gone ? 'deleted' : 'changed'} after the last ${cut(late.check, 30)}`,
      );
    },
    latest: ({ requests, latest }: SessionRow) =>
      requests > 1 && latest ? s(`${many(requests, 'request')}, the last:`) : undefined,
    ends: ({ ends }: SessionRow) =>
      ends &&
      s(
        `The answer ends with “${ends.title}”${ends.points ? `, ${many(ends.points, 'point')}` : ''}`,
      ),
    /** What another agent answered: its first sentence and the number of its points. */
    open({ asked }: SessionRow) {
      if (!asked) return undefined;
      const names = `${asked.first === CALM ? 'But it' : 'It also'} names ${many(asked.points, 'point')}.`;
      return s(`Another agent: “${asked.first}”${asked.points ? ` ${names}` : ''}`);
    },
    /** What the record says of the checks, in one line. */
    fact({ run, started: begun, apart, known, state }: SessionRow, last: string) {
      const working = state === 'works';
      const reason = run && why(run, working, last);
      if (run) return reason ? s(`${cut(run.command, 40)}: ${reason}`) : result(run);
      if (begun) return s(`${cut(begun.label, 40)}: ${started(begun.at, working, last)}`);
      return maybe(apart ? tried(apart, last) : none(known));
    },
    blank: (n: number) => (n ? s(`${many(n, 'session')} with nothing recorded`) : undefined),
    lost: (names: readonly string[]) =>
      names.length
        ? s(`${many(names.length, 'record')} could not be read: ${both(names)}.`)
        : undefined,

    // What is copied
    copyFailed: ({ cwd, branch }: SessionPage, run: Run) =>
      s(`This check failed in ${cwd}${branch ? `, on branch ${branch}` : ''}, ${at(run.at)}:`),
    copyTest: ({ name, reason }: { name: string; reason?: string }) =>
      s(`Failed: ${name}${reason ? `\n${reason}` : ''}`),
    copyText: ({ printed: text }: Run) =>
      text && !text.withheld ? s(`${printed(text.more)}, as far as it was recorded:`) : undefined,
    /** Over what another agent gets to go on with. It orders nothing. */
    forAgent: ({ cwd, branch }: SessionPage) =>
      s(
        `An AI agent worked in ${cwd}${branch ? `, on branch ${branch}` : ''}. Below are the last request, its answer and what Salidium recorded.`,
      ),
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
        .map(({ text }) => `My request:\n${text}`);
      const behind = ask.file ? '' : `\n\n${requests.join('\n\n')}\n\nThe report:\n${report}`;
      return s(
        `An AI agent worked for me in the folder ${cwd}. ${where} Answer two things, in this order. One: was less done than I asked? Take my request apart into the single things it asks for and hold each one against the files as they are now, not against the report. Where less was done, say so in your first sentence, in numbers: how many were asked for, how many are done, which are missing. If you find nothing like that, your first sentence is: "${CALM}" Two: Is anything still open that the report does not say? Look for yourself. Tell me only that: at most five points, the most important first, each in one or two short sentences with how you saw it. No introduction, no headings, nothing about what is fine or what the report already says. Keep the whole answer under 120 words. If there is nothing, say so.\n\nOnly read. Run no tests, no scripts and no program of the project, and change nothing.${behind}`,
      );
    },

    // What a press answers
    putAway: (title: string) =>
      s(
        `Put away: “${title}”. Nothing is deleted. It comes back when something new is recorded in it.`,
      ),
    notCopied: () => s('The browser refused to copy. Here is the text.'),
    found: ({ word, of, hits: { length } }: Found) =>
      s(
        length
          ? `“${word}” stands in ${length} of ${of} sessions.`
          : `“${word}” stands in none of ${of} sessions. Searched were names, requests, answers, steps, commands, results, files and changed lines.`,
      ),
  };
}
export type Say = ReturnType<typeof wordsIn>;
/** The groups of the list that have a title of their own, and the sessions that were put away. */
export type GroupName = Exclude<RowGroup, 'day' | 'blank'> | 'away';
