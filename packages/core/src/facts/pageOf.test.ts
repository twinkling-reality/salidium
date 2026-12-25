import type { SessionPage, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { type Around, bytesOf, pageOf, spokeIn, wayOf, wordsOf } from './pageOf.ts';
import { rowOf } from './rowOf.ts';
import { wordsIn } from './words.ts';

// Short lists of events, and the page that each one gives. The first event is at 10:30:05.

const say = wordsIn('UTC');
const NOW = Date.parse('2026-08-16T12:00:00.000Z');
type Tell = (b: EventBuilder) => Array<StoredEvent | StoredEvent[]>;

function told(tell: Tell, around: Around = {}, now = NOW) {
  const b = new EventBuilder();
  const events = [b.sessionStarted('/repo/app'), ...tell(b)].flat();
  const state = createInitialState({
    sessionId: b.sessionId,
    provider: 'claude-code',
    providerSessionId: 'test-session',
    cwd: '/repo/app',
  });
  for (const event of events) applyEvent(state, event);
  const page = pageOf(state, now, around);
  return { state, events, page, row: rowOf(page) };
}
const pageFrom = (tell: Tell, around?: Around, now?: number): SessionPage =>
  told(tell, around, now).page;

const PASSED = ' Test Files  2 passed (2)\n      Tests  11 passed (11)\n';
const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';
const JUST_NOW = Date.parse('2026-08-16T10:31:00.000Z');

describe('a finished request', () => {
  const { page, row } = told((b) => [
    b.turnStarted('Add a limit to the upload. It should be 10 MB.'),
    b.edit('e1', '/repo/app/src/upload.ts', 3, 1),
    b.command('c1', 'npx vitest run', PASSED, { exitCode: 0, description: 'Run the tests' }),
    b.turnEnded('The upload stops at 10 MB. All 11 tests pass.'),
  ]);

  it('has its words, its answer and its state', () => {
    expect(page).toMatchObject({
      state: 'answered',
      requests: 1,
      first: 'Add a limit to the upload.',
      project: 'app',
      cwd: '/repo/app',
      program: 'claude-code',
      way: { steps: 2 },
    });
    expect(page.name).toBeUndefined();
    expect(page.turns).toMatchObject([
      {
        n: 1,
        asked: { text: 'Add a limit to the upload. It should be 10 MB.' },
        answer: { text: 'The upload stops at 10 MB. All 11 tests pass.' },
        later: [],
        did: { steps: 2, more: 0, files: { files: 1, added: 3, removed: 1 } },
      },
    ]);
    expect(page.turns[0]?.end).toBeUndefined();
  });

  it('has the last run with its numbers, and nothing after it', () => {
    expect(page.facts).toMatchObject({
      known: 'runs',
      more: 0,
      runs: [
        {
          command: 'npx vitest run',
          end: 'passed',
          counts: { passed: 11 },
          step: 'c1',
          after: 0,
          late: 0,
        },
      ],
      after: [{ changed: [], perhaps: [], wrote: [], others: [], pauses: 0 }],
    });
    // Whether nothing at all changed later is not known yet, so it is not said.
    expect(page.facts.after.map(say.held)).toEqual([undefined]);
  });

  it('lists the changed file with its lines, and the row is made out of the page', () => {
    expect(page.files.list).toMatchObject([
      { path: 'src/upload.ts', kind: 'code', added: 3, removed: 1, changes: 1, step: 'e1' },
    ]);
    expect(page.files.list[0]?.hunks).toHaveLength(1);
    expect(row).toMatchObject({ state: 'answered', known: 'runs', more: 0 });
    expect(row.run).toMatchObject({ end: 'passed', counts: { passed: 11 } });
    expect(row.late).toBeUndefined();
  });
});

describe('the last run of each check', () => {
  it('is the last one, and an earlier failure of the same check is gone', () => {
    const { runs } = pageFrom((b) => [
      b.turnStarted('Fix it'),
      b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      b.command('c2', 'npx vitest run', PASSED, { exitCode: 0 }),
    ]).facts;
    expect(runs).toMatchObject([{ end: 'passed', step: 'c2' }]);
  });

  it('puts what failed first, with its numbers and what was printed', () => {
    const { runs } = pageFrom((b) => [
      b.turnStarted('Check it'),
      b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
      b.command('c2', 'npx tsc --noEmit', '', { exitCode: 0 }),
    ]).facts;
    expect(runs).toMatchObject([
      { end: 'failed', counts: { passed: 9, failed: 2 }, step: 'c1' },
      { end: 'passed', step: 'c2' },
    ]);
    expect(runs[0]?.printed?.text).toContain('2 failed');
  });

  it('keeps a known result when a later try has none, and says so beside it', () => {
    const { page, row } = told((b) => [
      b.turnStarted('Check it'),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.toolCalled('c2', 'Bash', { kind: 'command', command: 'npx vitest run' }),
      b.toolCompleted('c2', 'Bash', {
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt: '',
        outputChars: 0,
        truncated: false,
        timedOut: true,
      }),
    ]);
    expect(page.facts.runs).toMatchObject([
      { end: 'passed', step: 'c1', again: { times: 1, why: 'timeout' } },
    ]);
    expect(row.run?.end).toBe('passed');
  });

  it('blames none of several checks when nobody knows which one failed', () => {
    const { page, row } = told((b) => [
      b.turnStarted('Check it'),
      b.command('c1', 'npm run lint && npm run typecheck && npm test', '', { exitCode: 1 }),
      b.turnEnded('Something fails.'),
    ]);
    const [run] = page.facts.runs;
    expect(run).toMatchObject({ end: 'failed', among: ['npm run typecheck', 'npm test'] });
    expect(say.fact(row, page.last ?? '')).toBe(run && say.among(run));
  });

  it('tells a check that did not start from one whose command lacked a program', () => {
    const runs = (command: string, output: string) =>
      pageFrom((b) => [
        b.turnStarted('Check it'),
        b.command('c1', command, output, { exitCode: 127 }),
      ]).facts.runs;
    expect(runs('npx vitest run', 'sh: vitest: command not found')).toMatchObject([
      { end: 'unknown', why: 'absent' },
    ]);
    expect(
      runs('npm run build && npx vitest run', 'sh: esbuild: command not found').map(
        ({ why }) => why,
      ),
    ).toContain('missing');
  });
});

describe('after the last run', () => {
  const tell: Tell = (b) => [
    b.turnStarted('Change the tax'),
    b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
    b.edit('e1', '/repo/app/src/tax.ts', 1, 1),
    b.edit('e2', '/repo/app/README.md', 2, 0),
    b.turnEnded('Done.'),
  ];

  it('names what changed, code apart from texts, at the run and at the file', () => {
    const { page, row } = told(tell);
    const [run] = page.facts.runs;
    expect(page.facts.after[run?.after ?? -1]?.changed).toMatchObject([
      { path: 'README.md', kind: 'text' },
      { path: 'src/tax.ts', kind: 'code' },
    ]);
    expect(page.files.list.map((file) => file.late)).toEqual([run?.check, run?.check]);
    expect(row.late).toMatchObject({
      names: [
        { name: 'tax.ts', kind: 'code' },
        { name: 'README.md', kind: 'text' },
      ],
      more: 0,
    });
  });

  it('takes in what the daemon knows of other sessions and of pauses', () => {
    const others = [
      { path: 'src/tax.ts', at: '2026-08-16T11:00:00.000Z', session: 'x', tree: 'same' as const },
      { path: 'src/old.ts', at: '2026-08-16T10:00:00.000Z', session: 'x', tree: 'same' as const },
    ];
    const pauses = [{ from: '2026-08-16T10:40:00.000Z', to: '2026-08-16T10:50:00.000Z' }];
    const { facts } = pageFrom(tell, { others, pauses });
    expect(facts.after).toMatchObject([{ others: [{ path: 'src/tax.ts' }], pauses: 1 }]);
    expect(facts.pauses).toEqual(pauses);
    expect(facts.others).toEqual([]);
    const without = pageFrom(
      (b) => [b.turnStarted('x'), b.edit('e1', '/repo/app/src/tax.ts', 1, 1)],
      { others },
    );
    expect(without.facts.others.map((one) => one.path)).toEqual(['src/tax.ts']);
  });

  it('calls a file that only a command names perhaps changed, never unchanged', () => {
    const page = pageFrom((b) => [
      b.turnStarted('Change the tax'),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.command('c2', 'node scripts/export.js > out/tax.csv', '', { exitCode: 0 }),
    ]);
    const [after] = page.facts.after;
    expect([...(after?.perhaps ?? []), ...(after?.wrote ?? []).map((one) => one.what)]).not.toEqual(
      [],
    );
    expect(page.files.sum.files).toBe(0);
    expect(page.files.sum.perhaps + page.files.wrote.length).toBeGreaterThan(0);
  });
});

describe('the state of a session', () => {
  it('is at work while its last entry is young, and then without an answer', () => {
    const tell: Tell = (b) => [
      b.turnStarted('Look at it'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npx vitest run' }),
    ];
    const young = pageFrom(tell, {}, JUST_NOW);
    expect([young.state, young.turns[0]?.end]).toEqual(['works', undefined]);
    expect(young.facts).toMatchObject({ known: 'runs', runs: [], started: [{ step: 'c1' }] });
    const old = pageFrom(tell);
    expect([old.state, old.turns[0]?.end?.how]).toEqual(['ended', 'silent']);
  });

  it('waits for a permission, with the words of the request', () => {
    const page = pageFrom(
      (b) => [b.turnStarted('Clean up'), b.permission('Bash', 'rm -r build')],
      {},
      JUST_NOW,
    );
    expect(page).toMatchObject({ state: 'waits', waits: { for: 'permission' } });
    expect(page.waits?.words).toContain('rm -r build');
    expect(page.ask).toEqual({ can: 'none' });
  });

  it('was stopped, or ended with an error that is quoted', () => {
    const end = (outcome: 'interrupted' | 'failed', error?: string) =>
      pageFrom((b) => [b.turnStarted('Go'), b.turnEnded(undefined, outcome, error)]).turns[0]?.end;
    expect(end('interrupted')?.how).toBe('stopped');
    expect(end('failed', 'API Error: 529')).toMatchObject({
      how: 'error',
      error: 'API Error: 529',
    });
  });

  it('is blank when nothing at all is recorded', () => {
    const { page, row } = told(() => []);
    expect(page.facts.known).toBe('nothing');
    expect([page.turns.length, row.state]).toEqual([1, 'blank']);
  });

  it('keeps the answer to an earlier request when a new one is at work', () => {
    const { page, row } = told(
      (b) => [
        b.turnStarted('Name the ports'),
        b.turnEnded('There are three.'),
        b.turnStarted('Sort them'),
      ],
      {},
      JUST_NOW,
    );
    expect(page.turns.map((turn) => turn.answer?.text)).toEqual(['There are three.', undefined]);
    expect(row).toMatchObject({ requests: 2, latest: 'Sort them', state: 'works' });
  });
});

describe('what is known without a run', () => {
  it.each([
    ['no-check', (b: EventBuilder) => b.command('c1', 'ls', 'a.ts', { exitCode: 0 })],
    ['no-command', (b: EventBuilder) => b.edit('e1', '/repo/app/a.ts', 1, 0)],
    ['nothing', () => []],
  ] as const)('%s', (known, step) => {
    const page = pageFrom((b) => [b.turnStarted('Do it'), [...step(b)], b.turnEnded('Done.')]);
    expect([page.facts.known, page.facts.runs]).toEqual([known, []]);
  });
});

describe('words', () => {
  it('have their hole as a number and not as a mark in the text', () => {
    expect(wordsOf('Begin\n… [1200 chars omitted by Salidium] …\nend', 'raw-1')).toEqual({
      text: 'Beginend',
      gap: { at: 5, n: 1200, raw: 'raw-1' },
    });
    expect(wordsOf('Whole')).toEqual({ text: 'Whole' });
  });

  it('of the last four requests are whole, older ones have 150 characters, and 20 are listed', () => {
    const long = 'word '.repeat(100).trim();
    const page = pageFrom((b) =>
      Array.from({ length: 23 }, () => [b.turnStarted(long), b.turnEnded(long)]),
    );
    expect([page.requests, page.turns.length, page.turns[0]?.n]).toEqual([23, 20, 4]);
    expect(page.turns.map((turn) => turn.asked?.text.length)).toEqual([
      ...Array(16).fill(150),
      ...Array(4).fill(499),
    ]);
    expect(page.turns[0]?.asked?.left).toBe(349);
  });
});

describe('the steps of a request', () => {
  const { state, events } = told((b) => [
    b.turnStarted('Add a limit'),
    b.message('I look at the upload first.'),
    b.edit('e1', '/repo/app/src/upload.ts', 3, 1),
    b.command('c1', 'npx vitest run', FAILED, { exitCode: 1, description: 'Run the tests' }),
    b.message('Two tests expect the old text.'),
    b.toolCalled('e2', 'Edit', { kind: 'fileEdit', path: '/repo/app/src/b.ts' }),
    b.toolFailed('e2', 'Edit', 'String to replace not found'),
  ]);

  it('stand in their order, with the words of the agent between them', () => {
    const way = wayOf(state, events, state.turns[0]?.id ?? '');
    expect(way).toMatchObject({
      more: 0,
      entries: [
        { is: 'said', text: 'I look at the upload first.' },
        { is: 'step', id: 'e1', path: 'src/upload.ts', how: 'done', files: 1 },
        {
          is: 'step',
          id: 'c1',
          title: 'Run the tests',
          command: 'npx vitest run',
          how: 'failed',
          exit: 1,
          runs: [{ end: 'failed', counts: { passed: 9, failed: 2 } }],
        },
        { is: 'said', text: 'Two tests expect the old text.' },
        { is: 'step', id: 'e2', how: 'not-applied' },
      ],
    });
    expect(wayOf(state, events, way.turn, 3).entries).toHaveLength(2);
  });

  it('give the last words of an agent that has not answered', () => {
    const spoke = spokeIn(events);
    expect(spoke?.text).toBe('Two tests expect the old text.');
    const id = state.turns[0]?.id ?? '';
    const page = pageOf(state, NOW, { spoke: spoke && new Map([[id, spoke]]) });
    expect(page.turns[0]?.spoke).toEqual(spoke);
  });
});

describe('the size of a page', () => {
  const many = (n: number) => (b: EventBuilder) => [
    b.turnStarted('Change all'),
    ...Array.from({ length: n }, (_, index) => [
      ...b.edit(`e${index}`, `/repo/app/src/part-${index}.ts`, 40, 0),
      ...b.command(`c${index}`, `npx vitest run src/part-${index}.test.ts`, PASSED, {
        exitCode: 0,
      }),
    ]),
    b.turnEnded('Done.'),
  ];

  it('stays under its limit, and what is left out is counted', () => {
    const { page, row } = told(many(400));
    expect(bytesOf(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024);
    expect(page.files.list.length + page.files.more).toBe(400);
    expect(page.facts.runs.length + page.facts.more).toBe(row.more + 1);
    expect(bytesOf(JSON.stringify(row))).toBeLessThan(1_536);
  });

  it('counts the bytes of a text as they are sent', () => {
    for (const text of ['abc', 'Prüfung', '日本語', 'a😀b'])
      expect(bytesOf(text)).toBe(new TextEncoder().encode(text).length);
  });
});
