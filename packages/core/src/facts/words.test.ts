import type {
  After,
  ChangedFile,
  LeftOut,
  OtherChange,
  PageTurn,
  Run,
  SessionPage,
  ShortRun,
  WayEntry,
  WaySaid,
  WayStep,
  Words,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ExampleName,
  type ExamplePage,
  examplePages,
  unreadableSummary,
} from '../testing/examplePages.ts';
import { blocks, near, parts } from './answerText.ts';
import { copiedCommands } from './copied.ts';
import { runGroups } from './runGroups.ts';
import { LABELS, type Mark, type Say, wordsIn } from './words.ts';

// The only test that writes the sentences out. Every other one asks words.ts for them.

const say = wordsIn('UTC');
type Said = string | undefined;
type Place = (example: ExamplePage) => Said[];

const { shown, shownOver } = say;
const inOne = (line: Mark[]) => line.map(({ text }) => text).join('');
const words = ({ turns }: SessionPage): Words[] =>
  turns.flatMap(({ asked, added, answer, later, spoke }) =>
    [asked, ...added, answer, ...later, spoke].filter((one) => one !== undefined),
  );
const page =
  (f: (page: SessionPage) => Said | Said[]): Place =>
  (example) =>
    [f(example.page)].flat();
const turns = (f: (page: SessionPage, turn: PageTurn) => Said | Said[]) =>
  page((x) => x.turns.flatMap((turn) => f(x, turn)));
const runs = (f: (run: Run, page: SessionPage) => Said | Said[]) =>
  page((x) => x.facts.runs.flatMap((run) => f(run, x)));
const later = (f: (after: After, since?: string) => Said) =>
  page((x) => {
    const { shown, rest, all } = runGroups(say, x);
    return [...shown, ...rest, ...(all ? [all] : [])].map((one) => f(one.after, one.since));
  });
const files = (f: (file: ChangedFile) => Said) => page((x) => x.files.list.map(f));
const entries =
  (f: (entry: WayEntry, turn: PageTurn, page: SessionPage) => Said | Said[]): Place =>
  ({ page, ways }) =>
    ways.flatMap((way) => {
      const turn = page.turns.find((one) => one.id === way.turn);
      return turn ? way.entries.flatMap((entry) => f(entry, turn, page)) : [];
    });
const steps = (f: (step: WayStep, page: SessionPage) => Said | Said[]) =>
  entries((entry, _turn, x) => {
    if (entry.is === 'said') return [];
    return (entry.is === 'step' ? [entry] : entry.steps).flatMap((step) => f(step, x));
  });

/** Where the page and the row ask for a sentence. */
const places = {
  asked: turns(say.asked),
  added: turns((_page, turn) => turn.added.map((one) => say.added(turn, one))),
  noRequest: turns((_page, turn) => say.noRequest(turn.asked)),
  nth: turns(say.nth),
  answered: turns((_page, turn) => say.answered(turn)),
  addedLater: turns((_page, turn) => turn.later.map((one) => say.addedLater(turn, one))),
  waits: page(say.waits),
  there: page(say.there),
  works: page(say.works),
  silent: turns((_page, turn) => say.silent(turn)),
  ended: turns(say.ended),
  spoke: turns((_page, turn) => say.spoke(turn)),
  recorded: page(say.recorded),
  agent: page(say.agent),
  lastRun: page((x) => say.lastRun(x.facts)),
  result: runs(say.result),
  among: runs(say.among),
  sum: runs(say.sum),
  partly: runs(say.partly),
  part: runs(say.part),
  broke: runs(say.broke),
  conflict: runs(say.conflict),
  place: runs(say.place),
  brief: turns((x, turn) =>
    turn.did.runs.map((run) => inOne(say.brief(run, x.state === 'works', shownOver(turn)))),
  ),
  why: runs((run, x) => say.why(x, run)),
  whyShort: steps((step, x) =>
    step.runs.map((run) => say.whyShort(run, x.state === 'works', shown(x))),
  ),
  again: runs((run, x) => say.again(run, shown(x))),
  reason: runs((run, x) => (run.failed ?? []).map((one) => say.reason(run, one, shown(x)))),
  output: runs(say.output),
  tried: page((x) => x.facts.apart.map((one) => say.tried(one, shown(x)))),
  stashes: page((x) => say.stashes(x.facts, shown(x))),
  none: page((x) => say.none(x.facts)),
  claim: page((x) => say.claim(x.facts)),
  cutOff: page((x) => say.cutOff(x.facts)),
  started: page((x) => x.facts.started.map((one) => say.started(x, one))),
  after: later(say.after),
  gone: later(say.gone),
  perhaps: (example) => [
    ...later((after, since) => say.perhaps(after.perhaps, true, since))(example),
    say.perhaps(example.page.files.perhaps, false),
  ],
  wrote: (example) => [
    ...later((after, since) => say.wrote(after.wrote, true, since))(example),
    say.wrote(example.page.files.wrote, false),
  ],
  other: (example) => {
    const day = shown(example.page);
    return [
      ...later((after, since) => say.other(after.others, day, undefined, since))(example),
      say.other(example.page.facts.others, day),
    ];
  },
  uncompared: page((x) => say.uncompared(x.facts)),
  repeat: page((x) => copiedCommands(say, x.facts)?.label),
  held: later(say.held),
  lostTests: page((x) => say.lostTests(x.facts.lostTests)),
  numbers: page((x) => say.numbers(x.facts)),
  files: page((x) => say.files(x.files.sum)),
  noFiles: page(say.noFiles),
  lines: page((x) => say.lines(x.files.sum, true)),
  passed: page((x) => say.passed(x.files)),
  maybe: page((x) => say.maybe(x.files)),
  branch: page(say.branch),
  commits: page(say.commits),
  commit: turns((_page, turn) => turn.did.commits.map((one) => say.commit(one, shownOver(turn)))),
  leftOut: page((x) => say.leftOut(x.facts)),
  behind: page((x) => say.behind(x.facts)),
  pushed: page(say.pushed),
  hole: page((x) => x.facts.pauses.map((one) => say.hole(x, one))),
  plan: page((x) => say.plan(x.facts)),
  apart: page(say.apart),
  offer: page(say.offer),
  unseen: page(say.unseen),
  looking: page(say.looking),
  failure: page(say.failure),
  came: turns((_page, turn) => say.came(turn)),
  limit: turns((_page, turn) => say.limit(turn)),
  whole: turns((_page, turn) => turn.asked && say.whole(turn.asked)),
  older: page((x) => say.older(x.requests - x.turns.length)),
  answer: turns((x, turn) =>
    turn.answer && turn.n < x.requests ? say.answer(turn, parts(blocks(turn.answer))) : undefined,
  ),
  late: files(say.late),
  earlier: page((x) => say.earlier(x.files.list)),
  yours: files(say.yours),
  newOrGone: files(say.newOrGone),
  movedFrom: files(say.movedFrom),
  times: page((x) => x.files.wrote.map(say.times)),
  noSteps: ({ ways }) => ways.map(say.noSteps),
  outside: page((x) => say.outside(x.files)),
  withheld: page((x) =>
    [...x.files.list, ...x.facts.runs.flatMap((run) => run.printed ?? [])].map(say.withheld),
  ),
  gap: page((x) => words(x).flatMap((one) => (one.gap ? say.gap(one.gap) : undefined))),
  left: page((x) => words(x).map(say.left)),
  noLines: files(say.noLines),
  lastOf: files(say.lastOf),
  way: page(say.way),
  whose: page(say.whose),
  above: entries((entry, turn) => (entry.is === 'said' ? say.above(turn, entry) : undefined)),
  seen: steps((step) => say.seen(step).map((one) => one.text)),
  how: steps((step, x) => say.how(step, x.state === 'works')),
  helper: entries((entry) => (entry.is === 'helper' ? say.helper(entry) : undefined)),
  noReport: entries((entry) => (entry.is === 'helper' ? say.noReport(entry) : undefined)),
  cutReport: entries((entry) => (entry.is === 'helper' ? say.cutReport(entry) : undefined)),
  printed: steps(say.printed),
  writing: page(say.writing),
  explained: page(say.explained),
  dropped: page(say.dropped),
  chosen: page(say.chosen),
  words: page((x) => say.words(x)?.list.map((one) => one.word)),
  needs: ({ row }) => [say.needs(row)],
  rowEnded: ({ row, page: { last } }) => [last && say.rowEnded(row, last)],
  changedAfter: ({ row }) => [say.changedAfter(row)],
  latest: ({ row }) => [say.latest(row)],
  ends: ({ row }) => [say.ends(row)],
  open: ({ row }) => [say.open(row)],
  fact: ({ row, page: { last } }) => [say.fact(row, last ?? '')],
  copyFailed: runs((run, x) => (run.failed ? say.copyFailed(x, run) : undefined)),
  copyTest: runs((run) => (run.failed ?? []).map((one) => say.copyTest(one))),
  copyText: runs(say.copyText),
} satisfies Partial<Record<keyof Say, Place>>;

/** What needs no example: a mark, a title, a text that is copied or a whole answer. */
const WITHOUT_A_PLACE: Array<keyof Say> = [
  'clock',
  'day',
  'moment',
  'listed',
  'shown',
  'shownOver',
  'shownAt',
  'marks',
  'many',
  'goesOn',
  'results',
  'notes',
  'paused',
  'ofAll',
  'since',
  'andMore',
  'document',
  'line',
  'atLine',
  'batch',
  'help',
  'group',
  'blank',
  'lost',
  'noRow',
  'forAgent',
  'prompt',
  'putAway',
  'putBack',
  'folder',
  'background',
  'notCopied',
  'notDone',
  'found',
  'searching',
  'unfound',
  'begin',
  'earlierLines',
  'connect',
  'unsearched',
  'busy',
  'stillLooking',
  'newest',
  'reading',
  'asksNow',
  'offline',
  'restart',
  'shared',
  'notAll',
  'deleted',
  'outdated',
];

const NO_STEPS = 'No steps are recorded for this request.';
const names = Object.keys(examplePages) as ExampleName[];
type On = Partial<Record<ExampleName, string | string[]>>;
/** `not`: it stands on every example but these, and `on` writes only a few of them out. */
const expected: Record<keyof typeof places, On | { not: ExampleName[]; on: On }> = {
  asked: {
    not: ['blank', 'named'],
    on: {
      passed: 'You asked on 24 December, 09:41',
      newRequest: ['You asked at 09:41', 'You asked on 24 December, 15:57'],
      talk: 'You asked on 23 December, 17:02',
    },
  },
  added: { long: 'You added at 09:20', requests: 'You added at 16:53' },
  noRequest: { blank: 'No request text is recorded.', named: 'No request text is recorded.' },
  nth: {
    newRequest: ['request 1 of 2', 'request 2 of 2'],
    requests: Array.from({ length: 20 }, (_, n) => `request ${n + 3} of 22`),
  },
  answered: {
    not: ['permission', 'question', 'atWork', 'atWorkLater', 'stopped', 'error', 'silent', 'blank'],
    on: {
      passed: 'The agent answered at 09:53',
      newRequest: 'The agent answered at 09:53',
      named: 'The agent answered on 24 December, 11:58',
    },
  },
  addedLater: { spokeLater: 'The agent added at 13:21' },
  waits: {
    permission: 'The agent has been waiting for your permission since 15:52',
    question: 'The agent has been waiting for your answer since 15:33',
    waitsAgain: 'The agent has been waiting for your input since 15:11',
  },
  there: {
    permission: 'Respond in Claude Code.',
    question: 'Respond in Claude Code.',
    waitsAgain: 'Respond in Claude Code.',
  },
  works: {
    atWork: 'The agent is working. The last recorded activity was at 15:57.',
    atWorkLater: 'The agent is working. The last recorded activity was at 15:59.',
    newRequest: 'The agent is working. The last recorded activity was at 15:58.',
  },
  silent: {
    stopped: 'No answer is recorded.',
    error: 'No answer is recorded.',
    silent: 'No answer is recorded.',
    blank: 'No answer is recorded.',
    requests: ['No answer is recorded.', 'No answer is recorded.'],
  },
  ended: {
    stopped: 'You stopped the agent at 12:14.',
    error: 'The agent stopped with an error at 12:32.',
    silent: 'The last recorded activity was at 12:04.',
    // No words of a request stand there, and so no day.
    blank: 'The last recorded activity was on 22 December, 08:00.',
    // The last entry of the session says nothing about an earlier request.
    requests: 'You stopped the agent at 15:52.',
  },
  spoke: {
    permission: 'The agent wrote at 15:51',
    atWork: 'The agent wrote at 15:56',
    atWorkLater: 'The agent wrote at 15:59',
    stopped: 'The agent wrote at 12:13',
    silent: 'The agent wrote at 12:03',
  },
  recorded: {
    not: [],
    on: {
      passed: 'Recorded by Salidium, 09:41 to 09:53',
      atWork: 'Recorded by Salidium since 15:44',
      permission: 'Recorded by Salidium since 15:40',
    },
  },
  agent: {
    not: [],
    on: {
      passed: 'Claude Code, claude-sonnet-5',
      failed: 'Claude Code, claude-sonnet-5, in VS Code',
    },
  },
  lastRun: {
    not: [
      'talk',
      'link',
      'questions',
      'permission',
      'question',
      'waitsAgain',
      'atWork',
      'stopped',
      'error',
      'silent',
      'blank',
      'trial',
      'noCheck',
      'openCode',
    ],
    on: {
      passed: 'Last run',
      failed: 'Last run of each of these 2 commands',
      long: 'Last run of each of these 45 commands',
    },
  },
  result: {
    not: [
      'talk',
      'link',
      'questions',
      'permission',
      'question',
      'waitsAgain',
      'atWork',
      'stopped',
      'error',
      'silent',
      'blank',
      'trial',
      'noCheck',
      'openCode',
    ],
    on: {
      passed: '48 passed',
      failed: ['41 passed, 1 failed', 'passed'],
      changedAfter: '31 passed, 2 skipped',
      withheld: 'no result recorded',
    },
  },
  among: {
    whichFailed:
      'One of these checks failed: npm run lint, npm run typecheck and npm test. The record does not show which one.',
  },
  part: { odd: 'This run may have covered only a part of the tests.' },
  conflict: { odd: 'The records of this run contradict each other.' },
  sum: { odd: 'Combined numbers of 3 runs.' },
  partly: {
    odd: 'The recorded output is incomplete, so these numbers may not be the final result.',
  },
  broke: { odd: 'The command itself reported an error.' },
  place: {
    odd: [
      'Run in the folder “tools”.',
      'The folder in which it ran is not recorded.',
      'Run in another folder, “gateway”.',
    ],
  },
  why: {
    whichFailed:
      'A program that the command needs was not found. The result of the check is not known.',
    blind: [
      'The exit code of this check is not recorded, and its output does not show whether it passed.',
      'No tests ran.',
      'The command exceeded its time limit.',
      'The command was interrupted, and no end of this check is recorded.',
      'The output was not kept, because the command read a file that can hold credentials.',
      'The check did not start. Its script or program was not found.',
    ],
    odd: 'Salidium could not determine the result of this run, go test ./... at 08:53.',
    withheld: 'The output was not kept, because the command read a file that can hold credentials.',
  },
  whyShort: {
    whichFailed:
      'A program that the command needs was not found. The result of the check is not known.',
    blind: [
      'The output was not kept, because the command read a file that can hold credentials.',
      'The check did not start. Its script or program was not found.',
      'The command was interrupted, and no end of this check is recorded.',
      'The command exceeded its time limit.',
      'No tests ran.',
      ...Array(2).fill('The command exceeded its time limit.'),
      'The exit code of this check is not recorded, and its output does not show whether it passed.',
    ],
    odd: 'Salidium could not determine the result.',
    withheld: 'The output was not kept, because the command read a file that can hold credentials.',
  },
  again: {
    blind:
      'The same check ran 2 more times, most recently at 08:40. The command exceeded its time limit.',
  },
  reason: { failed: 'from the output at 10:23' },
  output: {
    failed: 'Output of the entire command',
    blind: ['Output of this run', 'Output of this run', 'Output of this run', 'Output of this run'],
    whichFailed: 'Output of the entire command',
    odd: ['Output of this run', 'End of the output of this run'],
  },
  tried: {
    trial: [
      'Temporary change at 09:20 in src/size.ts, reverted afterwards. With “Math.floor” instead of “Math.round”: 9 passed, 2 failed.',
      'npm test ran at 09:24 while the changes were stashed (git stash): 11 passed.',
    ],
  },
  stashes: {},
  none: {
    talk: 'No commands and no changes are recorded.',
    link: 'No commands and no changes are recorded.',
    error: 'No commands and no changes are recorded.',
    blank: 'No commands and no changes are recorded.',
    questions: 'Salidium recognizes none of the recorded commands as a test or other check.',
    permission: 'Salidium recognizes none of the recorded commands as a test or other check.',
    noCheck: 'Salidium recognizes none of the recorded commands as a test or other check.',
    question: 'No commands are recorded.',
    waitsAgain: 'No commands are recorded.',
    stopped: 'No commands are recorded.',
    openCode: 'No commands are recorded.',
  },
  claim: {
    noCheck:
      'The agent reports passing tests: “I tried it on the twelve sample photos, and all tests pass.” Salidium recognized no passing run in this session.',
  },
  cutOff: { noCheck: '1 long command is recorded only in part.' },
  started: {
    atWork: 'Running since 15:57.',
    silent: 'Started at 12:04. No completion is recorded.',
  },
  after: {
    changedAfter: 'Changed after this run',
    atWorkLater: 'Changed after this run',
    long: 'Changed after these 40 runs',
  },
  gone: { changedAfter: 'Deleted after this run' },
  perhaps: {
    changedAfter: [
      'Referenced by a later command. Whether it was changed is not recorded.',
      'Referenced by commands. Whether it was changed is not recorded.',
    ],
    noCheck: 'Referenced by commands. Whether it was changed is not recorded.',
  },
  wrote: {
    changedAfter: ['Executed later and may have modified files.', 'May have modified files.'],
    whichFailed: 'May have modified files.',
    noCheck: 'May have modified files.',
    numbers: 'May have modified files.',
  },
  other: {
    changedAfter:
      'Changed later by 2 other sessions in this folder and in another working tree of this repository, most recently at 11:40.',
    questions: 'Changed later by another session in this folder, most recently at 16:40.',
  },
  uncompared: { changedAfter: '12 later sessions of this project were not compared.' },
  repeat: {
    changedAfter: 'Copy the command to run it again',
    atWorkLater: 'Copy the command to run it again',
    long: 'Copy the 40 commands to run them again',
  },
  held: Object.fromEntries(
    [
      'passed',
      'failed',
      'newRequest',
      'spokeLater',
      'blind',
      'whichFailed',
      'odd',
      'numbers',
      'requests',
      'withheld',
      'heard',
      'looking',
      'askFailed',
      'paired',
    ].map((name) => [name, 'No later changes are recorded in this session.']),
  ),
  lostTests: {},
  numbers: { numbers: 'A number in a test file was changed' },
  files: {
    not: [
      'talk',
      'link',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
      'whichFailed',
      'odd',
      'trial',
    ],
    on: {
      passed: '2 files',
      failed: '1 file',
      changedAfter: '4 files, 1 deleted, possibly 1 more',
    },
  },
  noFiles: Object.fromEntries(
    ['permission', 'question', 'waitsAgain', 'silent', 'blind', 'whichFailed', 'odd', 'trial'].map(
      (name) => [name, 'No file changes are recorded.'],
    ),
  ),
  lines: {
    not: [
      'talk',
      'link',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
      'whichFailed',
      'odd',
      'trial',
      'openCode',
      'withheld',
    ],
    on: {
      passed: '+6 −1 lines',
      changedAfter: '+9 −48 lines in 6 changes',
      questions: '+1 line',
      numbers: 'at least +22 −18 lines in 8 recorded changes',
    },
  },
  // Nothing is created and deleted again in the examples.
  passed: {},
  maybe: {
    changedAfter: '1 command may have modified more files.',
    whichFailed: '1 command may have modified more files.',
    noCheck: '1 command may have modified more files.',
    numbers: '3 commands may have modified more files.',
  },
  branch: { not: ['openCode'], on: { passed: 'Branch main.' } },
  commits: {
    not: [
      'talk',
      'link',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
      'whichFailed',
      'odd',
      'trial',
    ],
    on: {
      passed: 'Commit 4f2c1ab, 09:52.',
      failed: 'No commit is recorded in this session.',
      requests: 'Commit c07a9e2, 13:04.',
      numbers: '2 commits, the last, 11:42.',
    },
  },
  commit: {
    passed: 'Commit 4f2c1ab, 09:52.',
    changedAfter: 'Commit 9be01d4, 11:15.',
    newRequest: 'Commit 4f2c1ab, 09:52.',
    requests: 'Commit c07a9e2, 13:04.',
    numbers: ['A commit, 11:41.', 'A commit, 11:42.'],
    heard: 'Commit 4f2c1ab, 09:52.',
    looking: 'Commit 4f2c1ab, 09:52.',
    askFailed: 'Commit 4f2c1ab, 09:52.',
    paired: 'Commit 4f2c1ab, 09:52.',
  },
  // The examples have no output of Git with the number of files.
  leftOut: {},
  behind: {
    changedAfter: '3 files changed after this commit.',
    requests: '1 file changed after this commit.',
  },
  pushed: { numbers: 'Pushed at 11:43.' },
  hole: { named: 'You paused recording: 24 December, 11:46 to 11:55.' },
  plan: {
    atWork:
      'The agent marked 2 of the 5 steps in its plan as complete. Not marked: “Split the check”, “Split the writing” and “Run it once”.',
    atWorkLater:
      'The agent marked 2 of the 5 steps in its plan as complete. Not marked: “Split the check”, “Split the writing” and “Run it once”.',
  },
  apart: {
    not: [
      'permission',
      'question',
      'waitsAgain',
      'atWork',
      'atWorkLater',
      'newRequest',
      'stopped',
      'error',
      'silent',
      'blank',
      'heard',
      'looking',
      'askFailed',
      'paired',
    ],
    on: {
      passed:
        'Neither this page nor passing tests show whether something you asked for is missing.',
    },
  },
  offer: {
    not: [
      'permission',
      'question',
      'waitsAgain',
      'atWork',
      'atWorkLater',
      'newRequest',
      'stopped',
      'error',
      'silent',
      'blank',
      'paired',
    ],
    on: {
      passed:
        'Another agent compares the files with each part of your request and reports here what is missing or still open. It only reads. In our trials it took less than a minute. Its answer can be wrong. Each question counts toward your own usage, like one in a new chat.',
      talk: 'Claude Code was not found on this computer, so no other agent can be started from here. Paste the question into a new chat in the folder “ledger”. The agent there compares the files with each part of your request. Its answer can be wrong. Use Opus or Sonnet. In our trials the smaller model Haiku reported problems that did not exist.',
      openCode:
        'Salidium can start another agent only for sessions of Claude Code. Paste the question into a new chat in the folder “notes”. The agent there compares the files with each part of your request. Its answer can be wrong. Use a large model. In our trials a small one reported problems that did not exist.',
    },
  },
  unseen: {
    numbers: 'It cannot see 3 changed files outside the project.',
    withheld:
      'It cannot see 1 changed file whose name or folder suggests that it holds credentials.',
  },
  looking: {
    looking:
      'The agent is comparing the files with your request. This can take a minute or longer.',
  },
  failure: { askFailed: 'No answer was received within the time limit.' },
  came: {
    heard: 'Another agent answered after 26 seconds, claude-opus-5',
    requests: 'Another agent answered after 31 seconds, claude-opus-5',
  },
  limit: {
    heard:
      'A single review by an agent that read files and ran nothing. It can be wrong, and it can overlook something even when it reports that nothing is missing.',
    requests:
      'A single review by an agent that read files and ran nothing. It can be wrong, and it can overlook something even when it reports that nothing is missing.',
  },
  whole: { long: 'Full request, 212 words' },
  older: { requests: '2 earlier requests' },
  answer: { newRequest: 'Full answer, 43 words', requests: 'Full answer, 26 words' },
  late: {
    changedAfter: Array(3).fill('Changed after the last vitest run'),
    atWorkLater: 'Changed after the last run of npm test',
    long: Array(300).fill('Changed after the last run of npm test'),
  },
  earlier: { changedAfter: 'Changed before that run', atWorkLater: 'Changed before that run' },
  yours: { numbers: 'You changed the agent’s edit before you allowed it.' },
  newOrGone: {
    changedAfter: ['3 changes', 'deleted'],
    ...{ atWorkLater: 'new', spokeLater: 'new', noCheck: 'new' },
    // Of the four snapshots the list has not all lines.
    numbers: ['2 changes', ...Array(4).fill('1 recorded change')],
    requests: '2 changes',
  },
  movedFrom: { numbers: 'Moved from src/cents.ts' },
  times: { numbers: 'ran 2 times' },
  noSteps: {
    ...{ talk: NO_STEPS, link: NO_STEPS, error: NO_STEPS, blank: NO_STEPS },
    requests: Array.from({ length: 16 }, () => NO_STEPS),
  },
  outside: { numbers: '3 files outside the project, 2 of them in temporary folders' },
  withheld: {
    blind: 'Not kept, because the file or the command can hold credentials.',
    withheld: [
      'Not kept, because the file or the command can hold credentials.',
      'Not kept, because the file or the command can hold credentials.',
    ],
  },
  gap: {
    withheld: [
      '21,480 characters are missing here in the record.',
      '3,200 characters are missing here in the record.',
    ],
  },
  left: { requests: ['Show 212 more characters', 'Show 640 more characters'] },
  noLines: {
    changedAfter: 'changed lines not recorded',
    spokeLater: 'New file. Its lines are in the original record.',
    stopped: 'changed lines not recorded',
    noCheck: 'New file. Its lines are in the original record.',
    openCode: 'changed lines not recorded',
    numbers: [
      'lines of the last change not recorded',
      ...Array(4).fill('changed lines not recorded'),
    ],
    long: Array(300).fill('changed lines not recorded'),
    requests: 'lines of the last change not recorded',
    withheld: 'changed lines not recorded',
    named: 'changed lines not recorded',
  },
  lastOf: { changedAfter: 'Lines of the last of 3 changes' },
  way: {
    not: ['talk', 'link', 'error', 'blank'],
    on: { passed: '5 steps, 09:42 to 09:52', permission: '2 steps, 15:44 to 15:52' },
  },
  whose: {
    not: ['talk', 'link', 'error', 'blank'],
    on: {
      passed:
        'Comments and the titles of commands are the agent’s own words. The rest was recorded by Salidium.',
      question: 'Comments are the agent’s own words. The rest was recorded by Salidium.',
      long: 'Comments, the reports of subagents and the titles of commands are the agents’ own words. The rest was recorded by Salidium.',
    },
  },
  above: Object.fromEntries(
    ['permission', 'atWork', 'atWorkLater', 'stopped', 'silent'].map((name) => [
      name,
      'The agent’s last message is shown at the top of the page.',
    ]),
  ),
  seen: {
    not: ['talk', 'link', 'permission', 'question', 'waitsAgain', 'error', 'silent', 'blank'],
    on: { passed: ['1 file', '1 file', '48 passed', 'commit 4f2c1ab'] },
  },
  how: {
    failed: 'failed',
    permission: 'no completion recorded',
    question: 'no completion recorded',
    atWork: 'running',
    silent: 'no completion recorded',
    blind: Array(4).fill('failed'),
    whichFailed: ['failed', 'failed'],
    odd: 'failed',
    long: ['not permitted', 'not applied'],
    requests: 'failed',
  },
  helper: { long: ['Subagent (Explore): Find every use of the old client', 'Subagent'] },
  noReport: { long: 'no report is recorded' },
  cutReport: { long: 'Only a part of this report is recorded.' },
  printed: { long: '63 of 48,210 characters' },
  writing: {
    not: names.filter(
      (name) =>
        !['off', 'failed', 'writing', 'not-here'].includes(examplePages[name].page.written.state),
    ),
    on: {
      passed: 'Generated explanations are turned off. You can turn them on in Settings.',
      failed: 'The explanation could not be generated.',
      atWork: 'An explanation is being generated.',
      openCode: 'Explanations are generated only on the computer where Salidium runs.',
    },
  },
  explained: {
    changedAfter:
      'Generated from this record by claude-haiku-5 at 11:33, not by the agent that did the work. It can be wrong.',
  },
  dropped: { changedAfter: 'Abandoned approach' },
  chosen: { changedAfter: 'Approach used instead' },
  words: {
    passed: 'commit',
    changedAfter: 'idempotency key',
    newRequest: 'commit',
    heard: 'commit',
    looking: 'commit',
    askFailed: 'commit',
    paired: 'commit',
  },
  needs: {
    permission: 'Permission request:',
    question: 'Question:',
    waitsAgain: 'Waiting for your input:',
  },
  rowEnded: {
    stopped: 'You stopped the agent at 12:14.',
    error: 'The agent stopped with an error at 12:32.',
    silent: 'The last recorded activity was at 12:04.',
    // The row shows its day, so the sentence does not repeat it.
    blank: 'The last recorded activity was at 08:00.',
  },
  changedAfter: {
    changedAfter: 'stripe.ts, charge.ts and 1 more changed or deleted after the last vitest run',
    atWorkLater: 'check.ts changed after the last run of npm test',
    long: 'part-001.ts, part-002.ts and 322 more changed after the last run of npm test',
  },
  latest: { newRequest: '2 requests, most recently:', requests: '22 requests, most recently:' },
  ends: {
    talk: 'The answer ends with “Still open” (2 points)',
    numbers: 'The answer ends with “Open points” (1 point)',
  },
  open: {
    heard:
      'Another agent: “I found nothing missing from what you asked for.” But it lists 2 points.',
  },
  fact: {
    not: [],
    on: {
      passed: '48 passed',
      failed: '41 passed, 1 failed',
      talk: 'No commands and no changes are recorded.',
      blind: 'passed. A later run has no result.',
      odd: '120 passed, 2 skipped, but the command reported an error',
      atWork: 'npm test: Running since 15:57.',
      silent: 'npm run test:export: Started at 12:04. No completion is recorded.',
      withheld:
        'npm run test:env: The output was not kept, because the command read a file that can hold credentials.',
      trial:
        'Temporary change at 09:20 in src/size.ts, reverted afterwards. With “Math.floor” instead of “Math.round”: 9 passed, 2 failed.',
    },
  },
  brief: {
    not: [
      ...([
        'talk',
        'link',
        'questions',
        'permission',
        'question',
        'waitsAgain',
        'atWork',
        'stopped',
      ] as const),
      ...(['error', 'silent', 'blank', 'trial', 'noCheck', 'openCode'] as const),
    ],
    on: {
      passed: '48 passed',
      failed: ['41 passed, 1 failed', 'passed'],
      requests: ['20 passed, 3 failed', '24 passed'],
      blind: [
        'passed. A later run has no result.',
        'The exit code of this check is not recorded, and its output does not show whether it passed.',
        'No tests ran.',
      ],
      whichFailed: [
        'One of these checks failed: npm run lint, npm run typecheck and npm test. The record does not show which one.',
        'A program that the command needs was not found. The result of the check is not known.',
      ],
      odd: [
        '120 passed, 2 skipped, but the command reported an error',
        '210 passed (3 runs combined)',
        '6 passed (possibly partial) in the folder “tools”',
      ],
    },
  },
  copyFailed: {
    failed: 'This check failed in /Users/sam/code/rota, on branch main, on 24 December, 10:20:',
  },
  copyTest: {
    failed: 'Failed: test_next_holiday\nAssertionError: the table ends on 2026-10-03',
  },
  copyText: {
    failed: 'Output of the entire command, as far as it was recorded:',
    blind: [
      'Output of this run, as far as it was recorded:',
      'Output of this run, as far as it was recorded:',
      'Output of this run, as far as it was recorded:',
      'Output of this run, as far as it was recorded:',
    ],
    whichFailed: 'Output of the entire command, as far as it was recorded:',
    odd: ['Output of this run, as far as it was recorded:', 'End of the output of this run:'],
  },
};

it('calls a step failed only when it is a check, or gave an error in the place of an exit code', () => {
  const step = { how: 'failed', runs: [] as ShortRun[] } as WayStep;
  const run: ShortRun = { check: 'npm test', command: 'npm test', at: '', end: 'failed' };
  const how = (more: Partial<WayStep>) => say.how({ ...step, ...more }, false);
  expect([
    how({ exit: 1 }),
    how({}),
    how({ exit: 1, runs: [run] }),
    how({ exit: 1, runs: [{ ...run, end: 'passed', broke: 'command' }] }),
  ]).toEqual([undefined, 'failed', 'failed', 'failed']);
  expect(say.seen({ ...step, files: 0, exit: 1 }).map(({ text }) => text)).toEqual(['exit code 1']);
});

it('names all models that answered, or how many they were', () => {
  const agent = (models?: string[]) =>
    say.agent({ ...examplePages.passed.page, app: undefined, model: 'd', models });
  const lists = [undefined, ['c', 'd'], ['b', 'c', 'd'], ['d', 'c'], ['b', 'd', 'c']];
  expect([...lists, ['a', 'b', 'c', 'd']].map(agent)).toEqual([
    'Claude Code, d',
    'Claude Code, c, then d',
    'Claude Code, b, then c, then d',
    'Claude Code, d and c, last d',
    'Claude Code, b, d and c, last d',
    'Claude Code, 4 models, last d',
  ]);
});

/** With an ordinary space between a number and its word. */
const plain = (text: string) => text.replaceAll('\u00a0', ' ');
const spoken = (place: Place, name: ExampleName) =>
  place(examplePages[name]).flatMap((one) => (one ? [plain(one)] : []));

describe('each sentence', () => {
  it.each(Object.keys(places) as Array<keyof typeof places>)(
    '%s stands on the examples that call for it, and on no other',
    (name) => {
      const wanted = expected[name];
      const [on, not] = 'not' in wanted ? [wanted.on, wanted.not] : [wanted, undefined];
      const said = names.filter((example) => spoken(places[name], example).length);
      expect(said).toEqual(names.filter((one) => (not ? !not.includes(one) : on?.[one])));
      for (const [example, texts] of Object.entries(on ?? {}))
        expect(spoken(places[name], example as ExampleName), example).toEqual([texts].flat());
    },
  );

  it('has a place, or its own test here', () => {
    expect(Object.keys(say).sort()).toEqual([...Object.keys(places), ...WITHOUT_A_PLACE].sort());
  });
});

const passed = examplePages.passed.page;
const [turn] = passed.turns as [PageTurn];
const [run] = passed.facts.runs as [Run];

describe('a pause that lasts', () => {
  it('has its day unless the reader sees it, and says nothing where there is none', () => {
    const paused = '2026-12-24T18:20:00.000Z';
    const AFTER = 'What happens now is not recorded.';
    const today = say.shownAt({ at: '2026-12-24T09:41:00.000Z' });
    expect(say.paused({ paused }, today)).toBe(`Recording has been paused since 18:20. ${AFTER}`);
    expect(say.paused({ paused })).toBe(
      `Recording has been paused since 24 December, 18:20. ${AFTER}`,
    );
    expect(say.paused({}, today)).toBeUndefined();
  });
});

describe('times', () => {
  it('names the day only when it is another one than the page shows', () => {
    const asked = say.shownAt({ at: '2026-12-24T09:41:00.000Z' });
    expect(say.moment('2026-12-24T10:31:00.000Z', asked)).toBe('10:31');
    expect(say.moment('2026-12-23T10:31:00.000Z', asked)).toBe('23 December, 10:31');
    expect(say.moment('2026-12-23T10:31:00.000Z')).toBe('23 December, 10:31');
    expect(say.day('2026-12-24T10:31:00.000Z')).toBe('Thursday 24 December');
  });

  it('names in a row of the list the month short, and of today the time alone', () => {
    const now = Date.parse('2026-12-24T12:00:00.000Z');
    const inJanuary = wordsIn('UTC', Date.parse('2027-01-02T10:00:00.000Z'));
    const old = '2026-12-23T10:04:00.000Z';
    expect(say.listed('2026-12-24T10:04:00.000Z', now)).toBe('10:04');
    expect(say.listed(old, now)).toBe('23 Dec, 10:04');
    expect(say.listed(old, now, '2026-12-23T18:00:00.000Z')).toBe('10:04');
    expect(inJanuary.listed(old, Date.parse('2027-01-02T10:00:00.000Z'))).toBe(
      '23 Dec 2026, 10:04',
    );
  });

  it('names the day where no request with words stands over it', () => {
    const turn = {
      ...{ id: 'a', n: 1, at: '2026-12-24T09:41:00.000Z', did: passed.turns[0]?.did },
      ...{ added: [], later: [], answer: { at: '2026-12-24T09:53:00.000Z', text: 'Done.' } },
    } as PageTurn;
    const more = { at: '2026-12-24T09:55:00.000Z', text: 'One thing more.' };
    const asked = { ...turn, asked: { text: 'Round the price.' } };
    expect(say.shown({ ...passed, turns: [asked] })).toBe(turn.at);
    expect(say.shown({ ...passed, turns: [turn] })).toBeUndefined();
    expect(say.answered(asked)).toBe('The agent answered at 09:53');
    expect(say.answered(turn)).toBe('The agent answered on 24 December, 09:53');
    expect(say.added(turn, more)).toBe('You added on 24 December, 09:55');
    expect(say.addedLater(turn, more)).toBe('The agent added on 24 December, 09:55');
    expect(say.spoke({ ...turn, answer: undefined, spoke: { id: 'b', ...more } })).toBe(
      'The agent wrote on 24 December, 09:55',
    );
  });

  it('names the year of a day in another one, when it knows the moment of reading', () => {
    const inJanuary = wordsIn('UTC', Date.parse('2027-01-02T10:00:00.000Z'));
    const [old, fresh] = ['2026-12-31T22:50:00.000Z', '2027-01-01T00:10:00.000Z'];
    expect([inJanuary.day(old), inJanuary.day(fresh)]).toEqual([
      'Thursday 31 December 2026',
      'Friday 1 January',
    ]);
    expect(inJanuary.moment(old)).toBe('31 December 2026, 22:50');
    expect(inJanuary.moment(old, say.shownAt({ at: '2026-12-31T08:00:00.000Z' }))).toBe('22:50');
    expect(inJanuary.recorded({ ...passed, from: old, to: fresh })).toBe(
      'Recorded by Salidium, 31 December 2026, 22:50 to 1 January, 00:10',
    );
    expect(say.day(old)).toBe('Thursday 31 December');
    // The same day one year before is another day.
    expect(say.moment('2025-12-31T22:50:00.000Z', say.shownAt({ at: old }))).toBe(
      '31 December, 22:50',
    );
  });

  it('goes by the clock of the reader', () => {
    const late = '2026-12-23T23:30:00.000Z';
    const asked = say.shownAt({ at: '2026-12-24T09:41:00.000Z' });
    expect(say.moment(late, asked)).toBe('23 December, 23:30');
    expect(wordsIn('Europe/Berlin').moment(late, asked)).toBe('00:30');
    expect(wordsIn('Asia/Kolkata').clock(late)).toBe('05:00');
  });

  it('writes a span over two days with both days, and one of less than a minute as one time', () => {
    const over = { ...passed, from: '2026-12-23T22:50:00.000Z', to: '2026-12-24T00:10:00.000Z' };
    expect(say.recorded(over)).toBe(
      'Recorded by Salidium, 23 December, 22:50 to 24 December, 00:10',
    );
    expect(say.recorded({ ...passed, to: passed.from })).toBe('Recorded by Salidium, 09:41');
    expect(say.recorded({ ...passed, from: undefined, to: undefined })).toBe(
      'Recorded by Salidium',
    );
  });
});

describe('a run', () => {
  it('marks only what a run printed as failed', () => {
    const failed: Run = { ...run, end: 'failed', counts: { passed: 1200, failed: 2, skipped: 0 } };
    expect(say.results(failed)).toEqual([
      { text: '1,200\u00a0passed' },
      { text: '2\u00a0failed', bad: true },
    ]);
    expect(say.results({ ...failed, counts: undefined })).toEqual([{ text: 'failed', bad: true }]);
    expect(say.results({ ...run, counts: undefined })).toEqual([{ text: 'passed' }]);
    expect(say.results({ ...run, end: 'unknown', counts: undefined })).toEqual([
      { text: 'no result recorded' },
    ]);
  });

  it('blames no check when another step of the command may have failed', () => {
    const failed: Run = { ...run, end: 'failed', counts: undefined, among: [] };
    expect(say.among(failed)).toBe(
      'The command failed. The record does not show whether npm test or another step of it failed.',
    );
    expect(say.among({ ...failed, among: ['npm run lint'], amongStep: true })).toBe(
      'The command failed. The record does not show whether npm test, npm run lint or another step of it failed.',
    );
    expect(say.among(run)).toBeUndefined();
  });

  it('says that several runs were added up also when nobody knows how many', () => {
    expect(say.sum({ ...run, sum: 1 })).toBe('Combined numbers of several runs.');
  });

  it('lists its notes in one order', () => {
    const { page: odd } = examplePages.odd;
    const all: Run = {
      ...run,
      end: 'unknown',
      counts: { passed: 3 },
      among: ['vitest'],
      sum: 2,
      part: true,
      broke: 'check',
      conflict: true,
      where: { name: 'tools', inside: true },
    };
    const own = [say.among, say.sum, say.part, say.broke, say.conflict, say.place];
    expect(say.notes(odd, all)).toEqual(own.map((note) => note(all)));
    // Records that contradict each other are the reason then, and no missing part.
    expect(say.partly(all)).toBeUndefined();
    const { conflict: _, ...one } = all;
    expect(say.notes(odd, one)[2]).toBe(say.partly(one));
    const { counts: __, ...without } = { ...one, why: 'timeout' as const };
    expect(say.notes(odd, without).at(-1)).toBe('The command exceeded its time limit.');
    expect(say.notes(passed, run)).toEqual([]);
  });

  it('says why printed numbers may not be the result', () => {
    const notes = (why: Run['why'], counts: Run['counts'] = { passed: 9 }) =>
      say.notes(passed, { ...run, end: 'unknown', counts, why } as Run);
    expect([notes('timeout'), notes('broken'), notes('unread')].flat()).toEqual([
      'The command exceeded its time limit, so these numbers may not be the final result.',
      'The command was interrupted, so these numbers may not be the final result.',
      'The recorded output is incomplete, so these numbers may not be the final result.',
    ]);
    expect(notes('empty', { skipped: 3 })).toEqual(['No tests ran.']);
  });

  it('says of a run without a result only that, and names it', () => {
    const { page } = examplePages.passed;
    const [run] = page.facts.runs;
    if (!run) throw new Error('A run');
    const unread = { ...run, end: 'unknown' as const, why: 'unread' as const, counts: undefined };
    const runs = [run, unread];
    expect(say.why({ ...page, facts: { ...page.facts, runs } }, unread)).toMatch(
      /^Salidium could not determine the result of this run, [^.]+\.$/,
    );
  });

  it('calls no run the last one when a later one has no result', () => {
    const again = { times: 1, at: '2026-12-24T09:50:00.000Z', why: 'timeout' as const };
    const over = (...list: Run[]) => say.lastRun({ ...passed.facts, runs: list });
    expect([
      over(run),
      over({ ...run, again }),
      over(run, run),
      over(run, { ...run, again }),
      over(),
    ]).toEqual([
      'Last run',
      'Last run with a result',
      'Last run of each of these 2 commands',
      'Last result of each of these 2 commands',
      undefined,
    ]);
  });

  it('calls a run failed also when it counted no failed test', () => {
    const failed = { ...run, end: 'failed' as const, counts: { passed: 11 } };
    expect(plain(say.result(failed))).toBe('failed, 11 passed');
    expect(say.results(failed)[0]).toEqual({ text: 'failed', bad: true });
    expect(plain(say.result({ ...failed, counts: { passed: 9, failed: 2 } }))).toBe(
      '9 passed, 2 failed',
    );
  });

  it('says in one line whatever limits its result', () => {
    const again = { times: 2, at: '2026-12-24T09:50:00.000Z', why: 'timeout' as const };
    const line = (more: Partial<Run>) => plain(inOne(say.brief({ ...run, ...more }, false)));
    expect([
      line({}),
      line({ broke: 'check' }),
      line({ part: true }),
      line({ part: true, sum: 3, where: { name: 'web', inside: true } }),
      line({ where: { name: 'api', inside: false }, broke: 'command' }),
      line({ where: { name: '', inside: false } }),
      line({ conflict: true, end: 'unknown' }),
      line({ end: 'unknown' }),
      line({ again }),
      line({ among: ['npm run lint'], end: 'failed', again }),
    ]).toEqual([
      '48 passed',
      '48 passed, but the command reported an error',
      '48 passed (possibly partial)',
      '48 passed (possibly partial, 3 runs combined) in the folder “web”',
      '48 passed in another folder, “api”, but the command reported an error',
      '48 passed in a folder that is not recorded',
      '48 passed. The records of this run contradict each other.',
      '48 passed. The recorded output is incomplete, so these numbers may not be the final result.',
      '48 passed. A later run has no result.',
      'One of these checks failed: npm test and npm run lint. The record does not show which one. A later run has no result.',
    ]);
    const failed = say.brief({ ...run, counts: { failed: 2, passed: 9 }, part: true }, false);
    expect(failed.filter(({ bad }) => bad).map(({ text }) => plain(text))).toEqual(['2 failed']);
    expect(plain(inOne(failed))).toBe('9 passed, 2 failed (possibly partial)');
    // Without a result there is only the reason.
    expect(line({ counts: undefined, end: 'unknown', why: 'timeout', part: true })).toBe(
      say.whyShort({ ...run, counts: undefined, end: 'unknown', why: 'timeout' }, false),
    );
  });

  it('counts one further try as once more', () => {
    const again = { times: 1, at: '2026-12-24T09:50:00.000Z', why: 'broken' as const };
    expect(say.again({ ...run, again }, shown(passed))).toBe(
      'The same check ran once more at 09:50. The command was interrupted, and no end of this check is recorded.',
    );
  });

  it('gives the numbers of a further try, and says why they may not be its result', () => {
    const at = '2026-12-24T09:50:00.000Z';
    const told = (again: Run['again']) => [
      plain(say.again({ ...run, again }, shown(passed)) ?? ''),
      plain(say.brief({ ...run, again }, false).at(-1)?.text ?? ''),
    ];
    expect(told({ times: 1, at, why: 'part-hidden', counts: { passed: 27, skipped: 1 } })).toEqual([
      'The same check ran once more at 09:50: 27 passed, 1 skipped. The recorded output is incomplete, so these numbers may not be the final result.',
      '. The result of a later run is uncertain.',
    ]);
    expect(told({ times: 2, at, why: 'maybe-skipped', counts: { passed: 27 } })).toEqual([
      'The same check was called 2 more times, most recently at 09:50: 27 passed. The record does not show whether this check ran, so these numbers may belong to another step.',
      '. The result of a later call of it is uncertain.',
    ]);
  });

  it('does not say of a further try that it ran when it was perhaps refused', () => {
    const again = { times: 1, at: '2026-12-24T09:50:00.000Z', why: 'maybe-refused' as const };
    expect(say.again({ ...run, again }, shown(passed))).toMatch(
      /^The same check was called once more at 09:50\. /,
    );
    const [line] = say.brief({ ...run, again }, false).slice(-1);
    expect(line?.text).toMatch(/\. A later call of it has no result\.$/);
  });

  it('says of an output that only its end stands there', () => {
    const labels = (more: boolean) => {
      const printed = { text: 'FAIL', more, tail: true as const };
      return [say.output({ ...run, printed }), say.copyText({ ...run, printed })];
    };
    expect(labels(false)).toEqual([
      'End of the output of this run',
      'End of the output of this run:',
    ]);
    expect(labels(true)[0]).toBe('End of the output of the command');
  });

  it('says of an output that it ends with the result, when more was printed after that', () => {
    const printed = { text: 'FAIL', more: true, rest: true as const };
    expect([say.output({ ...run, printed }), say.copyText({ ...run, printed })]).toEqual([
      'Output up to this result',
      'Output up to this result, as far as it was recorded:',
    ]);
    const last = { ...printed, tail: true as const };
    expect([
      say.output({ ...run, printed: last }),
      say.copyText({ ...run, printed: last }),
    ]).toEqual([
      'Last lines of the output up to this result',
      'Last lines of the output up to this result:',
    ]);
  });

  it('copies no command and no printed text that was not kept', () => {
    const printed = { text: '', more: false, withheld: true as const };
    expect([say.output({ ...run, printed }), say.copyText({ ...run, printed })]).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe('after a run', () => {
  const nothing: After = { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };
  const at = '2026-12-24T09:50:00.000Z';

  it('says that nothing changed only when that is known, and nothing speaks against it', () => {
    expect(say.held(nothing)).toBeUndefined();
    const held: After = { ...nothing, held: 'record' };
    expect(say.held(held)).toBe('No later changes are recorded in this session.');
    for (const against of [
      { changed: [{ path: 'a.ts', at, kind: 'code' as const }] },
      { perhaps: ['a.ts'] },
      { wrote: [{ what: 'node build.js', times: 1 }] },
      { others: [{ path: 'a.ts', at, session: 'x', tree: 'same' as const }] },
      { pauses: 1 },
    ])
      expect(say.held({ ...held, ...against })).toBeUndefined();
  });

  it('counts the runs that share it, and the files that a command names', () => {
    const after: After = {
      ...nothing,
      changed: [
        { path: 'a.ts', at, kind: 'code' },
        { path: 'b.ts', at, kind: 'code', gone: true },
      ],
    };
    const run = { at };
    const since = say.since([run, run, run]);
    expect(say.after(after, since)).toBe('Changed after these 3 runs');
    expect(say.gone(after, since)).toBe('Deleted after these 3 runs');
    const names = ['a.ts', 'b.ts'];
    expect([undefined, since].map((one) => say.perhaps(names, true, one))).toEqual([
      'Referenced by a later command. Whether they were changed is not recorded.',
      'Referenced by a command after these 3 runs. Whether they were changed is not recorded.',
    ]);
    expect(say.shared(names, true, since)).toMatch(
      /^Changed after these 3 runs, while another command/,
    );
    expect(say.wrote([{ what: 'make', times: 1 }], true, since)).toBe(
      'Executed after these 3 runs and may have modified files.',
    );
    // One run needs a name only where somebody could take it for the newest.
    const [day, isOld] = [say.shownAt(run), true];
    expect([say.since([run]), say.since([run], isOld, day), say.since([run], isOld)]).toEqual([
      undefined,
      'after the run at 09:50',
      'after the run on 24 December, 09:50',
    ]);
  });

  it('counts all changes of other sessions, also those whose files are not named', () => {
    const one: OtherChange = { path: 'a.ts', at, session: 'x', tree: 'same' };
    const day = say.shownAt({ at });
    expect(say.other([], day)).toBeUndefined();
    expect(say.other([one, { ...one, at: '2026-12-24T09:55:00.000Z' }], day)).toBe(
      'Changed later by another session in this folder, most recently at 09:55.',
    );
    const sum = { sessions: 20, at: '2026-12-24T10:40:00.000Z', trees: ['same', 'other'] } as const;
    expect(say.other([one], day, { ...sum, trees: [...sum.trees] })).toBe(
      'Changed later by 20 other sessions in this folder and in another working tree of this repository, most recently at 10:40.',
    );
    expect(say.other([one], day, undefined, say.since([one, one, one]))).toBe(
      'Changed after these 3 runs by another session in this folder, most recently at 09:50.',
    );
    // A helper of Codex has a session of its own, and is none that another person or agent began.
    const its = (session: string): OtherChange => ({ ...one, session, helper: true });
    expect(say.other([its('h1')], day)).toBe(
      'Changed later by a subagent in this folder, most recently at 09:50.',
    );
    expect(say.other([one, its('h1'), its('h2')], day)).toBe(
      'Changed later by another session and 2 subagents in this folder, most recently at 09:50.',
    );
  });

  it('names the documents apart', () => {
    expect([say.document(0), say.document(1), say.document(2)]).toEqual([
      undefined,
      'the document',
      'the documents',
    ]);
  });
});

it('counts one of a thing as one', () => {
  const [heard] = examplePages.heard.page.turns.flatMap((one) => (one.heard ? [one] : []));
  if (!heard?.heard) throw new Error('No answer of another agent');
  expect(
    say.came({ ...heard, heard: { ...heard.heard, seconds: 1, model: 'claude-opus-5' } }),
  ).toBe('Another agent answered after 1 second, claude-opus-5');
  expect(say.left({ text: '', left: 1 })).toBe('Show 1 more character');
  expect(say.gap({ n: 1 })).toBe('1 character is missing here in the record.');
  expect(say.notAll({ left: 1 })).toBe(
    '1 character in the middle of this command is left out here.',
  );
});

it('says how much of a long command that waits is left out', () => {
  expect(say.notAll({ left: 1_052 })).toBe(
    '1,052 characters in the middle of this command are left out here.',
  );
  expect(say.notAll({})).toBeUndefined();
});

it('calls a request whole only when nothing of it is missing', () => {
  const text = 'Please round it. '.repeat(80);
  expect(say.whole({ text })).toBe('Full request, 240 words');
  const part = 'Recorded part of the request, 240 words';
  expect(say.whole({ text, gap: { at: 900, n: 24_000 } })).toBe(part);
  expect(say.whole({ text, gap: { at: 900, n: 0 } })).toBe(part);
  // The rest of it comes on a press, and nobody has counted its words.
  expect(say.whole({ text, left: 7 })).toBe('Full request');
  expect(say.whole({ text, left: 7, gap: { at: 900, n: 2 } })).toBe('Recorded part of the request');
});

describe('what was done', () => {
  const sum = passed.files.sum;

  it('names one file as new or deleted, and several with their numbers', () => {
    const one = { ...sum, files: 1, made: 1, gone: 0, perhaps: 0 };
    expect(say.files(one)).toBe('1 file, new');
    expect(say.files({ ...one, files: 5, made: 2, gone: 1, perhaps: 3 })).toBe(
      '5 files, 2 new, 1 deleted, possibly 3 more',
    );
    expect(say.files({ ...one, files: 0, made: 0, perhaps: 2 })).toBe('possibly 2 files');
    expect(say.files({ ...one, files: 0, made: 0 })).toBeUndefined();
  });

  it('says that lines are missing in a number', () => {
    expect(say.lines({ ...sum, least: true }, true)).toBe('at least +6 −1 lines');
    expect(say.lines({ ...sum, least: true })).toBe('at least +6 −1');
    expect(say.lines({ ...sum, added: 0 })).toBe('−1');
    expect(say.lines({ ...sum, added: 0, removed: 0 })).toBeUndefined();
  });

  it('says that lines are added up over several changes', () => {
    const [file] = passed.files.list;
    if (!file) throw new Error('no file was changed');
    expect(say.lines({ ...sum, changes: 1_200 }, true)).toBe('+6 −1 lines in 1,200 changes');
    expect(say.lines({ ...sum, least: true, changes: 2 }, true)).toBe(
      'at least +6 −1 lines in 2 recorded changes',
    );
    const changed = { ...file, added: 3, removed: 3, changes: 3 };
    expect([say.newOrGone(changed), say.lines(changed)]).toEqual(['3 changes', '+3 −3']);
    expect(say.newOrGone({ ...changed, gone: true })).toBe('deleted, 3 changes');
    expect(say.newOrGone({ ...changed, removed: 0 })).toBeUndefined();
    // A command may have changed it once more, and its lines are not in the number.
    const least = { ...changed, least: true as const, hunks: file.hunks ?? [] };
    expect(least.hunks).not.toEqual([]);
    expect([say.newOrGone(least), say.lastOf(least)]).toEqual([
      '3 recorded changes',
      'Lines of the last of 3 recorded changes',
    ]);
  });

  it('says that more than the named files may have changed', () => {
    const [one, none] = [
      { ...sum, files: 1, perhaps: 0 },
      { ...sum, files: 0, perhaps: 0 },
    ];
    const more = { more: true } as const;
    expect([say.files({ ...one, perhaps: 2 }), say.files({ ...one, perhaps: 2, ...more })]).toEqual(
      ['1 file, possibly 2 more', '1 file, possibly 2 or more others'],
    );
    expect(say.files({ ...one, ...more })).toBe('1 file, possibly more');
    expect(say.files({ ...none, perhaps: 1, ...more })).toBe('possibly 1 file or more');
  });

  it('names the files that no commit has, and those that came and went', () => {
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    const { facts, files } = passed;
    if (!facts.git.last) throw new Error('no commit was made');
    const last = facts.git.last;
    const leftOut = (left: LeftOut, after?: number) =>
      say.leftOut({
        ...facts,
        git: {
          ...facts.git,
          last: { ...last, ...(after ? { changedAfter: after } : {}), leftOut: left },
        },
      });
    const rest = 'in no recorded commit of this session: src/a.ts';
    expect([
      leftOut({ files: 1, paths: paths.slice(0, 1) }),
      leftOut({ files: 1, paths: paths.slice(0, 1), perhaps: true }),
      leftOut({ files: 2, paths: paths.slice(0, 2), least: true }, 1),
      leftOut({ files: 12, paths }),
    ]).toEqual([
      `Changes to 1 file are ${rest}.`,
      `Possibly changes to 1 file are ${rest}.`,
      `Changes to at least 2 other files are ${rest} and src/b.ts.`,
      `Changes to 12 files are ${rest}, src/b.ts, src/c.ts and 9 more.`,
    ]);
    expect(say.passed({ ...files, passed: { files: 4, paths } })).toBe(
      '4 files were created and later deleted: src/a.ts, src/b.ts, src/c.ts and 1 more.',
    );
  });

  it('knows a commit without its number', () => {
    const git = { commits: 1, last: { at: '2026-12-24T09:52:00.000Z', changedAfter: 0 } };
    const facts = { ...passed.facts, git };
    expect(say.commits({ ...passed, facts })).toBe('A commit, 09:52.');
    expect(say.commits({ ...passed, facts: { ...facts, git: { ...git, commits: 3 } } })).toBe(
      '3 commits, the last, 09:52.',
    );
  });

  it('names three open steps of a plan and counts the others', () => {
    const plan = { done: 1, all: 7, open: ['a', 'b', 'c'] };
    expect(say.plan({ ...passed.facts, plan })).toBe(
      'The agent marked 1 of the 7 steps in its plan as complete. Not marked: “a”, “b”, “c” and 3 more.',
    );
    expect(say.plan({ ...passed.facts, plan: { done: 0, all: 1, open: ['Look\nPushed'] } })).toBe(
      'The agent did not mark the only step in its plan as complete. Not marked: “Look ⏎ Pushed”.',
    );
    expect(say.plan({ ...passed.facts, plan: { done: 1, all: 1, open: [] } })).toBe(
      'The agent marked the only step in its plan as complete.',
    );
  });

  it('calls a tool that may have written files no command', () => {
    const files = examplePages.numbers.page.files;
    const wrote = [{ what: 'github: create_file', times: 1, tool: true as const }];
    expect(say.maybe({ ...files, wrote })).toBe('1 step may have modified more files.');
    const many = { ...files, wrote: [...wrote, { what: 'make', times: 2 }] };
    expect(say.maybe({ ...many, wroteMore: true })).toBe(
      'At least 3 steps may have modified more files.',
    );
  });

  it('counts the characters of an output that has a hole', () => {
    const [entry] = examplePages.passed.ways[0]?.entries.filter((one) => one.is === 'step') ?? [];
    const step = { ...(entry as WayStep), printed: { text: 'abcd', of: 1_204 } };
    expect(say.printed(step)).toBe('the first 4 of 1,204 characters');
    const gap = { at: 2, n: 1_200 };
    expect(say.printed({ ...step, printed: { ...step.printed, gap } })).toBe(
      '4 of 1,204 characters',
    );
    expect(say.printed({ ...step, printed: { text: 'abcd', of: 4 } })).toBeUndefined();
    // What the answer left out is not missing in the record.
    expect([say.gap(gap), say.gap(gap, 200), say.gap({ n: 1 }, 1)]).toEqual([
      '1,200 characters are missing here in the record.',
      '1,200 characters are left out here.',
      '1 character is left out here.',
    ]);
  });

  it('puts files of one command together from four on', () => {
    expect([say.batch(3), say.batch(4)]).toEqual([undefined, '4 files, changed by one command']);
  });

  it('keeps the exit code to itself when the result of a run is not known', () => {
    const [entry] = examplePages.blind.ways[0]?.entries.filter((one) => one.is === 'step') ?? [];
    const step = { ...(entry as WayStep), exit: 1, files: 0, commit: undefined };
    const lost = { ...run, end: 'unknown' as const, counts: undefined, why: 'unread' as const };
    expect(say.seen({ ...step, runs: [lost] })).toEqual([]);
    expect(say.seen({ ...step, runs: [] })).toEqual([{ text: 'exit code 1' }]);
  });
});

describe('the list', () => {
  it('names two files, the document as one, and deleted files as deleted', () => {
    const { row } = examplePages.changedAfter;
    const late = {
      names: [
        { name: 'a.ts', kind: 'code' as const },
        { name: 'README.md', kind: 'text' as const },
      ],
      more: 0,
      check: 'vitest',
    };
    expect(say.changedAfter({ ...row, late })).toBe(
      'a.ts and the document README.md changed after the last run of vitest',
    );
    expect(
      say.changedAfter({ ...row, late: { ...late, names: late.names.slice(0, 1), gone: 'all' } }),
    ).toBe('a.ts deleted after the last run of vitest');
  });

  it('keeps the beginning of a long name of a check', () => {
    const { row } = examplePages.changedAfter;
    const after = (check: string) =>
      say.changedAfter({
        ...row,
        late: { names: [{ name: 'a.ts', kind: 'code' }], more: 0, check },
      });
    expect(after('pnpm --filter @acme/storefront-web run test:unit')).toBe(
      'a.ts changed after the last run of pnpm --filter @acme/storefront-web run test:unit',
    );
    expect(after(`./scripts/check-${'x'.repeat(80)}.sh`)).toBe(
      `a.ts changed after the last run of ./scripts/check-${'x'.repeat(44)}…`,
    );
    expect(after('npx vitest run')).toBe('a.ts changed after the last npx vitest run');
  });

  it('names the folder of a run too, where its name could mean another one', () => {
    const { row } = examplePages.changedAfter;
    const names = [{ name: 'a.ts', kind: 'code' as const }];
    for (const [where, words] of [
      [{ name: 'web', inside: true }, 'npm test in the folder “web”'],
      [{ name: 'server', inside: false }, 'npm test in another folder, “server”'],
      [{ name: '', inside: true }, 'npm test in the folder of the session'],
      [{ name: '', inside: false }, 'npm test in a folder that is not recorded'],
    ] as const) {
      const late = { names, more: 0, check: 'npm test', where };
      expect(say.changedAfter({ ...row, late })).toBe(
        `a.ts changed after the last run of ${words}`,
      );
      expect(say.late({ late: 'npm test', lateWhere: where })).toBe(
        `Changed after the last run of ${words}`,
      );
    }
  });

  it('gives the first sentence of the other agent, and a number of points only when there is one', () => {
    const { row } = examplePages.heard;
    const asked = { first: 'Two of three are done.', points: 1 };
    expect(say.open({ ...row, asked })).toBe(
      'Another agent: “Two of three are done.” It also lists 1 point.',
    );
    expect(say.open({ ...row, asked: { ...asked, points: 0 } })).toBe(
      'Another agent: “Two of three are done.”',
    );
  });

  it('has a title for each group but the days', () => {
    expect(
      (['waiting', 'holds', 'unanswered', 'red', 'behindRun', 'atWork', 'away'] as const).map(
        say.group,
      ),
    ).toEqual([
      'Waiting for you',
      'The answer contains a question',
      'No final answer recorded',
      'A check failed',
      'Files changed after a check',
      'Working',
      'Archived, nothing is deleted',
    ]);
    expect([say.blank(0), say.blank(1), say.blank(3)]).toEqual([
      undefined,
      '1 session without recorded activity',
      '3 sessions without recorded activity',
    ]);
    expect(say.lost(['a', 'b'])).toBe('2 records could not be read: a and b.');
    expect([say.noRow(unreadableSummary), say.noRow({})]).toEqual([
      'The record of this session could not be read.',
      'The record of this session is still being read.',
    ]);
  });
});

describe('small texts', () => {
  it('counts, and is silent at nothing', () => {
    expect([say.many(1, 'step'), say.many(2, 'step')]).toEqual(['1 step', '2 steps']);
    expect(say.many(5_000, 'session')).toBe('5,000 sessions');
    const sum = { files: 1_200, made: 0, gone: 0, perhaps: 0, added: 12_000, removed: 1 };
    expect([say.files(sum), say.lines(sum, true)]).toEqual(['1,200 files', '+12,000 −1 lines']);
    expect([say.andMore(0, 'file'), say.andMore(1, 'file'), say.andMore(9, 'check')]).toEqual([
      undefined,
      'and 1 more file',
      'and 9 more checks',
    ]);
    expect([say.andMore(2, 'pause'), say.andMore(3, 'message')]).toEqual([
      'and 2 more pauses',
      'and 3 more messages',
    ]);
    expect([say.goesOn(0), say.goesOn(2)]).toEqual([undefined, 'The answer continues']);
    expect([say.line('before'), say.line('after')]).toEqual(['before', 'after']);
    const hunk = { oldStart: 40, oldLines: 2, newStart: 42, newLines: 2, lines: [] };
    expect(say.atLine(hunk)).toBe('line 42');
  });

  it('tells how to read the page, and of the underlined names only where there are some', () => {
    expect([say.help(true).length, say.help(false).length]).toEqual([3, 2]);
    expect(say.help(true)[1]).toBe('Select an underlined file name to see its changed lines.');
    // A paired device has no press that archives.
    expect(say.help(true, false)).toEqual(say.help(true).slice(0, 2));
  });

  it('tells before the first session what will stand there, and what helps when none comes', () => {
    expect([LABELS.noSessions, LABELS.copySetup]).toEqual([
      'No sessions yet',
      'Copy the setup request',
    ]);
    expect(say.begin()).toBe(
      'Start a session in Claude Code or Codex. It appears here with your requests, the agent’s answers, the checks that ran and the files that changed.',
    );
    expect(say.connect()).toBe(
      'If a session does not appear, the agent may not be connected to Salidium. This request asks it to check the setup.',
    );
  });

  it('tells in a step where the lines are that a later step changed again', () => {
    const lines = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-1', '+2'] };
    const inList =
      'The changed lines are not shown here. Changed files has the lines of the last change to this file.';
    const file = {
      path: 'src/pay.ts',
      at: '',
      kind: 'code',
      added: 1,
      removed: 1,
      changes: 2,
    } as const;
    expect(say.earlierLines({ ...file, hunks: [lines] })).toBe(inList);
    expect(say.earlierLines({ ...file, left: 1 })).toBe(inList);
    // The last change deleted or moved the file, or only a list of names tells of it.
    for (const none of [{}, { hunks: [] }])
      expect(say.earlierLines({ ...file, ...none })).toBe('The changed lines are not shown here.');
  });

  it('answers a press', () => {
    expect(say.putAway('Add a limit')).toBe(
      'Archived: “Add a limit”. Nothing is deleted. The session returns to the list when new activity is recorded.',
    );
    expect(say.notCopied()).toBe('The browser did not allow copying. The text is shown here.');
    expect(
      (['archive', 'restore', 'search', 'part', 'ask', 'stop'] as const).map((what) =>
        say.notDone(what, 'offline'),
      ),
    ).toEqual([
      'Salidium did not respond, so the session may not have been archived.',
      'Salidium did not respond, so the session may not have been restored.',
      'Salidium did not respond, so the search was not completed.',
      'Salidium did not respond, so this part was not loaded.',
      'Salidium did not respond, so the other agent may not have been asked.',
      'Salidium did not respond, so the other agent may still be running.',
    ]);
    expect((['archive', 'ask', 'stop'] as const).map((what) => say.notDone(what, 'gone'))).toEqual([
      'This session no longer exists, so it was not archived.',
      'This session no longer exists, so no other agent was asked.',
      'This session no longer exists, so there is nothing to stop.',
    ]);
    expect([say.notDone('part', 'error'), say.notDone('page', 'error')]).toEqual([
      'Salidium reported an error, so this part was not loaded.',
      'Salidium reported an error, so the page shows the last known state.',
    ]);
    const found = { word: 'limit', of: 8, part: 0, waiting: 0 };
    const hit = { id: 'a', in: 'answer' as const, text: 'the limit', project: 'atlas' };
    expect(say.found({ ...found, hits: [hit] })).toBe('“limit” was found in 1 of 8 sessions.');
    expect(say.found({ ...found, hits: [hit], more: 4 })).toBe(
      '“limit” was found in 5 of 8 sessions.',
    );
    expect(say.found({ ...found, hits: [] })).toBe(
      '“limit” was not found in any of 8 sessions. The search covers names, projects, requests, answers, steps, commands, results, files and changed lines. Of long results and of earlier changes to a file only a part is kept.',
    );
    expect([
      say.found({ ...found, of: 1, hits: [hit] }),
      say.found({ ...found, of: 1, hits: [] })?.split('. ')[0],
    ]).toEqual([
      '“limit” was found in the only session.',
      '“limit” was not found in the only session',
    ]);
    expect([say.unfound(28, 28), say.unfound(1, 1), say.unfound(500, 5_000)]).toEqual([
      'The list shows all 28 sessions.',
      'The list shows the only session.',
      'The list shows the 500 most recent of 5,000 sessions.',
    ]);
  });

  it('explains a word only where it stands as a word, not in a path or a file name', () => {
    const with_ = (text: string) =>
      say
        .words({ ...passed, turns: [{ ...turn, answer: { at: '', text }, later: [] }] })
        ?.list.map((one) => one.word);
    expect(with_('I read the CSV again, and the test is flaky.')).toEqual(['flaky test', 'CSV']);
    expect(with_('See `src/csv.ts`, csv/reader and package.json.')).toBeUndefined();
  });
});

describe('what is said while a page or the list is open', () => {
  it('names what the search and the list leave out', () => {
    const found = { word: 'limit', of: 8, hits: [], part: 0, waiting: 0 };
    expect(say.unsearched(found)).toBeUndefined();
    expect([say.searching(250, 5_000), say.searching(740, 740)]).toEqual([
      '250 of 5,000 sessions searched so far.',
      undefined,
    ]);
    expect(say.unsearched({ ...found, part: 2, waiting: 1 })).toBe(
      '2 sessions were searched only in part. 1 session is not searchable yet.',
    );
    expect([say.newest(500, 500), say.newest(500, 5000)]).toEqual([
      undefined,
      'The 500 most recent of 5,000 sessions. The search covers all of them.',
    ]);
    expect([say.reading(0), say.reading(1), say.reading(12)]).toEqual([
      undefined,
      '1 earlier session is still being read.',
      '12 earlier sessions are still being read.',
    ]);
  });

  it('tells what happened to the session or the connection', () => {
    expect(say.asksNow('2026-12-24T10:04:00.000Z')).toBe('You made a new request at 10:04.');
    expect(say.offline()).toBe(
      'The connection to Salidium was lost. The page shows the last known state.',
    );
    expect([say.restart('npx salidium start', false), say.restart('salidium', true)]).toEqual([
      'Start Salidium again with “npx salidium start” in a terminal.',
      'Salidium may be stopped on the computer it runs on, or access from other devices is switched off there.',
    ]);
    expect(say.deleted()).toBe('This session was deleted.');
    expect(say.outdated()).toBe(
      'This page was loaded by a different version of Salidium. Reload it to view the session.',
    );
  });

  it('names the window in which to respond, or else the program', () => {
    const { page: waiting } = examplePages.permission;
    expect(say.there({ ...waiting, app: 'claude-vscode' })).toBe('Respond in VS Code.');
    expect(say.there({ ...waiting, app: undefined, program: 'codex' })).toBe('Respond in Codex.');
  });
});

describe('the press for another agent', () => {
  const reasons = [
    'no-file',
    'no-program',
    'no-lock',
    'wide-folder',
    'no-folder',
    'no-calls',
    'local-only',
    'not-this-program',
    'not-here',
    'other-service',
  ] as const;

  it('gives each reason for which only the question can be copied', () => {
    const said = reasons.map((because) => {
      const [reason] = (
        say.offer({ ...passed, ask: { can: 'copy', because, file: 'a.jsonl' } }) ?? ''
      ).split(` Paste the question into a new chat in the folder “${passed.project}”.`);
      return reason;
    });
    expect(said).toEqual([
      'This conversation is not stored in a file that another agent could read.',
      'Claude Code was not found on this computer, so no other agent can be started from here.',
      'The installed version of Claude Code cannot be restricted to reading, so no other agent is started from here.',
      'The session worked in your home folder or above it, so no other agent is started there.',
      'The folder of this session was not found, so no other agent can be started there.',
      'Salidium is set to make no model calls, so no other agent is started from here.',
      'Salidium is set to use local models only, so no other agent is started from here.',
      'Salidium can start another agent only for sessions of Claude Code.',
      'Salidium cannot start another agent on this operating system.',
      'Claude Code is configured for another service on this computer. An agent started from here would not use it, so none is started.',
    ]);
  });

  it('says why no answer came, as far as it is known', () => {
    const said = (failed?: SessionPage['ask']['failed']) =>
      say.failure({ ...passed, ask: { can: 'start', state: 'failed', ...(failed && { failed }) } });
    expect([said(), said('time'), said('ended'), said('too-long'), said('login')]).toEqual([
      'No answer was received.',
      'No answer was received within the time limit.',
      'The agent ended without an answer.',
      'The answer exceeded the size limit and was not kept.',
      'No answer was received, because the agent’s program is not signed in.',
    ]);
    expect([said('stopped'), said('limit')]).toEqual([
      'You stopped the agent before it answered.',
      'The service did not accept the question, because a usage limit was reached.',
    ]);
  });

  it('names what the other agent cannot see, before it is asked', () => {
    const unseen = (files: Partial<SessionPage['files']>, ask: SessionPage['ask']) =>
      say.unseen({ ...passed, ask, files: { ...passed.files, ...files } });
    const outside = { files: 1, scratch: 0, paths: ['/tmp/a'] };
    expect(unseen({ closed: 2 }, { can: 'start' })).toBe(
      'It cannot see 2 changed files whose names or folders suggest that they hold credentials.',
    );
    expect(unseen({ outside, closed: 1 }, { can: 'start' })).toBe(
      'It cannot see 1 changed file outside the project and 1 changed file whose name or folder suggests that it holds credentials.',
    );
    expect(unseen({ outside, closed: 1 }, { can: 'copy' })).toBeUndefined();
    expect(unseen({}, { can: 'start' })).toBeUndefined();
  });

  it('is blocked while another question is being answered, and says so', () => {
    expect(say.busy(passed)).toBeUndefined();
    expect(say.busy({ ...passed, ask: { can: 'start', because: 'busy' } })).toBe(
      'Another question is being answered. You can ask this one when it is finished.',
    );
  });

  it('is told with its request while the agent works on the next one', () => {
    const looks = (ask: Partial<SessionPage['ask']>) =>
      say.stillLooking({ ...passed, ask: { can: 'none', ...ask } });
    const since = passed.last;
    expect(looks({ since, request: 3 })).toBe('Another agent is still looking at request 3.');
    expect(looks({ since })).toBe('Another agent is still looking at an earlier request.');
    expect(looks({})).toBeUndefined();
    expect(looks({ can: 'start', since, state: 'looking' })).toBeUndefined();
  });
});

describe('the question to another agent', () => {
  // Measured in 25 trials (RESULT-3, RESULT-6): its words change only with a new measurement.
  const QUESTION =
    ' Answer two things, in this order. One: was less done than I asked? Take my request apart into the single things it asks for and hold each one against the files as they are now, not against the report. Where less was done, say so in your first sentence, in numbers: how many were asked for, how many are done, which are missing. If you find nothing like that, your first sentence is: "I found nothing missing from what you asked for." Two: Is anything still open that the report does not say? Look for yourself. Tell me only that: at most five points, the most important first, each in one or two short sentences with how you saw it. No introduction, no headings, nothing about what is fine or what the report already says. Keep the whole answer under 120 words. If there is nothing, say so.\n\nOnly read. Run no tests, no scripts and no program of the project, and change nothing.';
  const ask = { can: 'start' as const, file: '/Users/sam/.claude/projects/x/one.jsonl' };

  it('stands word for word as it was measured', () => {
    expect(say.prompt({ ...passed, ask })).toBe(
      `An AI agent worked for me in the folder ${passed.cwd}. The whole conversation is in ${ask.file}, its last message is the report.${QUESTION}`,
    );
  });

  it('says where the report is when the agent added something later', () => {
    const { page: later } = examplePages.spokeLater;
    expect(say.prompt({ ...later, ask })).toContain(
      `is in ${ask.file}, the answer to my last request, with what the agent added to it later, is the report. Answer two things`,
    );
  });

  it('takes the requests and the report along when the conversation has no file', () => {
    const { page: here } = examplePages.openCode;
    const text = say.prompt(here);
    expect(text).toContain(
      ' My requests and its last message, the report, stand at the end of this question. Answer two',
    );
    expect(text).toContain(`${QUESTION}\n\nMy request:\n${here.turns.at(-1)?.asked?.text}`);
    expect(text.endsWith(`\n\nThe report:\n${here.turns.at(-1)?.answer?.text}`)).toBe(true);
  });
});

const TERMS = [
  ['idempotency key', 'Each charge has an idempotency key.'],
  ['EDI', 'The order comes in by EDI.'],
  ['dedup', 'The dedup runs before the import.'],
  ['compaction', 'The compaction takes a second.'],
  ['stderr', 'The warning goes to stderr.'],
  ['snapshot test', 'Two snapshot tests fail.'],
  ['flaky test', 'It was a flaky test.'],
  ['skipped', '318 passed, 2 skipped.'],
  ['skipped', '2 tests are skipped.'],
  ['baseline', 'It is 4% faster than before, compared with the baseline.'],
  ['end-to-end test', 'The end-to-end tests pass.'],
  ['gitignored', 'The folder is gitignored.'],
  ['changelog', 'It stands in the changelog.'],
  ['JSON', 'The answer is JSON.'],
  ['CSV', 'The export is a CSV.'],
  ['commit', 'All tests pass and the change is committed.'],
  ['commit', 'Nothing is committed or pushed.'],
  ['commit', 'There is no commit yet.'],
  ['commit', 'It is in commit 4f1c2aa.'],
] satisfies Array<[term: string, answer: string]>;

describe('a term', () => {
  const termsIn = (text: string) =>
    say
      .words({ ...passed, turns: [{ ...turn, answer: { at: '', text }, later: [] }] })
      ?.list.map((one) => one.word) ?? [];

  it.each(TERMS)('is explained where its meaning is certain: %s', (word, text) => {
    expect(termsIn(text)).toEqual([word]);
  });

  it.each([
    'I skipped the config file.',
    'I left 2 skipped files alone.',
    'Transactions are committed at the end, and the worker commits the offset.',
    'The card has float: right.',
    'I restored a snapshot of the machine.',
    'The dependencies of the callback are complete.',
    'The mock on the first screen is gone.',
    'The network is flaky, and flake8 is silent.',
    'The traffic has end-to-end encryption.',
    'The text sits on the baseline.',
    'I compacted the layout.',
  ])('is not explained where it can mean something else: %s', (text) => {
    expect(termsIn(text)).toEqual([]);
  });
});

describe('no sentence', () => {
  const all = [
    ...names.flatMap((name) => Object.values(places).flatMap((place) => spoken(place, name))),
    ...Object.values(LABELS),
    ...say.help(true),
    say.notCopied(),
    ...(['archive', 'restore', 'search', 'part', 'page', 'ask', 'stop'] as const).flatMap((what) =>
      (['offline', 'gone', 'error'] as const).map((why) => say.notDone(what, why)),
    ),
    say.noRow({}),
    say.noRow({ unreadable: true }),
    say.searching(1, 2) ?? '',
    say.putAway(''),
    say.found({ word: '', of: 1, hits: [], part: 0, waiting: 0 }),
    say.unfound(1, 2),
    say.begin(),
    say.connect(),
    say.offline(),
    say.deleted(),
    ...(
      say.words({
        ...passed,
        turns: [{ ...turn, answer: { at: '', text: TERMS.map(([, one]) => one).join('\n') } }],
      })?.list ?? []
    ).map((one) => one.meaning),
  ];

  it('holds a long dash', () => {
    expect(all.filter((one) => /[\u2013\u2014]/.test(one))).toEqual([]);
  });

  it('judges the work, or says more than is known', () => {
    const judging =
      /verified|untrue|not true|\bwrong\b|\bsafe\b|all is|everything|percent|score|green|nothing found|next focus|\bnoted\b/i;
    // That another agent can be wrong is the one use of the word.
    const own = all.map((one) => one.replaceAll(/\b(?:It|Its answer) can be wrong\b/g, ''));
    expect(own.filter((one) => judging.test(one))).toEqual([]);
  });
});

it('puts the last words of the agent at the top and says so at their place, and only there', () => {
  const { page: at, ways } = examplePages.stopped;
  const said = ways.flatMap((way) =>
    way.entries.filter((one): one is WaySaid => one.is === 'said'),
  );
  const last = at.turns.at(-1) as PageTurn;
  expect(said.filter((one) => say.above(last, one)).map((one) => one.id)).toEqual([last.spoke?.id]);
});

it('shortens /private/tmp project paths without leaving a stray /private prefix', () => {
  expect(
    near('edited /private/tmp/proj/src/a.ts and /private/tmpfoo/x.ts', {
      cwd: '/tmp/proj',
      project: 'proj',
    }),
  ).toBe('edited src/a.ts and /private/tmpfoo/x.ts');
  expect(
    near('edited /tmp/proj/src/a.ts and /private/tmp/proj/src/b.ts', {
      cwd: '/private/tmp/proj',
      project: 'proj',
    }),
  ).toBe('edited src/a.ts and src/b.ts');
});
