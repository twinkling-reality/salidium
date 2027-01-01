import {
  type After,
  type ChangedFile,
  type Facts,
  type FileSum,
  type Files,
  type Found,
  type Hunk,
  PAGE_FORMAT,
  type PageMore,
  type PageTurn,
  type PageWay,
  ROW_VERSION,
  type Run,
  type SessionPage,
  type SessionRow,
  type SessionSummary,
  type ShortRun,
  type WayEntry,
  type WayHelper,
  type WaySaid,
  type WayStep,
} from '@salidium/protocol';
import { isAddedUp } from '../facts/addedUp.ts';

/**
 * Made-up sessions as the daemon answers for them: short ones, each for one state or one case of the
 * page. The interface and the sentences are tested with these. No person, project or path in them is
 * real, and nothing in the program itself loads this file.
 */
export interface ExamplePage {
  /** What it is there to show. */
  shows: string;
  page: SessionPage;
  row: SessionRow;
  /** The steps of each request in `page.turns`, as they come on a press. */
  ways: PageWay[];
  /** What comes on a press on older requests or on more files. */
  more?: PageMore;
}

/** The moment at which somebody looks at all of them. */
export const EXAMPLE_NOW = '2026-12-24T16:00:00.000Z';
const HOME = '/Users/sam';

/** '09:41' on 24 December, or '23 09:41' on another day. */
export function at(moment: string): string {
  const [day, time] = moment.includes(' ') ? moment.split(' ') : ['24', moment];
  return `2026-12-${day}T${time}:00.000Z`;
}

const said = (id: string, moment: string, text: string): WaySaid => ({
  is: 'said',
  id,
  at: at(moment),
  text,
});

/** The entry in the log with which a step ended, or began when it is still open. */
const rawOf = (step: string, how?: WayStep['how']) =>
  `${step}:${how === 'open' ? 'call' : 'result'}`;

/** A step of the agent: a command with its title, or what a tool did, with the name of that. */
function step(
  id: string,
  moment: string,
  title: string,
  what: { command?: string; path?: string },
  more: Partial<WayStep> = {},
): WayStep {
  return {
    is: 'step',
    id,
    raw: rawOf(id, more.how),
    at: at(moment),
    ...(more.how === 'open' ? {} : { end: at(moment) }),
    ...(what.command === undefined ? { name: title } : { title }),
    ...what,
    how: 'done',
    runs: [],
    files: 0,
    ...more,
  };
}

const printed = (text: string, of = text.length) => ({ printed: { text, of } });
/** What the test runner of Node prints at its end. */
const tests = (passed: number, failed = 0) =>
  printed(`ℹ tests ${passed + failed}\nℹ pass ${passed}\nℹ fail ${failed}`);

/** Words out of which `n` characters were cut when they were recorded. 0: nobody counted them. */
const cutWords = (before: string, after: string, n: number, raw?: string) => ({
  text: before + after,
  gap: { at: before.length, n, ...(raw ? { raw } : {}) },
});

function hunk(start: number, lines: string[]): Hunk {
  const count = (sign: string) => lines.filter((line) => line[0] !== sign).length;
  return { oldStart: start, oldLines: count('+'), newStart: start, newLines: count('-'), lines };
}

/** A changed file with its lines, or with the numbers of lines alone where they are not recorded. */
function file(
  path: string,
  moment: string,
  lines: Hunk | [added: number, removed: number],
  more: Partial<ChangedFile> = {},
): ChangedFile {
  const count = (sign: string) =>
    Array.isArray(lines) ? 0 : lines.lines.filter((line) => line[0] === sign).length;
  const [added, removed] = Array.isArray(lines) ? lines : [count('+'), count('-')];
  return {
    path,
    at: at(moment),
    kind: path.endsWith('.md') ? 'text' : 'code',
    added,
    removed,
    changes: 1,
    ...(Array.isArray(lines) ? {} : { hunks: [lines] }),
    ...(more.step ? { raw: rawOf(more.step) } : {}),
    ...more,
  };
}

function sumOf(list: readonly ChangedFile[], perhaps = 0): FileSum {
  const of = (key: 'added' | 'removed' | 'changes') => list.reduce((sum, one) => sum + one[key], 0);
  return {
    files: list.length,
    made: list.filter((one) => one.made).length,
    gone: list.filter((one) => one.gone).length,
    perhaps,
    added: of('added'),
    removed: of('removed'),
    ...(list.some((one) => one.least) ? { least: true as const } : {}),
    ...(list.some(isAddedUp) ? { changes: of('changes') } : {}),
  };
}

const nothingLater: After = { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };
const heldAfter: After = { ...nothingLater, held: 'record' };

const run = (
  check: string,
  moment: string,
  end: ShortRun['end'],
  more: Partial<Run> = {},
): Run => ({
  check,
  command: check,
  at: at(moment),
  end,
  after: 0,
  ...(more.step ? { raw: rawOf(more.step) } : {}),
  rerun: { command: more.command ?? check },
  ...more,
});

/** A run with other work before it in its command, which nobody starts again to see the check. */
const notAgain = ({ rerun, ...one }: Run): Run => one;

/** The same run as it stands in a row and at a request, without what only the page shows. */
function short(whole: Run): ShortRun {
  const { step, raw, began, branch, rerun, failed, printed, after, ...run } = whole;
  return run;
}
/** The same at its step. What came later stands there at the later steps. */
function atStep(run: Run): ShortRun {
  const { again, ...one } = short(run);
  return one;
}

const stepsOf = (entries: readonly WayEntry[]): WayStep[] =>
  entries.flatMap((entry) =>
    entry.is === 'step' ? [entry] : entry.is === 'helper' ? entry.steps : [],
  );

/** A request with everything that belongs to it. Its steps stand beside it, as in the program. */
interface Asked extends Partial<Omit<PageTurn, 'asked' | 'did'>> {
  asked?: string | PageTurn['asked'];
  way?: WayEntry[];
  did?: Partial<PageTurn['did']>;
}

interface Sketch extends Partial<Omit<SessionPage, 'facts' | 'files' | 'turns' | 'way'>> {
  shows: string;
  id: string;
  project: string;
  /** The recorded span. */
  span: [from: string, to: string];
  turns: Asked[];
  facts?: Partial<Facts>;
  files?: Partial<Files>;
  row: Partial<SessionRow>;
  more?: PageMore;
}

function example({
  shows,
  span: [from, to],
  turns: asked,
  facts,
  files,
  row,
  more,
  ...rest
}: Sketch): ExamplePage {
  const id = rest.id.includes(':') ? rest.id : `claude-code:example-${rest.id}`;
  const requests = rest.requests ?? asked.length;
  const perhaps = files?.perhaps ?? [];
  const list = files?.list ?? [];
  const sum = files?.sum ?? sumOf(list, perhaps.length);
  // The commands that may have written more belong to the newest request.
  const newest = { ...sum, ...(files?.wrote?.length ? { more: true as const } : {}) };
  const all = asked.map((one, index): { turn: PageTurn; way: WayEntry[] } => {
    const { way = [], did, asked: words, ...turn } = one;
    const text = typeof words === 'string' ? { text: words } : words;
    return {
      way,
      turn: {
        id: `turn-${requests - asked.length + index + 1}`,
        n: requests - asked.length + index + 1,
        added: [],
        later: [],
        ...(text ? { asked: text } : {}),
        ...turn,
        did: {
          steps: stepsOf(way).length,
          runs: [],
          more: 0,
          files: index === asked.length - 1 ? newest : sumOf([]),
          commits: [],
          ...did,
        },
      },
    };
  });
  const steps = all.flatMap(({ way }) => stepsOf(way));
  const helpers = all.flatMap(({ way }) => way.filter((one) => one.is === 'helper'));
  const [first, last] = [steps[0], steps.at(-1)];
  const ran = facts?.runs?.length || facts?.started?.length || facts?.apart?.length;
  const page: SessionPage = {
    format: PAGE_FORMAT,
    version: '1',
    cwd: `${HOME}/code/${rest.project}`,
    home: HOME,
    branch: 'main',
    program: 'claude-code',
    app: 'cli',
    model: 'claude-sonnet-5',
    from: at(from),
    to: at(to),
    last: at(to),
    state: 'answered',
    written: { state: 'none' },
    ask: rest.state && rest.state !== 'answered' ? { can: 'none' } : { can: 'start' },
    ...rest,
    id,
    ...(row.name ? { name: row.name } : {}),
    ...(row.first ? { first: row.first } : {}),
    requests,
    turns: all.map(({ turn }) => turn),
    facts: {
      known: ran
        ? 'runs'
        : !steps.length
          ? 'nothing'
          : steps.some((one) => one.command)
            ? 'no-check'
            : 'no-command',
      runs: [],
      more: 0,
      after: facts?.runs?.length ? [heldAfter] : [],
      started: [],
      apart: [],
      others: [],
      cut: 0,
      numbers: [],
      git: { commits: 0 },
      pauses: [],
      ...facts,
    },
    files: { sum, list, more: 0, perhaps, wrote: [], ...files },
    way: {
      steps: steps.length,
      ...(first && last ? { from: first.at, to: last.end ?? last.at } : {}),
      ...(steps.some((one) => one.title) ? { titled: true } : {}),
      ...(helpers.length ? { helpers: helpers.length } : {}),
    },
  };
  return {
    shows,
    page,
    row: {
      v: ROW_VERSION,
      ...(page.branch ? { branch: page.branch } : {}),
      requests,
      state: page.state,
      known: page.facts.known,
      more: 0,
      ...row,
    },
    ways: all.map(({ turn, way }) => ({ turn: turn.id, entries: way, more: 0 })),
    ...(more ? { more } : {}),
  };
}

// ---- The state of a session

const mailTests = run('npm test', '09:50', 'passed', { counts: { passed: 48 }, step: 'mail-4' });
const mailFiles = [
  file(
    'src/mail/arrival.ts',
    '09:45',
    hunk(12, [
      ' export function arrivalLine(booking: Booking) {',
      '-  const day = formatDay(booking.arrival);',
      '+  const day = formatDay(booking.arrival, { timeZone: booking.harbour.timeZone });',
      "   return ['Your berth is ready from', day].join(' ');",
      ' }',
    ]),
    { step: 'mail-2' },
  ),
  file(
    'test/arrival.test.ts',
    '09:47',
    hunk(31, [
      ' });',
      '+',
      "+test('a late booking keeps the day of the harbour', () => {",
      "+  const booking = { arrival: '2026-07-04T22:30:00Z', harbour: { timeZone: 'Europe/Athens' } };",
      "+  assert.equal(arrivalLine(booking), 'Your berth is ready from 5 July.');",
      '+});',
    ]),
    { step: 'mail-3' },
  ),
];
const mailTurn: Asked = {
  at: at('09:41'),
  asked:
    'The confirmation mail shows the arrival date in the wrong time zone. Fix it, add a test and commit.',
  answer: {
    at: at('09:53'),
    text: 'The mail now shows the date in the time zone of the harbour, not of the server.\n\nThe change is in `src/mail/arrival.ts`. A new test covers a booking that arrives late in the evening. All 48 tests pass and the change is committed.',
  },
  did: { runs: [short(mailTests)], commits: [{ sha: '4f2c1ab', at: at('09:52') }] },
  way: [
    said('mail-m1', '09:42', 'I look at how the mail gets its date first.'),
    step('mail-1', '09:42', 'Read the mail', { path: 'src/mail/arrival.ts' }),
    step(
      'mail-2',
      '09:45',
      'Edit src/mail/arrival.ts',
      { path: 'src/mail/arrival.ts' },
      { files: 1 },
    ),
    step(
      'mail-3',
      '09:47',
      'Edit test/arrival.test.ts',
      { path: 'test/arrival.test.ts' },
      { files: 1 },
    ),
    step(
      'mail-4',
      '09:50',
      'Run the tests',
      { command: 'npm test' },
      { runs: [short(mailTests)], ...tests(48) },
    ),
    step(
      'mail-5',
      '09:52',
      'Commit the change',
      { command: "git commit -am 'Show the arrival date in the time zone of the harbour'" },
      { commit: { sha: '4f2c1ab' }, ...printed('[main 4f2c1ab] Show the arrival date') },
    ),
  ],
};
const passed: Sketch = {
  shows: 'Answered, the tests passed, nothing changed after them, committed.',
  id: 'passed',
  project: 'harbor',
  span: ['09:41', '09:53'],
  turns: [mailTurn],
  facts: {
    runs: [mailTests],
    git: { commits: 1, last: { sha: '4f2c1ab', at: at('09:52'), changedAfter: 0 } },
  },
  files: { list: mailFiles, sum: sumOf(mailFiles) },
  written: { state: 'off' },
  row: {
    first: 'The confirmation mail shows the arrival date in the wrong time zone.',
    run: short(mailTests),
  },
};

const payOutput =
  'FAIL: test_next_holiday (test_holidays.HolidayTest)\n\nRan 42 tests in 0.31s\nFAILED (failures=1)';
const payCommand = 'python -m compileall -q rota && python -m unittest | tee build/test.log';
const payTests = notAgain(
  run('unittest', '10:20', 'failed', {
    command: 'python -m unittest',
    counts: { passed: 41, failed: 1 },
    step: 'pay-3',
    failed: [
      {
        name: 'test_next_holiday',
        reason: 'AssertionError: the table ends on 2026-10-03',
        at: at('10:23'),
        step: 'pay-5',
      },
    ],
    printed: { text: payOutput, more: true },
  }),
);
const payTypes = run('mypy .', '10:22', 'passed', { step: 'pay-4' });
const failed: Sketch = {
  shows: 'A failed test with its reason and what was printed, beside a check that passed.',
  id: 'failed',
  project: 'rota',
  app: 'vscode',
  span: ['10:02', '10:24'],
  turns: [
    {
      at: at('10:02'),
      asked:
        'Night shifts that end after midnight are paid for the wrong day. Correct the calculation.',
      answer: {
        at: at('10:24'),
        text: 'A night shift now counts for the day on which it begins.\n\nOne test still fails, `test_next_holiday`. It is not related to this change: the table of holidays ends in October.',
      },
      did: { runs: [short(payTests), short(payTypes)] },
      way: [
        step('pay-1', '10:05', 'Read the calculation', { path: 'rota/pay.py' }),
        step('pay-2', '10:14', 'Edit rota/pay.py', { path: 'rota/pay.py' }, { files: 1 }),
        step(
          'pay-3',
          '10:20',
          'Run the tests',
          { command: payCommand },
          { how: 'failed', exit: 1, runs: [short(payTests)], ...printed(payOutput) },
        ),
        step(
          'pay-4',
          '10:22',
          'Check the types',
          { command: 'mypy .' },
          { runs: [short(payTypes)] },
        ),
        step(
          'pay-5',
          '10:23',
          'Look for the reason',
          { command: 'tail -20 build/test.log' },
          printed('AssertionError: the table ends on 2026-10-03'),
        ),
      ],
    },
  ],
  facts: { runs: [payTests, payTypes] },
  files: {
    list: [
      file(
        'rota/pay.py',
        '10:14',
        hunk(40, [
          ' def day_of(shift):',
          '-    return shift.end.date()',
          '+    return shift.start.date()',
        ]),
        { step: 'pay-2' },
      ),
    ],
  },
  written: { state: 'failed' },
  row: {
    first: 'Night shifts that end after midnight are paid for the wrong day.',
    run: short(payTests),
    more: 1,
  },
};

const cartTests = run('vitest run', '11:10', 'passed', {
  command: 'npx vitest run',
  counts: { passed: 31, skipped: 2 },
  step: 'cart-1',
});
const cartFiles = [
  file('src/cart.ts', '11:02', hunk(1, ["+export const currency = 'EUR';", ' ']), {
    step: 'cart-0',
  }),
  file(
    'src/stripe.ts',
    '11:18',
    hunk(8, [
      ' const charge = await stripe.charges.create(',
      '-  { amount },',
      '+  { amount, currency },',
      '   { idempotencyKey: order.id },',
      ' );',
    ]),
    { step: 'cart-2', late: 'vitest run', changes: 3, added: 6, removed: 4 },
  ),
  file('src/old/charge.ts', '11:20', [0, 44], {
    step: 'cart-3',
    gone: true,
    late: 'vitest run',
  }),
  file('README.md', '11:24', hunk(3, [' # Checkout', '+', '+Charges need a currency.']), {
    step: 'cart-4',
    late: 'vitest run',
  }),
];
const changedAfter: Sketch = {
  shows: 'Everything that can come after the last run: changed, deleted, perhaps, another session.',
  id: 'changed-after',
  project: 'checkout',
  span: ['11:00', '11:31'],
  turns: [
    {
      at: at('11:00'),
      asked: 'Charge every order in its own currency and remove the old charge code.',
      answer: {
        at: at('11:31'),
        text: 'Every order is charged in its own currency. The old charge code is gone.\n\nThe idempotency key is unchanged, so a repeated request still charges once.',
      },
      did: { runs: [short(cartTests)], commits: [{ sha: '9be01d4', at: at('11:15') }] },
      way: [
        step('cart-0', '11:02', 'Edit src/cart.ts', { path: 'src/cart.ts' }, { files: 1 }),
        step('cart-a', '11:04', 'Edit src/stripe.ts', { path: 'src/stripe.ts' }, { files: 1 }),
        step('cart-b', '11:06', 'Edit src/stripe.ts', { path: 'src/stripe.ts' }, { files: 1 }),
        step(
          'cart-1',
          '11:10',
          'Run the tests',
          { command: 'npx vitest run' },
          {
            runs: [short(cartTests)],
            ...printed(' Test Files  6 passed (6)\n      Tests  31 passed | 2 skipped (33)'),
          },
        ),
        step(
          'cart-c',
          '11:15',
          'Commit',
          { command: 'git commit -am Currency' },
          { commit: { sha: '9be01d4' }, ...printed('[main 9be01d4] Currency') },
        ),
        step('cart-2', '11:18', 'Edit src/stripe.ts', { path: 'src/stripe.ts' }, { files: 1 }),
        step(
          'cart-3',
          '11:20',
          'Delete src/old/charge.ts',
          { path: 'src/old/charge.ts' },
          { files: 1 },
        ),
        step('cart-4', '11:24', 'Edit README.md', { path: 'README.md' }, { files: 1 }),
        step('cart-5', '11:28', 'Write the client again', { command: 'npm run generate' }),
        step('cart-6', '11:29', 'Set the limits', {
          command: 'jq .limits config/all.json > config/limits.json',
        }),
      ],
    },
  ],
  facts: {
    runs: [cartTests],
    after: [
      {
        ...nothingLater,
        changed: [
          { path: 'src/stripe.ts', at: at('11:18'), kind: 'code' },
          { path: 'src/old/charge.ts', at: at('11:20'), kind: 'code', gone: true },
          { path: 'README.md', at: at('11:24'), kind: 'text' },
        ],
        perhaps: ['config/limits.json'],
        wrote: [{ what: 'npm run generate', times: 1, step: 'cart-5' }],
        others: [
          {
            path: 'src/cart.ts',
            at: at('11:40'),
            session: 'claude-code:example-named',
            name: 'Cart totals',
            tree: 'same',
          },
          {
            path: 'src/api.ts',
            at: at('11:36'),
            session: 'claude-code:example-spoke-later',
            tree: 'other',
          },
        ],
      },
    ],
    git: { commits: 1, last: { sha: '9be01d4', at: at('11:15'), changedAfter: 3 } },
    uncompared: 12,
  },
  files: {
    list: cartFiles,
    perhaps: ['config/limits.json'],
    wrote: [{ what: 'npm run generate', times: 1, step: 'cart-5' }],
  },
  written: {
    state: 'ready',
    at: at('11:33'),
    model: 'claude-haiku-5',
    what: {
      summary:
        'The session made the currency a part of every charge and removed the old charge code.',
      currently: 'The code is committed up to the change of the payment call.',
    },
    why: {
      summary: 'Orders in other currencies were charged as if they were in euros.',
      lanes: [
        { title: 'The order', steps: ['Order holds a currency', 'Cart passes it on'] },
        { title: 'The payment', steps: ['Payment call names it', 'Key stays the same'] },
      ],
      chain: ['Wrong currency charged', 'Currency goes along', 'Right amount charged'],
    },
    how: {
      summary: 'The currency travels with the order up to the payment call.',
      root: 'src/stripe.ts',
      steps: ['Add currency to cart', 'Pass it to payment', 'Remove old code'],
    },
    approachChange: {
      from: 'Convert every amount',
      fromSteps: ['Read the rate', 'Convert to euros'],
      why: 'The customer would have paid a different amount.',
      to: 'Charge in the own currency',
      toSteps: ['Keep the amount', 'Name the currency'],
    },
  },
  row: {
    first: 'Charge every order in its own currency and remove the old charge code.',
    run: short(cartTests),
    late: {
      names: [
        { name: 'stripe.ts', kind: 'code' },
        { name: 'charge.ts', kind: 'code' },
      ],
      more: 1,
      check: 'vitest run',
      gone: 'some',
    },
  },
};

const talk: Sketch = {
  shows: 'A question that was answered. No command and no change is recorded.',
  id: 'talk',
  project: 'ledger',
  span: ['23 17:02', '23 17:04'],
  turns: [
    {
      at: at('23 17:02'),
      asked: 'Which way of rounding should the ledger use for half cents?',
      answer: {
        at: at('23 17:04'),
        text: 'I would round half cents to the even cent.\n\n**Why**\n\n- Rounding up always favours one side.\n- The export of the bank rounds the same way.\n\n**Still open**\n\n- The report of last year used another rule.\n- `invoice.py` rounds on its own.',
      },
    },
  ],
  ask: { can: 'copy', because: 'no-program', file: `${HOME}/.claude/projects/ledger/talk.jsonl` },
  row: {
    first: 'Which way of rounding should the ledger use for half cents?',
    ends: { title: 'Still open', points: 2 },
  },
};

const LINK =
  'https://tracker.example.com/projects/ledger/issues/2481-half-cents-of-foreign-currencies#comment-19';
const link: Sketch = {
  shows: 'A request that begins with a long link. In the places of one line it is cut, not broken.',
  id: 'link',
  project: 'ledger',
  span: ['23 16:20', '23 16:21'],
  turns: [
    {
      at: at('23 16:20'),
      asked: `${LINK} Is our export affected by this?`,
      answer: {
        at: at('23 16:21'),
        text: 'No. The export holds no foreign currencies, so it never rounds half cents.',
      },
    },
  ],
  ask: { can: 'copy', because: 'no-program', file: `${HOME}/.claude/projects/ledger/link.jsonl` },
  row: { first: `${LINK} Is our export affected by this?` },
};

const questions: Sketch = {
  shows: 'An answer that holds questions. For whom they are meant, no rule can know.',
  id: 'questions',
  project: 'ledger',
  span: ['23 15:10', '23 15:26'],
  turns: [
    {
      at: at('23 15:10'),
      asked: 'Give every entry a currency.',
      answer: {
        at: at('23 15:26'),
        text: 'Every entry now has a currency, old ones count as euros.\n\nTwo things are for you to decide:\n\n- Should an entry without a currency be refused from now on?\n- May the export of last year stay as it is?\n\nShall I change the README too?',
      },
      way: [
        step(
          'entry-1',
          '23 15:20',
          'Edit ledger/entry.py',
          { path: 'ledger/entry.py' },
          { files: 1 },
        ),
        step('entry-2', '23 15:24', 'Look at the export', { command: 'head -5 export/2025.csv' }),
      ],
    },
  ],
  files: {
    list: [
      file('ledger/entry.py', '23 15:20', hunk(5, [' amount: Decimal', "+currency: str = 'EUR'"]), {
        step: 'entry-1',
      }),
    ],
  },
  facts: {
    others: [
      {
        path: 'ledger/entry.py',
        at: at('23 16:40'),
        session: 'claude-code:example-talk',
        tree: 'same',
      },
    ],
  },
  row: {
    first: 'Give every entry a currency.',
    questions: {
      list: [
        'Should an entry without a currency be refused from now on?',
        'May the export of last year stay as it is?',
      ],
      more: 1,
    },
  },
};

const permission: Sketch = {
  shows: 'The agent waits for a permission. There is no answer yet.',
  id: 'permission',
  project: 'archive',
  span: ['15:40', '15:52'],
  state: 'waits',
  waits: {
    for: 'permission',
    since: at('15:52'),
    words: 'Delete the old export folder',
    command: 'rm -r build/export',
  },
  turns: [
    {
      at: at('15:40'),
      asked: 'Build the export again from the start.',
      spoke: {
        id: 'export-m1',
        at: at('15:51'),
        text: 'The old folder is in the way, so I remove it first.',
      },
      way: [
        step('export-1', '15:44', 'List the export folder', { command: 'ls build/export' }),
        said('export-m1', '15:51', 'The old folder is in the way, so I remove it first.'),
        step(
          'export-2',
          '15:52',
          'Delete the old export folder',
          { command: 'rm -r build/export' },
          { how: 'open', called: true },
        ),
      ],
    },
  ],
  row: {
    first: 'Build the export again from the start.',
    waits: { for: 'permission', since: at('15:52'), words: 'Delete the old export folder' },
  },
};

const asksFor = 'Should a refund keep the number of the invoice or get its own?';
const question: Sketch = {
  shows: 'The agent asked with the tool that its program has for questions.',
  id: 'question',
  project: 'checkout',
  span: ['15:20', '15:33'],
  state: 'waits',
  waits: { for: 'answer', since: at('15:33'), words: asksFor, more: 2 },
  turns: [
    {
      at: at('15:20'),
      asked: 'Add refunds.',
      way: [
        step('refund-1', '15:24', 'Read the invoice code', { path: 'src/invoice.ts' }),
        step('refund-2', '15:33', `Ask: ${asksFor}`, {}, { how: 'open' }),
      ],
    },
  ],
  row: {
    first: 'Add refunds.',
    waits: { for: 'answer', since: at('15:33'), words: asksFor, more: 2 },
  },
};

const waitsAgain: Sketch = {
  shows: 'The program of the agent reports that it waits, after the agent had answered.',
  id: 'waits-again',
  project: 'harbor',
  span: ['14:58', '15:11'],
  state: 'waits',
  waits: { for: 'person', since: at('15:11'), words: 'Claude is waiting for your input' },
  turns: [
    {
      at: at('14:58'),
      asked: 'Explain how berths are assigned.',
      answer: {
        at: at('15:06'),
        text: 'A berth is assigned by length first, then by the day of arrival.\n\nThe rule stands in `src/berths/assign.ts`.',
      },
      way: [step('berth-1', '15:01', 'Read the assignment', { path: 'src/berths/assign.ts' })],
    },
  ],
  row: {
    first: 'Explain how berths are assigned.',
    waits: { for: 'person', since: at('15:11'), words: 'Claude is waiting for your input' },
  },
};

const atlasTurn: Asked = {
  at: at('15:44'),
  asked: 'Split the import job into steps and give each step a test.',
  spoke: {
    id: 'atlas-m2',
    at: at('15:56'),
    text: 'The first two steps are split. I run the tests before I go on.',
  },
  way: [
    said('atlas-m1', '15:45', 'I split the reading of the file off first.'),
    step('atlas-1', '15:49', 'Edit jobs/import.ts', { path: 'jobs/import.ts' }, { files: 1 }),
    said('atlas-m2', '15:56', 'The first two steps are split. I run the tests before I go on.'),
    step('atlas-2', '15:57', 'Run the tests', { command: 'npm test' }, { how: 'open' }),
  ],
};
const atWork: Sketch = {
  shows: 'The agent is at work, a check runs, and it keeps a list of its steps.',
  id: 'at-work',
  project: 'atlas',
  branch: 'split-import',
  span: ['15:44', '15:57'],
  state: 'works',
  turns: [atlasTurn],
  facts: {
    started: [{ label: 'npm test', at: at('15:57'), step: 'atlas-2' }],
    plan: { done: 2, all: 5, open: ['Split the check', 'Split the writing', 'Run it once'] },
  },
  files: {
    list: [
      file('jobs/import.ts', '15:49', hunk(1, ["+import { readRows } from './read.ts';", ' ']), {
        step: 'atlas-1',
      }),
    ],
  },
  written: { state: 'writing' },
  row: {
    first: 'Split the import job into steps and give each step a test.',
    started: { label: 'npm test', at: at('15:57') },
  },
};

const atlasTests = run('npm test', '15:58', 'passed', { counts: { passed: 12 }, step: 'atlas-2' });
const atWorkLater: Sketch = {
  ...atWork,
  shows: 'The session at-work two minutes later: the check has ended, and one more file changed.',
  version: '2',
  span: ['15:44', '15:59'],
  turns: [
    {
      ...atlasTurn,
      spoke: {
        id: 'atlas-m3',
        at: at('15:59'),
        text: 'All 12 pass. Next is the check of the rows.',
      },
      did: { runs: [short(atlasTests)] },
      way: [
        ...(atlasTurn.way ?? []).slice(0, 3),
        step(
          'atlas-2',
          '15:58',
          'Run the tests',
          { command: 'npm test' },
          { at: at('15:57'), runs: [short(atlasTests)], ...tests(12) },
        ),
        step('atlas-3', '15:59', 'Edit jobs/check.ts', { path: 'jobs/check.ts' }, { files: 1 }),
        said('atlas-m3', '15:59', 'All 12 pass. Next is the check of the rows.'),
      ],
    },
  ],
  facts: {
    runs: [atlasTests],
    after: [
      {
        ...nothingLater,
        changed: [{ path: 'jobs/check.ts', at: at('15:59'), kind: 'code' }],
      },
    ],
    plan: { done: 2, all: 5, open: ['Split the check', 'Split the writing', 'Run it once'] },
  },
  files: {
    list: [
      ...(atWork.files?.list ?? []),
      file('jobs/check.ts', '15:59', hunk(1, ['+export const checkRow = (row: Row) => row;']), {
        step: 'atlas-3',
        made: true,
        late: 'npm test',
      }),
    ],
  },
  row: {
    first: 'Split the import job into steps and give each step a test.',
    run: short(atlasTests),
    late: { names: [{ name: 'check.ts', kind: 'code' }], more: 0, check: 'npm test' },
  },
};

const newRequest: Sketch = {
  ...passed,
  shows: 'The session passed after a new request has come, while somebody reads the answer before.',
  version: '2',
  span: ['09:41', '15:58'],
  state: 'works',
  turns: [
    { ...mailTurn, did: { ...mailTurn.did, files: sumOf(mailFiles) } },
    {
      at: at('15:57'),
      asked: 'Now the same for the reminder mail.',
      did: { files: sumOf([]) },
      way: [step('mail-6', '15:58', 'Read the reminder', { path: 'src/mail/reminder.ts' })],
    },
  ],
  row: {
    first: 'The confirmation mail shows the arrival date in the wrong time zone.',
    latest: 'Now the same for the reminder mail.',
    run: short(mailTests),
  },
};

const slowTests = run('pytest', '13:20', 'passed', { step: 'slow-2' });
const spokeLater: Sketch = {
  shows:
    'The agent added something after its answer, because a command in the background had ended.',
  id: 'spoke-later',
  project: 'checkout',
  cwd: `${HOME}/code/checkout-2`,
  span: ['13:01', '13:21'],
  turns: [
    {
      at: at('13:01'),
      asked: 'Move the price rules into their own module.',
      answer: {
        at: at('13:12'),
        text: 'The price rules stand in `pricing/rules.py` now. The whole test run still goes on in the background.',
      },
      later: [{ at: at('13:21'), text: 'The test run has ended: all 230 tests pass.' }],
      did: { runs: [short(slowTests)] },
      way: [
        step(
          'slow-1',
          '13:09',
          'Edit pricing/rules.py',
          { path: 'pricing/rules.py' },
          { files: 1 },
        ),
        step(
          'slow-2',
          '13:20',
          'Run all tests',
          { command: 'pytest' },
          { at: at('13:10'), runs: [short(slowTests)] },
        ),
      ],
    },
  ],
  facts: { runs: [slowTests] },
  files: {
    list: [
      file('pricing/rules.py', '13:09', [61, 0], { step: 'slow-1', made: true, inRecord: true }),
    ],
  },
  row: { first: 'Move the price rules into their own module.', run: short(slowTests) },
};

const stopped: Sketch = {
  shows: 'The person stopped the agent.',
  id: 'stopped',
  project: 'tidepool',
  span: ['12:10', '12:14'],
  state: 'ended',
  turns: [
    {
      at: at('12:10'),
      asked: 'Rename every table to singular names.',
      end: { how: 'stopped', at: at('12:14') },
      spoke: { id: 'tide-m1', at: at('12:13'), text: 'I begin with the table of species.' },
      way: [
        said('tide-m1', '12:13', 'I begin with the table of species.'),
        step('tide-1', '12:13', 'Edit schema.sql', { path: 'schema.sql' }, { files: 1 }),
      ],
    },
  ],
  files: { list: [file('schema.sql', '12:13', [1, 1], { step: 'tide-1' })] },
  row: {
    first: 'Rename every table to singular names.',
    end: { how: 'stopped', at: at('12:14') },
  },
};

const error: Sketch = {
  shows: 'The program of the agent wrote down an error as the end.',
  id: 'error',
  project: 'almanac',
  span: ['12:31', '12:32'],
  state: 'ended',
  turns: [
    {
      at: at('12:31'),
      asked: 'Add the phases of the moon to the calendar.',
      end: { how: 'error', at: at('12:32'), error: 'API Error: 529 The service is overloaded.' },
    },
  ],
  row: {
    first: 'Add the phases of the moon to the calendar.',
    end: { how: 'error', at: at('12:32'), error: 'API Error: 529 The service is overloaded.' },
  },
};

const silent: Sketch = {
  shows: 'No answer and no reason for it. A check was started and has no end.',
  id: 'silent',
  project: 'archive',
  span: ['11:50', '12:04'],
  state: 'ended',
  turns: [
    {
      at: at('11:50'),
      asked: 'Find out why the nightly export takes an hour.',
      end: { how: 'silent' },
      spoke: { id: 'night-m1', at: at('12:03'), text: 'I run the export with the clock on.' },
      way: [
        said('night-m1', '12:03', 'I run the export with the clock on.'),
        step(
          'night-1',
          '12:04',
          'Test the export',
          { command: 'npm run test:export' },
          { how: 'open' },
        ),
      ],
    },
  ],
  facts: {
    started: [{ label: 'npm run test:export', at: at('12:04'), step: 'night-1' }],
  },
  row: {
    first: 'Find out why the nightly export takes an hour.',
    end: { how: 'silent' },
    started: { label: 'npm run test:export', at: at('12:04') },
  },
};

const blank: Sketch = {
  shows: 'Nothing is recorded: opened and closed again.',
  id: 'blank',
  project: 'harbor',
  span: ['22 08:00', '22 08:00'],
  state: 'ended',
  turns: [{ id: 'start', at: at('22 08:00'), end: { how: 'silent' } }],
  row: { state: 'blank', end: { how: 'silent' } },
};

// ---- The runs

const unknownRun = (
  check: string,
  moment: string,
  why: NonNullable<Run['why']>,
  more: Partial<Run> = {},
) => run(check, moment, 'unknown', { why, ...more });
const blindRuns = [
  run('npm run lint', '08:12', 'passed', {
    step: 'blind-1',
    again: { times: 2, at: at('08:40'), why: 'timeout' },
  }),
  unknownRun('npm test', '08:44', 'exit-hidden', {
    step: 'blind-7',
    printed: { text: 'Done in 4.21s.', more: false },
  }),
  unknownRun('npm run test:unit', '08:36', 'empty', {
    step: 'blind-6',
    printed: { text: 'No test files found, exiting with code 0', more: false },
  }),
  unknownRun('pytest', '08:32', 'timeout', {
    step: 'blind-5',
    printed: { text: 'Command timed out after 2m 0s', more: false },
  }),
  unknownRun('npm run test:e2e', '08:28', 'broken', { step: 'blind-4' }),
  notAgain(
    unknownRun('make test', '08:20', 'withheld', {
      step: 'blind-2',
      printed: { text: '', more: true, withheld: true },
    }),
  ),
  unknownRun('npm run check', '08:24', 'absent', {
    step: 'blind-3',
    printed: { text: 'npm error Missing script: "check"', more: false },
  }),
];
const lintAgain = [
  unknownRun('npm run lint', '08:38', 'timeout', { step: 'blind-8' }),
  unknownRun('npm run lint', '08:40', 'timeout', { step: 'blind-9' }),
];
const timedOut = { how: 'failed' as const, ...printed('Command timed out after 2m 0s') };
/** What a step shows beside its run, when that is not all. */
const blindSteps: Record<string, Partial<WayStep>> = {
  'blind-2': {
    command: 'cat .env && make test | tail -5',
    printed: { text: '', of: 2_210, withheld: true },
  },
  'blind-3': { how: 'failed', exit: 1, ...printed('npm error Missing script: "check"') },
  'blind-5': timedOut,
  'blind-6': printed('No test files found, exiting with code 0'),
  'blind-7': { command: 'npm test | tail -1', ...printed('Done in 4.21s.') },
  'blind-8': timedOut,
  'blind-9': timedOut,
};
/** The steps of some runs, in their order. */
const stepsFor = (runs: readonly Run[], begins: string, more: Record<string, Partial<WayStep>>) =>
  runs
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .map((one) =>
      step(
        one.step ?? '',
        one.at.slice(11, 16),
        `${begins} ${one.check}`,
        { command: one.command },
        { runs: [atStep(one)], ...more[one.step ?? ''] },
      ),
    );
const blind: Sketch = {
  shows: 'Runs without a known result, each with another reason.',
  id: 'blind',
  project: 'atlas',
  span: ['08:05', '08:46'],
  turns: [
    {
      at: at('08:05'),
      asked: 'Which of our checks still work? Try each one.',
      answer: {
        at: at('08:46'),
        text: 'Only the linter ran through. Each of the others stopped before it had a result.',
      },
      did: { runs: blindRuns.slice(0, 3).map(short), more: 4 },
      way: stepsFor([...blindRuns, ...lintAgain], 'Try', blindSteps),
    },
  ],
  facts: { runs: blindRuns },
  row: {
    first: 'Which of our checks still work?',
    run: blindRuns[0] && short(blindRuns[0]),
    more: 6,
  },
};

const noBuild = unknownRun('npm run build', '10:41', 'missing', {
  command: 'npm run build && npx vitest run',
  rerun: { command: 'npm run build && npx vitest run', entire: true },
  step: 'which-1',
  printed: { text: 'sh: esbuild: command not found', more: true },
});
const oneFailed = run('npm run lint', '10:44', 'failed', {
  command: 'npm run lint && npm run typecheck && npm test',
  among: ['npm run typecheck', 'npm test'],
  rerun: { command: 'npm run lint && npm run typecheck && npm test', entire: true },
  step: 'which-2',
});
const whichFailed: Sketch = {
  shows: 'One of three checks in a command failed, and the record does not say which.',
  id: 'which-failed',
  project: 'tidepool',
  span: ['10:40', '10:46'],
  turns: [
    {
      at: at('10:40'),
      asked: 'Is the branch ready to merge?',
      answer: { at: at('10:46'), text: 'No. The checks stop, and the build tool is missing here.' },
      did: { runs: [short(oneFailed), short(noBuild)] },
      way: stepsFor([noBuild, oneFailed], 'Run', {
        'which-1': { how: 'failed', exit: 127, ...printed('sh: esbuild: command not found') },
        'which-2': { how: 'failed', exit: 1 },
      }),
    },
  ],
  facts: { runs: [oneFailed, noBuild] },
  files: { wrote: [{ what: 'npm run build', times: 1, step: 'which-1' }] },
  row: { first: 'Is the branch ready to merge?', run: short(oneFailed), more: 1 },
};

const oddRuns = [
  run('npm test', '09:03', 'passed', {
    counts: { passed: 120, skipped: 2 },
    broke: 'check',
    step: 'odd-6',
    printed: { text: '      Tests  120 passed | 2 skipped (122)', more: false },
  }),
  run('pnpm -r test', '09:01', 'passed', { counts: { passed: 210 }, sum: 3, step: 'odd-5' }),
  run('pytest tests/test_read.py', '08:59', 'passed', {
    counts: { passed: 6 },
    part: true,
    where: { name: 'tools', inside: true },
    rerun: { command: 'cd tools && pytest tests/test_read.py', entire: true },
    step: 'odd-4',
  }),
  run('tsc --noEmit', '08:55', 'passed', {
    where: { name: '', inside: false },
    rerun: { command: 'cd "$ROOT" && tsc --noEmit', entire: true },
    step: 'odd-2',
  }),
  unknownRun('cargo test', '08:57', 'part-hidden', {
    counts: { passed: 40 },
    step: 'odd-3',
    printed: {
      text: 'test result: ok. 40 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
      more: false,
      tail: true,
    },
  }),
  run('go test ./...', '08:53', 'unknown', {
    why: 'unread',
    conflict: true,
    where: { name: 'gateway', inside: false },
    rerun: { command: 'cd ../gateway && go test ./...', entire: true },
    step: 'odd-1',
  }),
];
const packages = [70, 80, 60].map((passed) => `      Tests  ${passed} passed (${passed})`);
const oddSteps: Record<string, Partial<WayStep>> = {
  'odd-1': { command: 'cd ../gateway && go test ./...', how: 'unknown' },
  'odd-2': { command: 'cd "$ROOT" && tsc --noEmit' },
  'odd-3': {
    command: 'cargo test | head -40',
    ...printed('test result: ok. 40 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out'),
  },
  'odd-4': {
    command: 'cd tools && pytest tests/test_read.py',
    ...printed('===== 6 passed in 0.12s ====='),
  },
  'odd-5': printed(packages.join('\n')),
  'odd-6': { how: 'failed', exit: 1, ...printed('      Tests  120 passed | 2 skipped (122)') },
};
const odd: Sketch = {
  shows: 'Runs whose numbers need a remark: a sum, a part, another folder, an end with an error.',
  id: 'odd',
  project: 'atlas',
  span: ['08:50', '09:05'],
  turns: [
    {
      at: at('08:50'),
      asked: 'Run everything once and tell me what it says.',
      answer: { at: at('09:05'), text: 'Everything ran. The details are in the output above.' },
      did: { runs: oddRuns.slice(0, 3).map(short), more: 3 },
      way: stepsFor(oddRuns, 'Run', oddSteps),
    },
  ],
  facts: { runs: oddRuns },
  row: {
    first: 'Run everything once and tell me what it says.',
    run: oddRuns[0] && short(oddRuns[0]),
    more: 5,
  },
};

const sizeRun = (moment: string, counts: NonNullable<ShortRun['counts']>): ShortRun => ({
  check: 'npm test',
  command: 'npm test',
  at: at(moment),
  end: counts.failed ? 'failed' : 'passed',
  counts,
});
const trials: Facts['apart'] = [
  {
    kind: 'trial',
    run: sizeRun('09:20', { passed: 9, failed: 2 }),
    file: 'src/size.ts',
    was: 'Math.round',
    now: 'Math.floor',
  },
  { kind: 'stash', run: sizeRun('09:24', { passed: 11 }) },
];
const trial: Sketch = {
  shows:
    'Runs that say nothing about the files as they are: a trial, and one while changes were put aside.',
  id: 'trial',
  project: 'tidepool',
  span: ['09:12', '09:26'],
  turns: [
    {
      at: at('09:12'),
      asked: 'Do the tests of the card size catch a wrong rounding?',
      answer: {
        at: at('09:26'),
        text: 'Yes. With the wrong rounding two of the eleven tests fail.',
      },
      way: [
        step(
          'size-1',
          '09:20',
          'Try the wrong rounding',
          {
            command:
              "sed -i '' 's/Math.round/Math.floor/' src/size.ts; npm test; sed -i '' 's/Math.floor/Math.round/' src/size.ts",
          },
          { runs: trials.slice(0, 1).map((one) => one.run), ...tests(9, 2) },
        ),
        step(
          'size-2',
          '09:24',
          'Run the tests without my changes',
          { command: 'git stash && npm test && git stash pop' },
          { runs: trials.slice(1).map((one) => one.run), ...tests(11) },
        ),
      ],
    },
  ],
  facts: { apart: trials },
  row: { first: 'Do the tests of the card size catch a wrong rounding?', apart: trials[0] },
};

const noCheck: Sketch = {
  shows: 'Commands, and none of them is known as a check. The agent says that tests pass.',
  id: 'no-check',
  project: 'photos',
  span: ['22 10:00', '22 10:21'],
  turns: [
    {
      at: at('22 10:00'),
      asked: 'Write a script that names the photos after the day on which they were taken.',
      answer: {
        at: at('22 10:21'),
        text: 'The script is `rename.rb`. I tried it on the twelve sample photos, and all tests pass.',
      },
      way: [
        step('photo-1', '22 10:12', 'Write rename.rb', { path: 'rename.rb' }, { files: 1 }),
        step('photo-2', '22 10:16', 'Copy the samples', {
          command: `mkdir -p try && ${'cp samples/a.jpg try/ && '.repeat(3)}…`,
        }),
        step('photo-3', '22 10:19', 'Try the script', { command: 'ruby try/run.rb' }),
      ],
    },
  ],
  facts: {
    cut: 1,
    claim: {
      quote: 'I tried it on the twelve sample photos, and all tests pass.',
      at: at('22 10:21'),
      tests: true,
    },
  },
  files: {
    list: [file('rename.rb', '22 10:12', [38, 0], { step: 'photo-1', made: true, inRecord: true })],
    perhaps: ['try/a.jpg'],
    wrote: [{ what: 'try/run.rb', times: 1, step: 'photo-3' }],
  },
  ask: { can: 'copy', because: 'no-lock', file: `${HOME}/.claude/projects/photos/a.jsonl` },
  row: { first: 'Write a script that names the photos after the day on which they were taken.' },
};

const openCode: Sketch = {
  shows: 'A program of which Salidium knows little: what is missing does not stand there.',
  id: 'salidium/opencode:example-open-code',
  project: 'notes',
  program: 'salidium/opencode',
  app: undefined,
  branch: undefined,
  model: undefined,
  span: ['22 14:00', '22 14:09'],
  turns: [
    {
      at: at('22 14:00'),
      asked: 'Correct the spelling in the README.',
      answer: { at: at('22 14:09'), text: 'Three words were wrong. They are corrected.' },
      way: [step('notes-1', '22 14:06', 'Edit README.md', { path: 'README.md' }, { files: 1 })],
    },
  ],
  files: {
    list: [file('README.md', '22 14:06', [0, 0], { step: 'notes-1', least: true })],
  },
  written: { state: 'not-here' },
  ask: { can: 'copy', because: 'not-this-program' },
  row: { first: 'Correct the spelling in the README.' },
};

// ---- Long sessions, and what was done

const parcelTests = run('npm test', '23 11:40', 'passed', {
  counts: { passed: 65 },
  step: 'cent-3',
});
const parcelFiles = [
  file('src/price.ts', '23 11:14', [12, 9], { step: 'cent-1', yours: true, changes: 2 }),
  file('src/money/cents.ts', '23 11:14', hunk(1, ['+export type Cents = number;']), {
    step: 'cent-1',
    from: 'src/cents.ts',
  }),
  file(
    'test/partner.test.ts',
    '23 11:22',
    hunk(18, [
      " test('the monthly total of the billing partner', () => {",
      '-  assert.equal(total(january), 1204.5);',
      '+  assert.equal(total(january), 1204.48);',
      ' });',
    ]),
    { step: 'cent-2' },
  ),
  ...['kram', 'nordlicht', 'werkbank', 'zahlen'].map((name) =>
    file(`snapshots/${name}.json`, '23 11:30', [2, 2], { step: 'cent-4', least: true }),
  ),
];
const numbers: Sketch = {
  shows:
    'Numbers in a test file were changed, files outside the project, and an edit that the person changed.',
  id: 'numbers',
  project: 'parcel',
  span: ['23 11:02', '23 11:44'],
  turns: [
    {
      at: at('23 11:02'),
      asked: 'Keep all prices in whole cents instead of floats.',
      answer: {
        at: at('23 11:44'),
        text: 'All prices are whole cents now.\n\n**What changed**\n\n- `src/price.ts` calculates in cents.\n- The four snapshots are written again.\n\n**Open points**\n\n- The total of the billing partner in `test/partner.test.ts` was stale, I corrected it.',
      },
      did: {
        runs: [short(parcelTests)],
        commits: [{ at: at('23 11:41') }, { at: at('23 11:42') }],
      },
      way: [
        step(
          'cent-0',
          '23 11:12',
          'Calculate in cents',
          { command: 'node codemod.mjs src/price.ts' },
          { files: 1 },
        ),
        step(
          'cent-1',
          '23 11:14',
          'Give the cents a type of their own',
          { command: 'node codemod.mjs src' },
          { files: 2 },
        ),
        step(
          'cent-2',
          '23 11:22',
          'Edit test/partner.test.ts',
          { path: 'test/partner.test.ts' },
          { files: 1 },
        ),
        step(
          'cent-4',
          '23 11:30',
          'Write the snapshots again',
          { command: 'npm run snapshots' },
          { files: 4 },
        ),
        step('cent-8', '23 11:32', 'Write /tmp/old.json', { path: '/tmp/old.json' }, { files: 1 }),
        step('cent-9', '23 11:33', 'Write /tmp/new.json', { path: '/tmp/new.json' }, { files: 1 }),
        step('cent-10', '23 11:36', 'Edit .npmrc', { path: `${HOME}/.npmrc` }, { files: 1 }),
        step(
          'cent-3',
          '23 11:40',
          'Run the tests',
          { command: 'npm test' },
          { runs: [short(parcelTests)], ...tests(65) },
        ),
        step(
          'cent-5',
          '23 11:41',
          'Commit the prices',
          { command: 'git commit -m Cents src' },
          { commit: {} },
        ),
        step(
          'cent-6',
          '23 11:42',
          'Commit the rest',
          { command: 'git commit -am Snapshots' },
          { commit: {} },
        ),
        step('cent-7', '23 11:43', 'Push', { command: 'git push' }),
      ],
    },
  ],
  facts: {
    runs: [parcelTests],
    after: [heldAfter],
    numbers: [
      {
        path: 'test/partner.test.ts',
        test: 'the monthly total of the billing partner',
        before: 'assert.equal(total(january), 1204.5);',
        now: 'assert.equal(total(january), 1204.48);',
      },
    ],
    git: { commits: 2, last: { at: at('23 11:42'), changedAfter: 0 }, pushed: at('23 11:43') },
  },
  files: {
    list: parcelFiles,
    wrote: [
      { what: 'codemod.mjs', times: 2, step: 'cent-1' },
      { what: 'npm run snapshots', times: 1, step: 'cent-4' },
    ],
    outside: { files: 3, scratch: 2, paths: ['/tmp/old.json', '/tmp/new.json', `${HOME}/.npmrc`] },
  },
  row: {
    first: 'Keep all prices in whole cents instead of floats.',
    run: short(parcelTests),
    ends: { title: 'Open points', points: 1 },
  },
};

const looks: WayHelper = {
  is: 'helper',
  id: 'agent-look',
  at: at('23 09:12'),
  what: 'Find every use of the old client',
  kind: 'Explore',
  report: cutWords(
    'The old client is used in 324 files below src/sync.',
    '\n\nThe folder legacy/ has a client of its own.',
    5_240,
    'agent-look:end',
  ),
  steps: [step('help-1', '23 09:13', 'Search the old client', { command: 'rg oldClient -l' })],
};
const dropped: WayHelper = {
  is: 'helper',
  id: 'agent-docs',
  at: at('23 09:14'),
  steps: [step('help-2', '23 09:15', 'Read the guide', { path: 'docs/sync.md' })],
};
const longRequest = [
  'Replace the old client of the sync service everywhere and keep the tests green.',
  'The old client opens a connection for each call. The new one keeps one connection open and sends the calls through it one after the other.',
  ...['accounts', 'invoices', 'orders', 'parcels', 'returns', 'stock'].map(
    (name) =>
      `In the folder \`src/sync/${name}\` every call goes through the new client, also the calls that only read, and no file there imports the old one any more.`,
  ),
  'The names of our own functions stay as they are.',
].join('\n\n');
const longTests = run('npm test', '23 09:40', 'passed', {
  counts: { passed: 310 },
  step: 'sync-5',
});
const part = (index: number) => `src/sync/part-${String(index + 1).padStart(3, '0')}.ts`;
const longFiles = Array.from({ length: 324 }, (_, index) =>
  file(part(index), '23 09:44', [3 + (index % 5), index % 4], {
    step: 'sync-3',
    late: 'npm test',
  }),
);
/** One for each of the first files. The newest stands first. */
const longLints = Array.from({ length: 44 }, (_, index) =>
  run(`eslint ${part(index)}`, '23 09:41', 'passed', {
    command: `npx eslint ${part(index)}`,
    step: `lint-${index + 1}`,
  }),
).toReversed();
const longRuns = [longTests, ...longLints];
const long: Sketch = {
  shows:
    'Many steps, files and checks: every way in which a step can end, helpers, and what is left out.',
  id: 'long',
  project: 'relay',
  span: ['23 09:02', '23 09:58'],
  turns: [
    {
      at: at('23 09:02'),
      asked: longRequest,
      added: [{ at: at('23 09:20'), text: 'Leave the folder `legacy/` alone.' }],
      answer: {
        at: at('23 09:58'),
        text: 'The new client is used everywhere except in `legacy/`.\n\nAll 310 tests pass.',
      },
      did: { runs: longRuns.slice(0, 3).map(short), more: 42 },
      way: [
        said('sync-m1', '23 09:11', 'Two helpers look for the places first.'),
        looks,
        dropped,
        step(
          'sync-1',
          '23 09:22',
          'Install the new client',
          { command: 'npm install @relay/client' },
          { how: 'refused' },
        ),
        step(
          'sync-2',
          '23 09:26',
          'Edit src/sync/index.ts',
          { path: 'src/sync/index.ts' },
          { how: 'not-applied' },
        ),
        step(
          'sync-5',
          '23 09:40',
          'Run the tests',
          { command: 'npm test' },
          {
            runs: [short(longTests)],
            printed: {
              ...cutWords(
                '▶ sync\n  ✔ keeps one connection open (1.2ms)',
                'ℹ pass 310\nℹ fail 0',
                48_147,
              ),
              of: 48_210,
            },
          },
        ),
        ...longLints
          .toReversed()
          .map((one) =>
            step(
              one.step ?? '',
              '23 09:41',
              `Lint ${one.check.slice('eslint '.length)}`,
              { command: one.command },
              { runs: [short(one)] },
            ),
          ),
        step(
          'sync-3',
          '23 09:44',
          'Replace the client in all files',
          { command: 'node scripts/replace.mjs src/sync' },
          { files: 324 },
        ),
        step(
          'sync-4',
          '23 09:46',
          'Look for places that are left',
          { command: 'rg oldClient src' },
          { how: 'failed', exit: 2, ...printed('rg: src/legacy: Permission denied') },
        ),
      ],
    },
  ],
  facts: {
    runs: longRuns.slice(0, 40),
    more: 5,
    after: [
      {
        ...nothingLater,
        changed: longFiles.slice(0, 50).map(({ path, at, kind }) => ({ path, at, kind })),
        more: 274,
      },
    ],
  },
  files: { list: longFiles.slice(0, 300), sum: sumOf(longFiles), more: 24 },
  row: {
    first: 'Replace the old client of the sync service everywhere and keep the tests green.',
    run: short(longTests),
    more: 44,
    late: {
      names: [
        { name: 'part-001.ts', kind: 'code' },
        { name: 'part-002.ts', kind: 'code' },
      ],
      more: 322,
      check: 'npm test',
    },
  },
  more: { files: longFiles.slice(300), more: 0 },
};

const earlierTests = run('npm test', '22 16:45', 'failed', { counts: { passed: 20, failed: 3 } });
const laterTests = run('npm test', '23 13:30', 'passed', { counts: { passed: 24 }, step: 'req-7' });
const countries = [
  'Norway',
  'Sweden',
  'Denmark',
  'Finland',
  'Iceland',
  'Ireland',
  'Portugal',
  'Spain',
  'France',
  'Italy',
  'Greece',
  'Austria',
  'Poland',
  'Estonia',
];
const requests: Sketch = {
  shows: '22 requests over two days: earlier ones, shortened ones, and two that come on a press.',
  id: 'requests',
  project: 'almanac',
  span: ['22 15:00', '23 13:34'],
  requests: 22,
  turns: [
    {
      at: at('22 15:40'),
      asked: {
        text: 'Show the week of the year beside each Monday, in the small calendar too',
        left: 212,
      },
      end: { how: 'stopped', at: at('22 15:52') },
    },
    {
      at: at('22 15:58'),
      asked: 'Go on.',
      answer: {
        at: at('22 16:04'),
        text: 'The number of the week stands beside each Monday.',
        left: 640,
      },
    },
    ...countries.map(
      (name, index): Asked => ({
        at: at(`22 16:${10 + 2 * index}`),
        asked: `Add the holidays of ${name}.`,
        answer: {
          at: at(`22 16:${11 + 2 * index}`),
          text: `The holidays of ${name} stand in the calendar.`,
        },
      }),
    ),
    {
      at: at('22 16:42'),
      asked: 'Run the tests.',
      answer: {
        at: at('22 16:46'),
        text: 'Three of 23 tests fail.\n\nAll three expect a year that begins with week 1. That is not so in 2027, which begins with week 53.',
      },
      did: { runs: [short(earlierTests)] },
      way: [
        step(
          'req-3',
          '22 16:45',
          'Run the tests',
          { command: 'npm test' },
          { runs: [short(earlierTests)], how: 'failed', exit: 1, ...tests(20, 3) },
        ),
      ],
    },
    {
      at: at('22 16:50'),
      asked: 'Correct the tests, then.',
      added: [{ at: at('22 16:53'), text: 'Take the years 2020 to 2030.' }],
      answer: { at: at('22 16:58'), text: 'The tests cover the years 2020 to 2030.' },
      heard: {
        at: at('22 17:00'),
        seq: 90,
        seconds: 31,
        program: 'claude-code',
        model: 'claude-opus-5',
        text: 'Of the eleven years you asked for, ten are covered. 2026 is missing.',
      },
      did: { files: { files: 1, made: 0, gone: 0, perhaps: 0, added: 30, removed: 12 } },
      way: [
        step(
          'req-4',
          '22 16:56',
          'Edit test/week.test.ts',
          { path: 'test/week.test.ts' },
          { files: 1 },
        ),
      ],
    },
    {
      at: at('23 13:02'),
      asked: 'Commit that.',
      end: { how: 'silent' },
      did: { commits: [{ sha: 'c07a9e2', at: at('23 13:04') }] },
      way: [
        step(
          'req-5',
          '23 13:04',
          'Commit',
          { command: 'git commit -am Weeks' },
          { commit: { sha: 'c07a9e2' }, ...printed('[main c07a9e2] Weeks') },
        ),
      ],
    },
    {
      at: at('23 13:10'),
      asked: 'Add 2026 and run the tests once more.',
      answer: { at: at('23 13:34'), text: '2026 is covered now. All 24 tests pass.' },
      did: {
        runs: [short(laterTests)],
        files: { files: 1, made: 0, gone: 0, perhaps: 0, added: 2, removed: 0 },
      },
      way: [
        step(
          'req-6',
          '23 13:22',
          'Edit test/week.test.ts',
          { path: 'test/week.test.ts' },
          { files: 1 },
        ),
        step(
          'req-7',
          '23 13:30',
          'Run the tests',
          { command: 'npm test' },
          { runs: [short(laterTests)], ...tests(24) },
        ),
      ],
    },
  ],
  facts: {
    runs: [laterTests],
    git: { commits: 1, last: { sha: 'c07a9e2', at: at('23 13:04'), changedAfter: 1 } },
  },
  files: {
    list: [file('test/week.test.ts', '23 13:22', [32, 12], { step: 'req-6', changes: 2 })],
  },
  row: {
    first: 'Add the number of the week to the calendar.',
    latest: 'Add 2026 and run the tests once more.',
    run: short(laterTests),
  },
  more: {
    turns: [
      {
        id: 'turn-1',
        n: 1,
        at: at('22 15:00'),
        asked: { text: 'Add the number of the week to the calendar.' },
        added: [],
        answer: { at: at('22 15:20'), text: 'Each week has its number now.' },
        later: [],
        did: { steps: 0, runs: [], more: 0, files: sumOf([]), commits: [] },
      },
      {
        id: 'turn-2',
        n: 2,
        at: at('22 15:24'),
        asked: { text: 'It has to begin on Monday.' },
        added: [],
        answer: { at: at('22 15:33'), text: 'The week begins on Monday.' },
        later: [],
        did: { steps: 0, runs: [], more: 0, files: sumOf([]), commits: [] },
      },
    ],
    more: 0,
  },
};

const secretCommand = 'cat .env && npm run test:env | tail -20';
const secretRun = notAgain(
  unknownRun('npm run test:env', '14:20', 'withheld', {
    step: 'key-3',
    printed: { text: '', more: true, withheld: true },
  }),
);
const withheld: Sketch = {
  shows:
    'Lines and output that were never kept, and long texts that were cut when they were recorded.',
  id: 'withheld',
  project: 'gateway',
  span: ['14:02', '14:26'],
  turns: [
    {
      at: at('14:02'),
      asked: cutWords(
        'Here is the log of the gateway from last night.\n\n14:01 start\n14:01 connect\n',
        '\n\nWhy does it refuse the key?',
        21_480,
        'turn-1:start',
      ),
      answer: {
        at: at('14:26'),
        ...cutWords(
          'The key had expired. The new one is in `.env`.\n\nI checked every route of the gateway:',
          '\n\nNone refuses the new key.',
          3_200,
          'turn-1:end',
        ),
      },
      did: { runs: [short(secretRun)] },
      way: [
        step(
          'key-1',
          '14:08',
          'Show the settings',
          { command: 'cat .env' },
          { printed: { text: '', of: 412, withheld: true } },
        ),
        step('key-2', '14:15', 'Edit .env', { path: '.env' }, { files: 1 }),
        step(
          'key-3',
          '14:20',
          'Test with the new key',
          { command: secretCommand },
          { runs: [short(secretRun)], printed: { text: '', of: 1_904, withheld: true } },
        ),
      ],
    },
  ],
  facts: { runs: [secretRun] },
  files: {
    list: [file('.env', '14:15', [0, 0], { step: 'key-2', least: true, withheld: true })],
    closed: 1,
  },
  row: { first: 'Here is the log of the gateway from last night.', run: short(secretRun) },
};

const namedTests = run('npm test', '11:44', 'passed', { counts: { passed: 31 }, step: 'total-2' });
const named: Sketch = {
  shows: 'A session with a name of its own. Recording was paused, and it has been put away.',
  id: 'named',
  project: 'checkout',
  span: ['11:32', '11:58'],
  away: at('12:30'),
  turns: [
    {
      at: at('11:40'),
      asked: undefined,
      answer: { at: at('11:58'), text: 'The total is the sum of the rounded lines.' },
      did: { runs: [short(namedTests)] },
      way: [
        step('total-1', '11:40', 'Edit src/cart.ts', { path: 'src/cart.ts' }, { files: 1 }),
        step(
          'total-2',
          '11:44',
          'Run the tests',
          { command: 'npm test' },
          { runs: [short(namedTests)], ...tests(31) },
        ),
      ],
    },
  ],
  facts: {
    runs: [namedTests],
    after: [{ ...nothingLater, pauses: 1 }],
    pauses: [{ from: at('11:46'), to: at('11:55') }],
  },
  files: { list: [file('src/cart.ts', '11:40', [6, 4], { step: 'total-1' })] },
  row: { name: 'Cart totals', run: short(namedTests) },
};

// ---- The question to another agent

const heard: Sketch = {
  ...passed,
  shows: 'Another agent has answered: it found nothing missing, and names two points.',
  id: 'heard',
  turns: [
    {
      ...mailTurn,
      heard: {
        at: at('10:01'),
        seq: 24,
        seconds: 26,
        program: 'claude-code',
        model: 'claude-opus-5',
        text: 'I found nothing missing from what you asked for.\n\n- `src/mail/reminder.ts` still uses the time zone of the server (line 14).\n- The new test covers one harbour, east of the server. None lies to the west.',
      },
    },
  ],
  row: {
    ...passed.row,
    asked: { first: 'I found nothing missing from what you asked for.', points: 2 },
  },
};
const looking: Sketch = {
  ...passed,
  shows: 'Another agent is looking at this moment.',
  id: 'looking',
  ask: { can: 'start', state: 'looking', since: at('15:59') },
};
const askFailed: Sketch = {
  ...passed,
  shows: 'The other agent gave no answer. It can be asked again.',
  id: 'ask-failed',
  ask: { can: 'start', state: 'failed', since: at('15:50'), failed: 'time' },
};
const paired: Sketch = {
  ...passed,
  shows: 'The same session on a paired device, which only reads.',
  id: 'paired',
  ask: { can: 'none', because: 'paired' },
};

export const examplePages = {
  passed: example(passed),
  failed: example(failed),
  changedAfter: example(changedAfter),
  talk: example(talk),
  link: example(link),
  questions: example(questions),
  permission: example(permission),
  question: example(question),
  waitsAgain: example(waitsAgain),
  atWork: example(atWork),
  atWorkLater: example(atWorkLater),
  newRequest: example(newRequest),
  spokeLater: example(spokeLater),
  stopped: example(stopped),
  error: example(error),
  silent: example(silent),
  blank: example(blank),
  blind: example(blind),
  whichFailed: example(whichFailed),
  odd: example(odd),
  trial: example(trial),
  noCheck: example(noCheck),
  openCode: example(openCode),
  numbers: example(numbers),
  long: example(long),
  requests: example(requests),
  withheld: example(withheld),
  named: example(named),
  heard: example(heard),
  looking: example(looking),
  askFailed: example(askFailed),
  paired: example(paired),
};
export type ExampleName = keyof typeof examplePages;

/** The line of a session as the list gets it, with its row. */
export function exampleSummary({ page, row }: ExamplePage): SessionSummary {
  return {
    id: page.id,
    provider: page.program,
    providerSessionId: page.id.slice(page.id.indexOf(':') + 1),
    cwd: page.cwd,
    title: page.name ?? page.first ?? row.first,
    titleSource: page.name ? 'provider' : 'prompt',
    model: page.model,
    entrypoint: page.app,
    status: page.state === 'waits' ? 'waiting' : page.state === 'works' ? 'working' : 'idle',
    startedAt: page.from,
    lastEventAt: page.last,
    latestSeq: 0,
    counts: {
      turns: page.requests,
      toolCalls: page.way.steps,
      filesChanged: page.files.sum.files,
      linesAdded: page.files.sum.added,
      linesRemoved: page.files.sum.removed,
      reviewOpen: 0,
      remaining: 0,
    },
    row,
    ...(page.away ? { away: page.away } : {}),
  };
}

/** A session whose record could not be read again after an update: it has no row and no page. */
export const unreadableSummary: SessionSummary = {
  ...exampleSummary(examplePages.blank),
  id: 'claude-code:example-unreadable',
  providerSessionId: 'example-unreadable',
  title: 'Move the search into a worker',
  row: undefined,
  unreadable: true,
};

/** What the search in all sessions answers, for a word that was found and for one that was not. */
export const exampleFound: Record<'some' | 'none', Found> = {
  some: {
    word: 'cent',
    of: 28,
    hits: [
      {
        id: 'claude-code:example-numbers',
        in: 'request',
        text: 'Keep all prices in whole cents instead of floats.',
        title: 'Keep all prices in whole cents instead of floats.',
        project: 'parcel',
        last: at('23 11:44'),
      },
      {
        id: 'claude-code:example-talk',
        in: 'answer',
        text: 'I would round half cents to the even cent.',
        title: 'Explain how half cents are rounded.',
        project: 'ledger',
        last: at('23 17:04'),
      },
    ],
    next: 'claude-code:example-talk',
    part: 1,
    waiting: 12,
  },
  none: { word: 'dollar', of: 28, hits: [], part: 0, waiting: 0 },
};
