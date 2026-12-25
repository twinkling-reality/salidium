import type {
  After,
  ChangedFile,
  PageTurn,
  Run,
  SessionPage,
  WayEntry,
  WaySaid,
  WayStep,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { type ExampleName, type ExamplePage, examplePages } from '../testing/examplePages.ts';
import { blocks, parts } from './answerText.ts';
import { LABELS, runGroups, type Say, wordsIn } from './words.ts';

// The only test that writes the sentences out. Every other one asks words.ts for them.

const say = wordsIn('UTC');
type Said = string | undefined;
type Place = (example: ExamplePage) => Said[];

const shown = (page: SessionPage) => page.turns.at(-1)?.at;
const page =
  (f: (page: SessionPage) => Said | Said[]): Place =>
  (example) =>
    [f(example.page)].flat();
const turns = (f: (page: SessionPage, turn: PageTurn) => Said | Said[]) =>
  page((x) => x.turns.flatMap((turn) => f(x, turn)));
const runs = (f: (run: Run, page: SessionPage) => Said | Said[]) =>
  page((x) => x.facts.runs.flatMap((run) => f(run, x)));
const later = (f: (after: After, runs: number) => Said) =>
  page((x) => runGroups(x.facts).map((group) => f(group.after, group.runs.length)));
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
  sum: runs(say.sum),
  partly: runs(say.partly),
  broke: runs(say.broke),
  place: runs(say.place),
  why: runs((run, x) => say.why(x, run)),
  whyShort: steps((step, x) =>
    step.runs.map((run) => say.whyShort(run, x.state === 'works', shown(x))),
  ),
  again: runs((run, x) => say.again(run, shown(x))),
  reason: runs((run, x) => (run.failed ?? []).map((one) => say.reason(run, one, shown(x)))),
  output: runs(say.output),
  tried: page((x) => x.facts.apart.map((one) => say.tried(one, shown(x)))),
  none: page((x) => say.none(x.facts)),
  cutOff: page((x) => say.cutOff(x.facts)),
  started: page((x) => x.facts.started.map((one) => say.started(x, one))),
  after: later(say.after),
  gone: later(say.gone),
  perhaps: page((x) => [
    ...runGroups(x.facts).map(({ after }) => say.perhaps(after.perhaps, true)),
    say.perhaps(x.files.perhaps, false),
  ]),
  wrote: page((x) => [
    ...runGroups(x.facts).map(({ after }) => say.wrote(after.wrote, true)),
    say.wrote(x.files.wrote, false),
  ]),
  other: page((x) => [
    ...runGroups(x.facts).map(({ after }) => say.other(after.others, shown(x))),
    say.other(x.facts.others, shown(x)),
  ]),
  repeat: later(say.repeat),
  held: later(say.held),
  numbers: page((x) => say.numbers(x.facts)),
  files: page((x) => say.files(x.files.sum)),
  noFiles: page(say.noFiles),
  lines: page((x) => say.lines(x.files.sum, true)),
  maybe: page((x) => say.maybe(x.files.wrote)),
  branch: page(say.branch),
  commits: page(say.commits),
  commit: turns((_page, turn) => turn.did.commits.map((one) => say.commit(one, turn.at))),
  behind: page((x) => say.behind(x.facts)),
  pushed: page(say.pushed),
  hole: page((x) => x.facts.pauses.map((one) => say.hole(x, one))),
  plan: page((x) => say.plan(x.facts)),
  apart: page(say.apart),
  offer: page(say.offer),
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
  noLines: files(say.noLines),
  lastOf: files(say.lastOf),
  way: page(say.way),
  whose: page(say.whose),
  above: entries((entry, turn) => (entry.is === 'said' ? say.above(turn, entry) : undefined)),
  seen: steps((step) => say.seen(step).map((one) => one.text)),
  helper: entries((entry) => (entry.is === 'helper' ? say.helper(entry) : undefined)),
  noReport: entries((entry) => (entry.is === 'helper' ? say.noReport(entry) : undefined)),
  cutReport: entries((entry) => (entry.is === 'helper' ? say.cutReport(entry) : undefined)),
  printed: steps(say.printed),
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
  'many',
  'goesOn',
  'results',
  'notes',
  'andMore',
  'document',
  'line',
  'batch',
  'help',
  'group',
  'blank',
  'lost',
  'forAgent',
  'prompt',
  'putAway',
  'notCopied',
  'found',
];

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
  added: { long: 'You added at 09:20', requests: 'You added at 16:33' },
  noRequest: { blank: 'No request is recorded.', named: 'No request is recorded.' },
  nth: {
    newRequest: ['request 1 of 2', 'request 2 of 2'],
    requests: [3, 4, 5, 6, 7, 8].map((n) => `request ${n} of 8`),
  },
  answered: {
    not: ['permission', 'question', 'atWork', 'atWorkLater', 'stopped', 'error', 'silent', 'blank'],
    on: { passed: 'The agent answered at 09:53', newRequest: 'The agent answered at 09:53' },
  },
  addedLater: { spokeLater: 'The agent added at 13:21' },
  waits: {
    permission: 'The agent waits for your permission, since 15:52',
    question: 'The agent asks you, since 15:33',
    waitsAgain: 'The agent waits for you, since 15:11',
  },
  there: {
    permission: 'Answer it in Claude Code.',
    question: 'Answer it in Claude Code.',
    waitsAgain: 'Answer it in Claude Code.',
  },
  works: {
    atWork: 'The agent is at work. The last entry is from 15:57.',
    atWorkLater: 'The agent is at work. The last entry is from 15:59.',
    newRequest: 'The agent is at work. The last entry is from 15:58.',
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
    error: 'It ended with an error at 12:32.',
    silent: 'The last entry is from 12:04.',
    blank: 'The last entry is from 22 December, 08:00.',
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
      long: 'Last run of each of these 53 commands',
    },
  },
  result: {
    not: [
      'talk',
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
  sum: { odd: 'The numbers of 3 runs, added up.' },
  partly: { odd: 'Only a part of the printed text is recorded.' },
  broke: { odd: 'The command itself ended with an error.' },
  place: {
    odd: [
      'In the folder “tools”.',
      'In which folder is not recorded.',
      'In another folder, “gateway”.',
    ],
  },
  why: {
    blind: [
      'Salidium could not read the result of this one run, npm test at 08:44. The result above is known.',
      'It found no tests to run.',
      'It ran out of time.',
      'It was cut off before its end.',
      'It did not start. There is no such script or program.',
      'Salidium could not read the result.',
    ],
    odd: 'Salidium could not read the result of this one run, go test ./... at 08:53. The results above are known.',
    withheld: 'Salidium could not read the result.',
  },
  whyShort: {
    atWork: 'Running since 15:57.',
    silent: 'Started at 12:04. No end is recorded.',
    blind: [
      'Salidium could not read the result.',
      'It did not start. There is no such script or program.',
      'It was cut off before its end.',
      'It ran out of time.',
      'It found no tests to run.',
      'Salidium could not read the result.',
    ],
    odd: 'Salidium could not read the result.',
    withheld: 'Salidium could not read the result.',
  },
  again: {
    blind: 'The same check ran 2 more times, the last time at 08:40. It ran out of time.',
  },
  reason: { failed: 'printed at 10:23' },
  output: { failed: 'What the whole command printed' },
  tried: {
    trial: [
      'A trial at 09:20 in src/size.ts, made on purpose and taken back. With “Math.floor” in place of “Math.round”: 9 passed, 2 failed.',
      'npm test ran at 09:24 while changes were put aside with git stash: 11 passed.',
    ],
  },
  none: {
    talk: 'No command and no change is recorded.',
    error: 'No command and no change is recorded.',
    blank: 'No command and no change is recorded.',
    questions: 'Salidium knows none of the recorded commands as a test or other check.',
    permission: 'Salidium knows none of the recorded commands as a test or other check.',
    noCheck: 'Salidium knows none of the recorded commands as a test or other check.',
    question: 'No command is recorded.',
    waitsAgain: 'No command is recorded.',
    stopped: 'No command is recorded.',
    openCode: 'No command is recorded.',
  },
  cutOff: { noCheck: 'Of 1 long command only the beginning is recorded.' },
  started: {
    atWork: 'Running since 15:57.',
    silent: 'Started at 12:04. No end is recorded.',
  },
  after: {
    changedAfter: 'Changed after this run',
    atWorkLater: 'Changed after this run',
    long: 'Changed after this run',
  },
  gone: { changedAfter: 'Deleted after this run' },
  perhaps: {
    changedAfter: [
      'Named in a later command. Whether it changed is not recorded.',
      'Named in commands. Whether it changed is not recorded.',
    ],
  },
  wrote: {
    changedAfter: ['Ran later, and may have changed files.', 'Ran, and may have changed files.'],
    numbers: 'Ran, and may have changed files.',
  },
  other: {
    changedAfter: 'Changed later by another session in this folder, the last time at 11:40.',
    questions: 'Changed later by another session in this folder, the last time at 16:40.',
  },
  repeat: {
    changedAfter: 'Copy the command, to run it again',
    atWorkLater: 'Copy the command, to run it again',
    long: 'Copy the command, to run it again',
  },
  held: Object.fromEntries(
    [
      'passed',
      'failed',
      'newRequest',
      'spokeLater',
      'blind',
      'odd',
      'requests',
      'withheld',
      'heard',
      'looking',
      'askFailed',
      'paired',
    ].map((name) => [name, 'No later change is recorded in this session.']),
  ),
  numbers: { numbers: 'A number in a test file was changed' },
  files: {
    not: [
      'talk',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
      'odd',
      'trial',
    ],
    on: {
      passed: '2 files',
      failed: '1 file',
      changedAfter: '4 files, 1 deleted, perhaps 1 more',
    },
  },
  noFiles: Object.fromEntries(
    ['permission', 'question', 'waitsAgain', 'silent', 'blind', 'odd', 'trial'].map((name) => [
      name,
      'No changed file is recorded.',
    ]),
  ),
  lines: {
    not: [
      'talk',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
      'odd',
      'trial',
      'openCode',
      'withheld',
    ],
    on: { passed: '+6 −1 lines', changedAfter: '+4 −45 lines', questions: '+1 lines' },
  },
  maybe: {
    changedAfter: '1 command may have changed more.',
    numbers: '2 commands may have changed more.',
  },
  branch: { not: ['openCode'], on: { passed: 'Branch main.' } },
  commits: {
    not: [
      'talk',
      'permission',
      'question',
      'waitsAgain',
      'error',
      'silent',
      'blank',
      'blind',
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
    heard: 'Commit 4f2c1ab, 09:52.',
    looking: 'Commit 4f2c1ab, 09:52.',
    askFailed: 'Commit 4f2c1ab, 09:52.',
    paired: 'Commit 4f2c1ab, 09:52.',
  },
  behind: { changedAfter: '3 files changed after it.', requests: '1 file changed after it.' },
  pushed: { numbers: 'Pushed 11:43.' },
  hole: { named: 'Not recorded: 24 December, 11:46 to 11:55. You had paused Salidium.' },
  plan: {
    atWork:
      'The agent ticked off 2 of its own 5 steps, not “Split the check”, “Split the writing” and “Run it once”.',
    atWorkLater:
      'The agent ticked off 2 of its own 5 steps, not “Split the check”, “Split the writing” and “Run it once”.',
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
      passed: 'Neither this page nor passed tests show if something you asked for is missing.',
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
        'Another agent looks in the files for each thing you asked for, and writes here what is missing or still open. In our trials it took less than a minute. It changes nothing. It can be wrong. It counts as your own use, like a question in a new chat.',
      talk: 'No other agent can be started from here. Paste the question into a new chat in the folder “ledger”. The agent there looks in the files for each thing you asked for. It can be wrong. Take Opus or Sonnet: in our trials the small model Haiku made things up.',
      openCode:
        'Salidium knows no file of this conversation, so it cannot start another agent. Paste the question into a new chat in the folder “notes”. The agent there looks in the files for each thing you asked for. It can be wrong. Take a large model: in our trials a small one made things up.',
    },
  },
  looking: { looking: 'It is looking. This can take a minute or longer.' },
  failure: { askFailed: 'No answer came.' },
  came: {
    heard: 'Another agent answered after 26 seconds, claude-opus-5',
    requests: 'Another agent answered after 31 seconds, claude-opus-5',
  },
  limit: {
    heard:
      'One look by an agent that only read and ran nothing. It can be wrong. It can also miss something, even when it says that nothing is missing.',
    requests:
      'One look by an agent that only read and ran nothing. It can be wrong. It can also miss something, even when it says that nothing is missing.',
  },
  whole: { long: 'The whole request, 212 words' },
  older: { requests: '2 older requests' },
  answer: { newRequest: 'The whole answer, 43 words', requests: 'The whole answer, 26 words' },
  late: {
    changedAfter: Array(3).fill('Changed after the last vitest'),
    atWorkLater: 'Changed after the last npm test',
    long: Array(24).fill('Changed after the last npm test'),
  },
  earlier: { changedAfter: 'Changed before that', atWorkLater: 'Changed before that' },
  noLines: {
    changedAfter: 'lines not recorded',
    spokeLater: 'lines not recorded',
    stopped: 'lines not recorded',
    noCheck: 'lines not recorded',
    openCode: 'lines not recorded',
    numbers: Array(5).fill('lines not recorded'),
    long: Array(24).fill('lines not recorded'),
    requests: 'lines not recorded',
    withheld: 'lines not recorded',
    named: 'lines not recorded',
  },
  lastOf: { changedAfter: 'The last of 3 changes' },
  way: {
    not: ['talk', 'error', 'blank'],
    on: { passed: '5 steps, 09:42 to 09:52', permission: '2 steps, 15:44 to 15:52' },
  },
  whose: {
    not: ['talk', 'error', 'blank'],
    on: {
      passed: 'The sentences and the titles of the steps are the agent’s. The rest was recorded.',
    },
  },
  above: Object.fromEntries(
    ['permission', 'atWork', 'atWorkLater', 'stopped', 'silent'].map((name) => [
      name,
      'The last words stand at the top of the page.',
    ]),
  ),
  seen: {
    not: ['talk', 'permission', 'question', 'waitsAgain', 'error', 'silent', 'blank'],
    on: { passed: ['1 file', '1 file', '48 passed', 'commit 4f2c1ab'] },
  },
  helper: { long: ['Helper: Find every use of the old client', 'Helper'] },
  noReport: { long: 'no report is recorded' },
  cutReport: { long: 'Only the beginning of this report is recorded.' },
  printed: {
    failed: 'the first 51 of 1,153 characters',
    long: 'the first 19 of 48,210 characters',
  },
  explained: {
    changedAfter:
      'Written later from this record by claude-haiku-5, 11:33, not by the agent that did the work. It can be wrong.',
  },
  dropped: { changedAfter: 'A way that was given up' },
  chosen: { changedAfter: 'What was done instead' },
  words: {
    passed: 'commit',
    changedAfter: 'idempotency key',
    newRequest: 'commit',
    numbers: 'snapshot',
    heard: 'commit',
    looking: 'commit',
    askFailed: 'commit',
    paired: 'commit',
  },
  needs: {
    permission: 'It asks for your permission:',
    question: 'It asks:',
    waitsAgain: 'It waits for you:',
  },
  rowEnded: {
    stopped: 'You stopped the agent at 12:14.',
    error: 'It ended with an error at 12:32.',
    silent: 'The last entry is from 12:04.',
    // The row shows its day, so the sentence does not repeat it.
    blank: 'The last entry is from 08:00.',
  },
  changedAfter: {
    changedAfter: 'stripe.ts, charge.ts and 1 more changed after the last vitest',
    atWorkLater: 'check.ts changed after the last npm test',
    long: 'part-01.ts, part-02.ts and 322 more changed after the last npm test',
  },
  latest: { newRequest: '2 requests, the last:', requests: '8 requests, the last:' },
  ends: {
    talk: 'The answer ends with “Still open”, 2 points',
    numbers: 'The answer ends with “Open points”, 1 point',
  },
  open: {
    heard:
      'Another agent: “I found nothing missing from what you asked for.” But it names 2 points.',
  },
  fact: {
    not: [],
    on: {
      passed: '48 passed',
      failed: '41 passed, 1 failed',
      talk: 'No command and no change is recorded.',
      atWork: 'npm test: Running since 15:57.',
      silent: 'npm run test:export: Started at 12:04. No end is recorded.',
      withheld: 'npm run test:env: Salidium could not read the result.',
      trial:
        'A trial at 09:20 in src/size.ts, made on purpose and taken back. With “Math.floor” in place of “Math.round”: 9 passed, 2 failed.',
    },
  },
  copyFailed: {
    failed: 'This check failed in /Users/sam/code/rota, on branch main, on 24 December, 10:20:',
  },
  copyTest: {
    failed: 'Failed: test_next_holiday\nAssertionError: the table ends on 2026-10-03',
  },
  copyText: { failed: 'What the whole command printed, as far as it was recorded:' },
};

const names = Object.keys(examplePages) as ExampleName[];
const spoken = (place: Place, name: ExampleName) =>
  place(examplePages[name]).flatMap((one) => (one ? [one.replaceAll('\u00a0', ' ')] : []));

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

describe('times', () => {
  it('names the day only when it is another one than the page shows', () => {
    const asked = '2026-12-24T09:41:00.000Z';
    expect(say.moment('2026-12-24T10:31:00.000Z', asked)).toBe('10:31');
    expect(say.moment('2026-12-23T10:31:00.000Z', asked)).toBe('23 December, 10:31');
    expect(say.moment('2026-12-23T10:31:00.000Z')).toBe('23 December, 10:31');
    expect(say.day('2026-12-24T10:31:00.000Z')).toBe('Thursday 24 December');
  });

  it('goes by the clock of the reader', () => {
    const late = '2026-12-23T23:30:00.000Z';
    expect(say.moment(late, '2026-12-24T09:41:00.000Z')).toBe('23 December, 23:30');
    expect(wordsIn('Europe/Berlin').moment(late, '2026-12-24T09:41:00.000Z')).toBe('00:30');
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
      { text: '1200\u00a0passed' },
      { text: '2\u00a0failed', bad: true },
    ]);
    expect(say.results({ ...failed, counts: undefined })).toEqual([{ text: 'failed', bad: true }]);
    expect(say.results({ ...run, counts: undefined })).toEqual([{ text: 'passed' }]);
    expect(say.results({ ...run, end: 'unknown', counts: undefined })).toEqual([
      { text: 'no result recorded' },
    ]);
  });

  it('says that several runs were added up also when nobody knows how many', () => {
    expect(say.sum({ ...run, sum: 1 })).toBe('The numbers of several runs, added up.');
  });

  it('lists its notes in one order', () => {
    const odd = examplePages.odd.page;
    expect(odd.facts.runs.map((one) => say.notes(odd, one).length)).toEqual(
      odd.facts.runs.map(
        (one) =>
          [one.sum, one.broke, one.where, one.why, one.end === 'unknown' && one.counts].filter(
            Boolean,
          ).length,
      ),
    );
  });

  it('counts one further try as once more', () => {
    const again = { times: 1, at: '2026-12-24T09:50:00.000Z', why: 'broken' as const };
    expect(say.again({ ...run, again }, turn.at)).toBe(
      'The same check ran once more at 09:50. It was cut off before its end.',
    );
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
    expect(say.held(held)).toBe('No later change is recorded in this session.');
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
    expect(say.after(after, 3)).toBe('Changed after these runs');
    expect(say.gone(after, 3)).toBe('Deleted after these runs');
    expect(say.perhaps(['a.ts', 'b.ts'], true)).toBe(
      'Named in a later command. Whether they changed is not recorded.',
    );
  });

  it('offers no command to repeat when only texts for people changed', () => {
    const text: After = { ...nothing, changed: [{ path: 'README.md', at, kind: 'text' }] };
    expect(say.repeat(text)).toBeUndefined();
    expect([say.document(0), say.document(1), say.document(2)]).toEqual([
      undefined,
      'the document',
      'the documents',
    ]);
  });
});

describe('what was done', () => {
  const sum = passed.files.sum;

  it('names one file as new or deleted, and several with their numbers', () => {
    const one = { ...sum, files: 1, made: 1, gone: 0, perhaps: 0 };
    expect(say.files(one)).toBe('1 file, new');
    expect(say.files({ ...one, files: 5, made: 2, gone: 1, perhaps: 3 })).toBe(
      '5 files, 2 new, 1 deleted, perhaps 3 more',
    );
    expect(say.files({ ...one, files: 0, made: 0, perhaps: 2 })).toBe('perhaps 2 files');
    expect(say.files({ ...one, files: 0, made: 0 })).toBeUndefined();
  });

  it('says that lines are missing in a number', () => {
    expect(say.lines({ ...sum, least: true }, true)).toBe('+6 −1 lines, not all recorded');
    expect(say.lines({ ...sum, least: true })).toBe('+6 −1, not all lines recorded');
    expect(say.lines({ ...sum, added: 0, removed: 0 })).toBeUndefined();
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
      'The agent ticked off 1 of its own 7 steps, not “a”, “b”, “c” and 3 more.',
    );
    expect(say.plan({ ...passed.facts, plan: { done: 1, all: 1, open: [] } })).toBe(
      'The agent ticked off 1 of its own 1 step.',
    );
  });

  it('puts files of one command together from four on', () => {
    expect([say.batch(3), say.batch(4)]).toEqual([undefined, '4 files, by one command']);
  });

  it('keeps the exit code to itself when the result of a run is not known', () => {
    const [entry] = examplePages.blind.ways[0]?.entries.filter((one) => one.is === 'step') ?? [];
    const step = { ...(entry as WayStep), exit: 1, files: 0, commit: undefined };
    const lost = { ...run, end: 'unknown' as const, counts: undefined, why: 'unread' as const };
    expect(say.seen({ ...step, runs: [lost] })).toEqual([]);
    expect(say.seen({ ...step, runs: [] })).toEqual([{ text: 'exit 1' }]);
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
      'a.ts and the document README.md changed after the last vitest',
    );
    expect(
      say.changedAfter({ ...row, late: { ...late, names: late.names.slice(0, 1), gone: true } }),
    ).toBe('a.ts deleted after the last vitest');
  });

  it('gives the first sentence of the other agent, and a number of points only when there is one', () => {
    const { row } = examplePages.heard;
    const asked = { first: 'Two of three are done.', points: 1 };
    expect(say.open({ ...row, asked })).toBe(
      'Another agent: “Two of three are done.” It also names 1 point.',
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
      'A question in the answer',
      'Ended without an answer',
      'A check failed',
      'Files changed after a check',
      'At work',
      'Put away, nothing is deleted',
    ]);
    expect([say.blank(0), say.blank(1), say.blank(3)]).toEqual([
      undefined,
      '1 session with nothing recorded',
      '3 sessions with nothing recorded',
    ]);
    expect(say.lost(['a', 'b'])).toBe('2 records could not be read: a and b.');
  });
});

describe('small texts', () => {
  it('counts, and is silent at nothing', () => {
    expect([say.many(1, 'step'), say.many(2, 'step')]).toEqual(['1 step', '2 steps']);
    expect([say.andMore(0, 'file'), say.andMore(1, 'file'), say.andMore(9, 'check')]).toEqual([
      undefined,
      'and 1 more file',
      'and 9 more checks',
    ]);
    expect([say.goesOn(0), say.goesOn(2)]).toEqual([undefined, 'The answer goes on']);
    expect([say.line('before'), say.line('now')]).toEqual(['before', 'now']);
  });

  it('tells how to read the page, and of the underlined names only where there are some', () => {
    expect([say.help(true).length, say.help(false).length]).toEqual([3, 2]);
    expect(say.help(true)[1]).toBe('Press an underlined name to see its changed lines.');
  });

  it('answers a press', () => {
    expect(say.putAway('Add a limit')).toBe(
      'Put away: “Add a limit”. Nothing is deleted. It comes back when something new is recorded in it.',
    );
    expect(say.notCopied()).toBe('The browser refused to copy. Here is the text.');
    const found = { word: 'limit', of: 8, part: 0, waiting: 0 };
    const hit = { id: 'a', in: 'answer' as const, text: 'the limit' };
    expect(say.found({ ...found, hits: [hit] })).toBe('“limit” stands in 1 of 8 sessions.');
    expect(say.found({ ...found, hits: [] })).toBe(
      '“limit” stands in none of 8 sessions. Searched were names, requests, answers, steps, commands, results, files and changed lines.',
    );
  });

  it('explains a word only where it stands as a word, not in a path or a file name', () => {
    const with_ = (text: string) =>
      say
        .words({ ...passed, turns: [{ ...turn, answer: { at: '', text }, later: [] }] })
        ?.list.map((one) => one.word);
    expect(with_('Two mocks went, and the test is flaky.')).toEqual(['mock', 'flaky']);
    expect(with_('See `src/mock.ts`, mock/server and package.json.')).toBeUndefined();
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

describe('no sentence', () => {
  const all = [
    ...names.flatMap((name) => Object.values(places).flatMap((place) => spoken(place, name))),
    ...Object.values(LABELS),
    ...say.help(true),
    say.notCopied(),
    say.putAway(''),
    say.found({ word: '', of: 1, hits: [], part: 0, waiting: 0 }),
  ];

  it('holds a long dash', () => {
    expect(all.filter((one) => /[\u2013\u2014]/.test(one))).toEqual([]);
  });

  it('judges the work, or says more than is known', () => {
    const judging =
      /verified|untrue|not true|\bwrong\b|\bsafe\b|all is|everything|percent|score|green|nothing found|next focus|\bnoted\b/i;
    // That another agent can be wrong is the one use of the word.
    const own = all.map((one) => one.replaceAll('It can be wrong.', ''));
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
