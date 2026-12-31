import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '@salidium/core/testing/examplePages';
import {
  type Ask,
  type CanonicalEvent,
  CanonicalEventSchema,
  type PageMore,
  type PageWay,
  type SessionPage,
  type SessionRow,
  type SessionSummary,
} from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFrom, type Tell } from '../../../core/src/testing/examplePagesBuilder.ts';
import { exampleEvents } from '../../../core/src/testing/examplePagesEvents.ts';
import { computerStartedAt } from '../computerStart.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { PageRoutes } from '../server/pageRoutes.ts';
import { PageTables } from '../storage/pageTables.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { type AnotherAgent, pauseAfter, SessionPages, storedRow } from './sessionPage.ts';
import { SessionRegistry } from './sessionRegistry.ts';

const NOW = Date.parse(EXAMPLE_NOW);

let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let pages: SessionPages;
const closers: Array<() => void> = [];

function open(readOnly = false, options = {}): { registry: SessionRegistry; pages: SessionPages } {
  const own = new SqliteStore(join(dir, 'test.db'), readOnly ? { readOnly } : {});
  const list = new SessionRegistry(own, { now: () => NOW });
  const made = new SessionPages(list, { now: () => NOW, ...options });
  closers.push(() => {
    made.close();
    list.close();
    own.close();
  });
  return { registry: list, pages: made };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-session-page-'));
  store = new SqliteStore(join(dir, 'test.db'));
  registry = new SessionRegistry(store, { now: () => NOW });
  pages = new SessionPages(registry, { now: () => NOW });
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
  pages.close();
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let count = 0;
const event = (sessionId: string, ts: string, more: object): CanonicalEvent =>
  CanonicalEventSchema.parse({
    id: `e${count++}`,
    sessionId,
    ts,
    tsSource: 'provider',
    source: { provider: sessionId.split(':')[0], channel: 'transcript' },
    ...more,
  });

const minute = (n: number) => new Date(NOW - 120 * 60_000 + n * 60_000).toISOString();

const starts = (id: string, at: number, cwd: string, more = {}) =>
  event(id, minute(at), { kind: 'session.started', cwd, ...more });
const asks = (id: string, at: number, turnId: string, prompt = 'Go on') =>
  event(id, minute(at), { kind: 'turn.started', turnId, prompt });
const ends = (id: string, at: number, turnId: string, lastMessage = 'Done.') =>
  event(id, minute(at), { kind: 'turn.ended', turnId, outcome: 'completed', lastMessage });
const says = (id: string, at: number, turnId: string, text: string) =>
  event(id, minute(at), { kind: 'agent.message', turnId, text });
function runs(
  id: string,
  at: number,
  turnId: string,
  callId: string,
  output = 'ok',
  more = {},
  command = 'npm test',
) {
  return [
    event(id, minute(at), {
      kind: 'tool.called',
      turnId,
      callId,
      toolName: 'Bash',
      title: 'Run the tests',
      input: { kind: 'command', command },
      ...more,
    }),
    event(id, minute(at), {
      kind: 'tool.completed',
      turnId,
      callId,
      toolName: 'Bash',
      isError: false,
      result: {
        kind: 'command',
        exit: { code: 0, observation: 'explicit' },
        outputExcerpt: output,
        truncated: false,
        outputChars: output.length,
      },
      ...more,
    }),
  ];
}
function edits(id: string, at: number, turnId: string, callId: string, path: string) {
  return [
    event(id, minute(at), {
      kind: 'tool.called',
      turnId,
      callId,
      toolName: 'Edit',
      title: `Edit ${path}`,
      input: { kind: 'fileEdit', path },
    }),
    event(id, minute(at), {
      kind: 'tool.completed',
      turnId,
      callId,
      toolName: 'Edit',
      isError: false,
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path,
            change: 'update',
            linesAdded: 1,
            linesRemoved: 1,
            applied: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                lines: ['-const a = 1;', '+const a = 2;'],
              },
            ],
          },
        ],
      },
    }),
  ];
}

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('nothing came');
  return value;
};

/** What only the judges to come can say, and what this test does not play. */
function comparable(page: SessionPage): SessionPage {
  const { facts } = page;
  return {
    ...page,
    version: '',
    ask: { can: 'none' },
    written: page.written.state === 'ready' ? page.written : { state: 'none' },
    facts: {
      ...facts,
      uncompared: undefined,
      apart: [],
      others: [],
      after: facts.after.map(({ held: _, ...after }) => ({ ...after, others: [] })),
      runs: facts.runs.map(({ failed: _, ...run }) => run),
    },
  } as SessionPage;
}
const { trial: _, ...examples } = examplePages;
const names = Object.keys(examples) as ExampleName[];

function play(name: ExampleName): string {
  const { page } = examplePages[name];
  registry.pausedIntervals = page.facts.pauses;
  registry.ingest(
    page.id,
    exampleEvents(name).map(({ seq: _, ...one }) => one as CanonicalEvent),
  );
  registry.flushAll();
  for (const { id, heard } of page.turns)
    if (heard) registry.pages.writeAnswer(page.id, { ...heard, turnId: id, rules: 1 });
  if (page.away) registry.pages.putAway(page.id, page.away, page.last);
  return page.id;
}

/** Another agent that never begins, and that opens no file with this name. */
const agent = (ask: Ask = { can: 'start' }): AnotherAgent => ({
  ask: () => ask,
  start: async () => undefined,
  stop: () => {},
  isClosed: (path) => /(?:^|\/)(?:\.env|credentials)(?:\/|$)/.test(path),
});

describe('the page of a session', () => {
  it.each(names)('says what the example says, from memory and from the store: %s', (name) => {
    const id = play(name);
    pages.another = agent();
    const page = must(pages.page(id));
    expect(comparable(page)).toEqual(comparable(examplePages[name].page));
    for (const [index, turn] of page.turns.entries())
      expect(pages.steps(id, { turn: turn.id })).toEqual(examplePages[name].ways[index]);

    // A program that only opens the store, while the daemon still has the session in memory.
    const other = open(true);
    other.registry.pausedIntervals = registry.pausedIntervals;
    other.pages.another = agent();
    expect(other.pages.page(id)).toEqual(page);
  });

  const bash = (command: string) => ({ kind: 'command', command }) as const;
  const hook = { provider: 'claude-code', channel: 'hook' } as const;
  const writes =
    (path: string): Tell =>
    (b) => [
      b.toolCalled('w1', 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted('w1', 'Write', {
        kind: 'fileChanges',
        changes: [{ path, change: 'add', linesAdded: 5, linesRemoved: 0, applied: true }],
      }),
    ];
  const SECOND = 1_000;
  const DAY = 24 * 60 * 60 * SECOND;
  /** What happens, how long after it somebody looks, and what is then on the page and in the row. */
  const said: Record<string, { tell: Tell; after?: number; page?: object; row?: object }> = {
    'the command that runs now': {
      tell: (b) => [
        b.turnStarted('Measure it'),
        { ...b.toolCalled('c1', 'Bash', bash('npm run bench')), source: hook },
      ],
      page: { state: 'works', now: { command: 'npm run bench', since: expect.any(String) } },
    },
    'a check that is only called': {
      tell: (b) => [b.turnStarted('Test it'), b.toolCalled('c1', 'Bash', bash('npx vitest run'))],
      page: { facts: { started: [{ called: true }] } },
      row: { started: { called: true } },
    },
    'the program that was closed': {
      tell: (b) => [b.turnStarted('Go'), b.turnEnded('Done.'), b.sessionEnded()],
      page: { closed: expect.any(String) },
    },
    'the kind of a subagent': {
      tell: (b) => [
        b.turnStarted('Look for it'),
        b.raw({ id: 'h1', kind: 'subagent.started', subagentId: 'h1', agentType: 'Explore' }),
      ],
    },
    'a new file that a command may have taken away': {
      tell: (b) => [
        b.turnStarted('Try it'),
        ...b.command('t1', 'npx vitest run', 'Tests  2 passed (2)', { exitCode: 0 }),
        ...writes('/repo/app/src/new.ts')(b),
        ...b.command('g1', 'git clean -fd', '', { exitCode: 0 }),
        b.turnEnded('Done.'),
      ],
      page: { files: { sum: { lost: 1 }, list: [{ path: 'src/new.ts', lost: true }] } },
      row: { late: { lost: 'all' } },
    },
    'a file of the program of the agent': {
      tell: (b) => [
        b.turnStarted('Plan it'),
        ...writes('/Users/me/.claude/plans/later.md')(b),
        b.turnEnded('It is planned.'),
      ],
      row: { own: [{ program: 'claude-code', files: 1 }] },
    },
    'a permission that nobody gave': {
      tell: (b) => [
        b.turnStarted('Test it'),
        b.toolCalled('c1', 'Bash', bash('npx vitest run'), 'Run the tests'),
        b.permission('Bash', 'Run the tests'),
      ],
      after: 3 * DAY + 1,
      page: { state: 'ended', facts: { known: 'unanswered' } },
      row: { state: 'ended', waits: { for: 'permission' } },
    },
  };

  it.each(Object.entries(said))(
    'says out of the store what it says while the session is open: %s',
    (_what, { tell, after = 30 * SECOND, page: onPage = {}, row: inRow = {} }) => {
      const { events, state } = sessionFrom(tell);
      const id = state.sessionId;
      const options = {
        now: () => Date.parse(state.lastEventAt ?? '') + after,
        computerStartedAt: 0,
      };
      const live = open(false, options);
      // Somebody looks from the beginning on, so each entry is added to what was told before.
      for (const { seq: _, ...one } of events) {
        live.registry.ingest(id, [one as CanonicalEvent]);
        live.pages.page(id);
      }
      const page = must(live.pages.page(id));
      expect(page).toMatchObject(onPage);
      const row = storedRow(page, must(live.registry.readSession(id)).state.latestSeq);
      expect(JSON.parse(row.json)).toMatchObject(inRow);
      const way = live.pages.steps(id, { turn: 'p1' });
      live.registry.flushAll();

      const stored = open(true, options);
      expect(stored.pages.page(id)).toEqual(page);
      expect(stored.pages.steps(id, { turn: 'p1' })).toEqual(way);
      const renewed = open(false, options);
      renewed.pages.renewRow(must(renewed.registry.readSession(id, { keep: false })).state);
      expect(renewed.registry.pages.row(id)).toEqual(row);
    },
  );
});

const A = 'claude-code:a';
const HOME = '/made-up/shop';

describe('a question that is kept open', () => {
  /** A clock that only moves when somebody waits for it. */
  function timed() {
    const pauses: number[] = [];
    let time = 0;
    let during = () => {};
    const made = new SessionPages(registry, {
      now: () => NOW,
      clock: () => time,
      wait: async (ms) => {
        pauses.push(ms);
        during();
        time += ms;
      },
    });
    closers.push(() => made.close());
    return { made, pauses, meanwhile: (work: () => void) => (during = work) };
  }

  beforeEach(() => {
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1', 'Show the price'),
      ...runs(A, 2, 't1', 'c1'),
    ]);
  });

  it('answers with the page, and then with nothing until something changes', async () => {
    const { made, pauses } = timed();
    const first = must(await made.answer(A, undefined));
    expect(first).toMatchObject({ id: A, state: 'ended' });
    expect(await made.answer(A, (first as SessionPage).version)).toBe('same');
    expect(await made.answer(A, 'another')).toEqual(first);
    expect(pauses).toEqual([]);
  });

  it('waits for the end of the pause and never misses the end of a request', async () => {
    const { made, pauses, meanwhile } = timed();
    const { version } = (await made.answer(A, undefined)) as SessionPage;
    registry.ingest(A, [says(A, 3, 't1', 'Almost there.')]);
    // The end comes while the question about the entry before it is still open.
    meanwhile(() => {
      if (pauses.length === 1) registry.ingest(A, [ends(A, 4, 't1', 'The price is shown.')]);
    });
    const next = (await made.answer(A, version)) as SessionPage;
    expect(pauses).toEqual([1_000]);
    expect(next.turns[0]?.answer?.text).toBe('The price is shown.');
    expect(await made.answer(A, next.version)).toBe('same');
  });

  it('gives somebody who has nothing yet the last page at once, and then the new one', async () => {
    const { made, pauses } = timed();
    const first = (await made.answer(A, undefined)) as SessionPage;
    registry.ingest(A, [ends(A, 4, 't1', 'The price is shown.')]);
    expect(await made.answer(A, undefined)).toEqual(first);
    expect(pauses).toEqual([]);
    const next = (await made.answer(A, first.version)) as SessionPage;
    expect(pauses).toEqual([1_000]);
    expect(next.turns[0]?.answer?.text).toBe('The price is shown.');
    // Read again, its texts can have been cleaned since. Then nobody gets the old ones.
    registry.release(A);
    expect(((await made.answer(A, undefined)) as SessionPage).turns).toEqual(next.turns);
    expect(pauses).toEqual([1_000, 1_000]);
  });

  it('ends with its reader', async () => {
    const waiting = new SessionPages(registry, { now: () => NOW, clock: () => 0 });
    closers.push(() => waiting.close());
    const { version } = (await waiting.answer(A, undefined)) as SessionPage;
    registry.ingest(A, [says(A, 3, 't1', 'Almost there.')]);
    const reader = new AbortController();
    const answer = waiting.answer(A, version, reader.signal);
    reader.abort();
    expect(await answer).toBeUndefined();
  });

  it('pauses for 20 times the last cost, between 1 and 5 seconds', () => {
    expect([1, 50, 100, 5_000].map(pauseAfter)).toEqual([1_000, 1_000, 2_000, 5_000]);
  });

  it('has a new version for all that changes without an entry', async () => {
    let before = must(pages.page(A)).version;
    const changes = (work: () => void) => {
      work();
      const { version } = must(pages.page(A));
      expect(version).not.toBe(before);
      before = version;
    };
    changes(() => registry.ingest(A, [ends(A, 4, 't1')]));
    registry.flush(A);
    changes(() => registry.pages.putAway(A, minute(5), minute(4)));
    changes(() => registry.pages.restore(A));
    changes(() => registry.setExplainerCadence('turn'));
    changes(() => {
      registry.pausedIntervals = [{ from: minute(5), to: minute(6) }];
    });
    changes(() => {
      const answer = {
        turnId: 't1',
        seq: 4,
        at: minute(9),
        seconds: 3,
        program: 'claude',
        text: 'All is done.',
        rules: 1,
      };
      registry.pages.writeAnswer(A, answer);
    });
    changes(() => {
      pages.another = agent({ can: 'start', state: 'looking', since: minute(9) });
    });
  });
});

describe('the question for another agent', () => {
  const own = (id: string) => join(dir, 'projects', `${id}.jsonl`);
  const answered = [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')];

  it('can be copied from every page with an answer, and names the file while it is there', () => {
    mkdirSync(join(dir, 'projects'));
    // The file of a subagent is no conversation with the person.
    registry.ingest(A, answered);
    registry.flushAll();
    for (const name of ['sub-1', 'a']) {
      writeFileSync(own(name), '');
      store.upsertSource({
        path: own(name),
        sessionId: A,
        provider: 'claude-code',
        byteOffset: 0,
        lineNo: 0,
      });
    }
    expect(must(pages.page(A)).ask).toEqual({ can: 'copy', file: own('a') });
    registry.ingest(A, [asks(A, 3, 't2')]);
    expect(must(pages.page(A)).ask).toEqual({ can: 'none' });
    registry.ingest(A, [ends(A, 4, 't2')]);
    rmSync(own('a'));
    expect(must(pages.page(A)).ask).toEqual({ can: 'copy' });
  });

  it('renews the row for an answer, which brings no entry', async () => {
    registry.ingest(A, answered);
    registry.flushAll();
    pages.follow();
    const row = () => registry.pages.row(A)?.json;
    pages.renewRowLater(A);
    await vi.waitFor(() => expect(row()).toBeDefined());
    const heard = { at: minute(9), seconds: 3, program: 'Claude Code', text: 'One thing is open.' };
    registry.pages.writeAnswer(A, { ...heard, turnId: 't1', seq: 2, rules: 1 });
    expect(row()).not.toContain('One thing is open.');
    pages.renewRowLater(A);
    await vi.waitFor(() => expect(row()).toContain('One thing is open.'), { timeout: 10_000 });
    pages.renewRowLater('claude-code:nobody');
  });
});

describe('what stands beside the entries', () => {
  it('knows that the session was on another branch before, also out of the store', () => {
    const on = (at: number, gitBranch: string) =>
      event(A, minute(at), { kind: 'session.updated', gitBranch });
    registry.ingest(A, [
      ...[starts(A, 0, HOME, { gitBranch: 'main' }), asks(A, 1, 't1')],
      ...[...runs(A, 2, 't1', 'c1'), on(3, 'later'), ends(A, 4, 't1')],
    ]);
    expect(must(pages.page(A))).toMatchObject({ branch: 'later', switched: true });
    registry.flushAll();
    expect(must(open(true).pages.page(A))).toMatchObject({ branch: 'later', switched: true });
  });

  it('counts the changed files in the project that another agent cannot open', () => {
    const paths = [
      `${HOME}/src/mail.ts`,
      `${HOME}/web/.env`,
      `${HOME}/src/credentials/index.ts`,
      // Outside of the project, which is said on its own.
      '/made-up/elsewhere/.env',
    ];
    registry.ingest(A, [
      starts(A, 0, `${HOME}/web`),
      event(A, minute(0), { kind: 'git.snapshot', repoRoot: HOME }),
      asks(A, 1, 't1'),
      ...paths.flatMap((path, n) => edits(A, 2 + n, 't1', `e${n}`, path)),
      ends(A, 9, 't1'),
    ]);
    // Without one nobody has to know.
    expect(must(pages.page(A)).files).not.toHaveProperty('closed');
    pages.close();
    pages = new SessionPages(registry, { now: () => NOW });
    pages.another = agent();
    expect(must(pages.page(A)).files).toMatchObject({ closed: 2, outside: { files: 1 } });
  });

  it('names only the pauses in which the session could go on', () => {
    registry.ingest(A, [starts(A, 10, HOME), asks(A, 11, 't1'), ends(A, 20, 't1')]);
    const pause = (from: number, to: number) => ({ from: minute(from), to: minute(to) });
    registry.pausedIntervals = [
      pause(1, 5),
      pause(8, 10.5),
      pause(12, 13),
      pause(30, 90),
      pause(36, 99),
    ];
    expect(must(pages.page(A)).facts.pauses).toEqual([
      pause(8, 10.5),
      pause(12, 13),
      pause(30, 90),
    ]);
  });

  it('says how it stands with the explanation', () => {
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
    expect(must(pages.page(A)).written).toEqual({ state: 'off' });
    // The session keeps that it was off when it ended. Then the person turns it on.
    registry.release(A);
    expect(must(pages.page(A)).written).toEqual({ state: 'off' });
    registry.setExplainerCadence('turn');
    expect(must(pages.page(A)).written).toEqual({ state: 'none' });
  });

  it('believes what is stored of an explanation only as far as it can still be so', () => {
    // A session whose explanation is due stays in memory.
    registry.setExplainerCadence('off');
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
    registry.release(A);
    const stored = must(store.getSession(A));
    const written = (explanationStatus: SessionSummary['explanationStatus']) => {
      store.upsertSession({ ...stored, explanationStatus });
      return must(pages.page(A)).written.state;
    };
    registry.setExplainerCadence('turn');
    expect(written(undefined)).toBe('none');
    expect(written('failed')).toBe('failed');
    // Salidium ended while it was being written.
    expect(written('generating')).toBe('failed');
    const summary = { ...stored, explanationStatus: 'generating' as const };
    const { state } = must(registry.readSession(A));
    const inMemory = vi.spyOn(registry, 'readSession').mockReturnValue({ state, summary });
    expect(must(pages.page(A)).written.state).toBe('writing');
    inMemory.mockRestore();
    registry.setExplainerCadence('off');
    for (const status of ['generating', 'failed', undefined] as const)
      expect(written(status)).toBe('off');
  });

  it('keeps no page and no words from a moment in which the disk was full', () => {
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1')]);
    registry.flush(A);
    pages.page(A);
    const full = vi.spyOn(store, 'insertEvents').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    registry.ingest(A, [
      ends(A, 2, 't1', 'The new table is there. Shall I delete the old one?'),
      ends(A, 3, 't1', 'The background command has ended.'),
    ]);
    pages.page(A);
    full.mockRestore();
    registry.flush(A);
    const [turn] = must(pages.page(A)).turns;
    expect(turn?.answer?.text).toBe('The new table is there. Shall I delete the old one?');
    expect(turn?.later.map(({ text }) => text)).toEqual(['The background command has ended.']);
    expect(pages.page(A)).toEqual(open(true).pages.page(A));
  });

  it('stores no row without the last words when the store was held for a moment', () => {
    const locked = () => {
      throw Object.assign(new Error('database is locked'), { errcode: 5 });
    };
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1')]);
    registry.flush(A);
    const held = vi.spyOn(store, 'insertEvents').mockImplementation(locked);
    registry.ingest(A, [
      ends(A, 2, 't1', 'The new table is there. Shall I delete the old one?'),
      ends(A, 3, 't1', 'The background command has ended.'),
    ]);
    held.mockRestore();
    vi.spyOn(store, 'insertEvents').mockImplementationOnce(locked);
    pages.renewRow(must(registry.peek(A)).state);
    const { seq, json } = must(store.pages.row(A));
    expect(seq).toBe(store.latestSeq(A));
    expect((JSON.parse(json) as SessionRow).questions?.list).toEqual([
      'Shall I delete the old one?',
    ]);
  });

  it('brings a session back from the archive with its next entry', () => {
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
    registry.flush(A);
    registry.pages.putAway(A, minute(3), minute(2));
    expect(must(pages.page(A)).away).toBe(minute(3));
    registry.ingest(A, [asks(A, 5, 't2')]);
    expect(must(pages.page(A)).away).toBeUndefined();
  });
});

describe('other sessions of the same project', () => {
  const mail = `${HOME}/src/mail.ts`;
  const other = (n: number) => `claude-code:other-${n}`;
  function changesIn(id: string, at: number, cwd: string, path: string, more = {}): void {
    registry.ingest(id, [
      starts(id, 0, cwd, more),
      asks(id, 1, 'x1'),
      ...edits(id, at, 'x1', `${id}:edit`, path),
      ends(id, at, 'x1'),
    ]);
    // Only the store holds it now, as most sessions.
    registry.release(id);
  }
  beforeEach(() => {
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1'),
      ...edits(A, 2, 't1', 'mine', mail),
      ...runs(A, 30, 't1', 'c1'),
      ends(A, 31, 't1'),
    ]);
  });

  it('counts one that was not read yet, reads it, and asks the page to come again', async () => {
    changesIn(other(1), 40, HOME, mail);
    registry.ingest(other(1), [
      event(other(1), minute(41), { kind: 'session.updated', title: 'Mails' }),
    ]);
    registry.release(other(1));
    changesIn(other(2), 20, HOME, mail);
    changesIn(other(3), 50, '/made-up/elsewhere', '/made-up/elsewhere/src/mail.ts');
    const announced: string[] = [];
    registry.subscribeAnnouncements(({ id }) => announced.push(id));

    const first = must(pages.page(A));
    expect(first.facts.uncompared).toBe(1);
    expect(first.facts.after[0]?.others).toEqual([]);
    await pages.settled();
    expect(announced).toEqual([A]);
    const page = must(pages.page(A));
    expect(page.version).not.toBe(first.version);
    expect(page.facts.uncompared).toBeUndefined();
    expect(page.facts.after[0]?.others).toEqual([
      { path: 'src/mail.ts', at: minute(40), session: other(1), name: 'Mails', tree: 'same' },
    ]);
    // Nothing is read again, and no page asks in a circle.
    await pages.settled();
    expect(announced).toEqual([A]);

    // A program that only opens the store gets the same after it has read the others.
    registry.flushAll();
    const program = open(true);
    program.pages.page(A);
    await program.pages.settled();
    expect(program.pages.page(A)).toEqual(page);
  });

  it('shows no secret in the name of one that was stored before a rule knew it', async () => {
    changesIn(other(1), 40, HOME, mail);
    registry.flushAll();
    const title = 'Deploy with DB_PASSWORD=plum-harbor-41';
    store.upsertSession({ ...must(store.getSession(other(1))), title, titleSource: 'provider' });
    pages.page(A);
    await pages.settled();
    const [first] = must(must(pages.page(A)).facts.after[0]).others;
    expect(first?.name).toMatch(/^Deploy with DB_PASSWORD=./);
    expect(first?.name).not.toContain('plum-harbor');
  });

  it('counts them however many newer sessions other projects have', async () => {
    for (let n = 1; n <= 45; n += 1) changesIn(other(n), 40, HOME, mail);
    registry.flushAll();
    store.transaction(() => {
      const like = must(store.getSession(other(1)));
      for (let n = 0; n < 600; n += 1)
        store.upsertSession({
          ...like,
          id: `claude-code:far-${n}`,
          cwd: '/made-up/elsewhere',
          repoRoot: undefined,
          worktree: undefined,
          lastEventAt: minute(60),
        });
    });
    const late = open(true);
    late.pages.page(A);
    await late.pages.settled();
    const { after, uncompared } = must(late.pages.page(A)).facts;
    expect([after[0]?.otherSum?.sessions, uncompared]).toEqual([40, 5]);
  });

  it('looks behind the last run of a check in each folder', async () => {
    // The same check ran in one folder before the other session worked, and in another one after.
    registry.ingest(A, [
      asks(A, 32, 't2'),
      ...runs(A, 50, 't2', 'c2', 'ok', {}, 'cd web && npm test'),
    ]);
    changesIn(other(1), 40, HOME, mail);
    pages.page(A);
    await pages.settled();
    const { facts } = must(pages.page(A));
    const others = facts.runs.map(({ at, after }) => [at, facts.after[after]?.others.length]);
    expect(Object.fromEntries(others)).toEqual({ [minute(30)]: 1, [minute(50)]: 0 });
  });

  it('looks at once at one that is at work, and sends no page back to ask for it', async () => {
    const announced: string[] = [];
    registry.subscribeAnnouncements(({ id }) => announced.push(id));
    const id = other(1);
    registry.ingest(id, [starts(id, 0, HOME), asks(id, 1, 'x1')]);
    let { version } = must(pages.page(A));
    for (const [at, path] of [
      [40, 'src/mail.ts'],
      [41, 'src/date.ts'],
    ] as const) {
      registry.ingest(id, edits(id, at, 'x1', path, `${HOME}/${path}`));
      const { summary } = must(registry.readSession(id));
      registry.announce(id);
      expect(summary.lastEventAt).toBe(minute(at));
      const page = must(pages.page(A));
      expect(page.facts.after[0]?.others.at(-1)).toMatchObject({ path, at: minute(at) });
      expect(page.version).not.toBe(version);
      ({ version } = page);
    }
    await pages.settled();
    expect(announced).toEqual([id, id]);
  });

  it('gives a name only when the session was given one, and finds its file in another tree', async () => {
    const root = `${HOME}/.claude/worktrees/mails`;
    const path = `${root}/src/mail.ts`;
    changesIn(other(1), 40, root, path);
    changesIn(other(2), 41, HOME, '/made-up/elsewhere/src/mail.ts');
    const located = (id: string, file: string, repository: object) =>
      registry.ingest(id, [
        event(id, minute(41), { kind: 'file.located', files: [{ path: file, repository }] }),
      ]) && registry.release(id);
    located(other(1), path, { root, path: 'src/mail.ts', mainRoot: HOME });
    // A file of another project says nothing about this one.
    located(other(2), '/made-up/elsewhere/src/mail.ts', {
      root: '/made-up/elsewhere',
      path: 'src/mail.ts',
    });
    pages.page(A);
    await pages.settled();
    const { after, uncompared } = must(pages.page(A)).facts;
    expect(uncompared).toBeUndefined();
    expect(after[0]?.others).toEqual([
      { path: 'src/mail.ts', at: minute(40), session: other(1), tree: 'other' },
    ]);
  });

  it('takes no change for one of another session that was refused or failed there', async () => {
    registry.ingest(other(1), [starts(other(1), 0, HOME), asks(other(1), 1, 'x1')]);
    // It changed the file before the check of this session, and tried it again after it.
    registry.ingest(other(1), edits(other(1), 5, 'x1', 'done', mail));
    const tried = edits(other(1), 40, 'x1', 'refused', mail).map((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'fileChanges'
        ? {
            ...{ ...e, isError: true },
            result: {
              ...e.result,
              changes: e.result.changes.map((change) => ({ ...change, applied: false })),
            },
          }
        : e,
    );
    registry.ingest(other(1), tried);
    registry.announce(other(1));
    pages.page(A);
    await pages.settled();
    expect(must(pages.page(A)).facts.after[0]?.others).toEqual([]);
  });

  it('compares in the project also after a helper changed something in a folder of its own', async () => {
    const root = `${HOME}/.claude/worktrees/helper`;
    const path = `${root}/src/date.ts`;
    registry.ingest(A, [
      ...edits(A, 3, 't1', 'helped', path),
      event(A, minute(3), {
        kind: 'file.located',
        files: [{ path, repository: { root, path: 'src/date.ts', mainRoot: HOME } }],
      }),
    ]);
    expect(must(registry.summaryOf(A)).worktree?.root).toBe(root);
    changesIn(other(1), 40, HOME, mail);
    pages.page(A);
    await pages.settled();
    expect(must(pages.page(A)).facts.after[0]?.others).toEqual([
      { path: 'src/mail.ts', at: minute(40), session: other(1), tree: 'same' },
    ]);

    // The same when the other one had such a helper.
    registry.ingest(other(2), [starts(other(2), 0, HOME), asks(other(2), 1, 'x1')]);
    registry.ingest(other(2), edits(other(2), 41, 'x1', 'own', `${HOME}/src/date.ts`));
    registry.ingest(other(2), [
      ...edits(other(2), 42, 'x1', 'helped', path),
      event(other(2), minute(42), {
        kind: 'file.located',
        files: [{ path, repository: { root, path: 'src/date.ts', mainRoot: HOME } }],
      }),
    ]);
    registry.announce(other(2));
    const found = must(pages.page(A)).facts.after[0]?.others;
    expect(found?.filter(({ session }) => session === other(2))).toEqual([
      { path: 'src/date.ts', at: minute(41), session: other(2), tree: 'same' },
    ]);
  });

  describe('of which one is a helper that the other one began', () => {
    const [begins, helper] = ['codex:begins', 'codex:helper'];
    const theirs = { path: 'src/mail.ts', at: minute(40), session: helper, tree: 'same' };
    const by = (events: CanonicalEvent[]) => events.map((e) => ({ ...e, agentId: 'helper' }));
    /** `hooked`: the hooks of a helper come under the session that began it, with its id. */
    function worked(hooked: boolean, before: CanonicalEvent[] = []): void {
      registry.ingest(begins, [
        starts(begins, 0, HOME),
        asks(begins, 1, 't1'),
        ...runs(begins, 30, 't1', 'c1'),
        event(begins, minute(31), { kind: 'subagent.started', subagentId: 'helper' }),
        ...before,
        ...(hooked ? by(edits(begins, 40, 't1', 'exec-1', mail)) : []),
        ends(begins, 45, 't1'),
      ]);
      registry.ingest(helper, [
        starts(helper, 32, HOME),
        ...runs(helper, 33, 'h1', 'exec-0'),
        ...edits(helper, 40, 'h1', 'exec-1', mail),
        ends(helper, 41, 'h1'),
      ]);
    }
    const afterRun = async (id: string) => {
      pages.page(id);
      await pages.settled();
      const { after, uncompared } = must(pages.page(id)).facts;
      expect(uncompared).toBeUndefined();
      return must(after[0]);
    };

    it('counts its work once in the session that has its hooks, in its own and in a third one', async () => {
      worked(true);
      for (const id of [begins, helper]) {
        const { changed, others } = await afterRun(id);
        expect(changed).toMatchObject([{ path: 'src/mail.ts' }]);
        expect(others).toEqual([]);
      }
      const { others, otherSum } = await afterRun(A);
      expect([others, otherSum]).toEqual([[theirs], undefined]);
    });

    it('names it as a helper where only its own record tells what it did', async () => {
      worked(false);
      const { others } = await afterRun(begins);
      expect(others).toEqual([{ ...theirs, helper: true }]);
      expect((await afterRun(A)).others).toEqual([theirs]);
    });

    it('still tells of what the session that began it changed before it', async () => {
      const own = { ...theirs, at: minute(38), session: begins };
      worked(
        true,
        [36, 38].flatMap((at) => edits(begins, at, 't1', `own-${at}`, mail)),
      );
      expect((await afterRun(helper)).others).toEqual([own]);
      const { others, otherSum } = await afterRun(A);
      expect([others, otherSum?.sessions]).toEqual([[theirs], 2]);
    });

    it('is no second change where only the session that began it tells of its work', async () => {
      registry.ingest(begins, [
        ...[
          starts(begins, 0, HOME),
          asks(begins, 1, 't1'),
          ...edits(begins, 38, 't1', 'own', mail),
        ],
        event(begins, minute(39), { kind: 'subagent.started', subagentId: 'unread' }),
        ...edits(begins, 40, 't1', 'exec-1', mail).map((e) => ({ ...e, agentId: 'unread' })),
      ]);
      const { others, otherSum } = await afterRun(A);
      expect([others, otherSum]).toEqual([[{ ...theirs, session: begins }], undefined]);
    });

    it('takes no change of another session for one of its own, whose call has the same id', async () => {
      worked(true);
      registry.ingest(A, [asks(A, 34, 'again'), ...edits(A, 35, 'again', 'exec-1', mail)]);
      expect((await afterRun(helper)).others).toMatchObject([{ session: A, at: minute(35) }]);
    });

    it('still tells of what the session that began it changed after it', async () => {
      worked(true);
      registry.ingest(begins, edits(begins, 50, 't1', 'exec-2', mail));
      expect((await afterRun(helper)).others).toEqual([
        { ...theirs, at: minute(50), session: begins },
      ]);
    });
  });

  it('asks in the project whether another agent can open a file', () => {
    const root = `${HOME}/.claude/worktrees/helper`;
    const path = `${root}/src/date.ts`;
    registry.ingest(A, [
      ...edits(A, 3, 't1', 'keys', `${HOME}/web/.env.local`),
      ...edits(A, 4, 't1', 'helped', path),
      event(A, minute(4), {
        kind: 'file.located',
        files: [{ path, repository: { root, path: 'src/date.ts', mainRoot: HOME } }],
      }),
    ]);
    const asked: string[] = [];
    pages.another = {
      ask: () => ({ can: 'none' }),
      start: async () => undefined,
      stop: () => {},
      isClosed: (file) => asked.push(file) > 0 && file === 'web/.env.local',
    };
    expect(must(pages.page(A)).files.closed).toBe(1);
    // What the helper changed in its own folder is no file of the project.
    expect(asked).toEqual(['src/mail.ts', 'web/.env.local']);
  });

  it('compares the 40 newest and counts the rest', async () => {
    for (let n = 0; n < 43; n++) changesIn(other(n), 40 + n, HOME, `${HOME}/src/${n}.ts`);
    pages.page(A);
    await pages.settled();
    const { uncompared, after } = must(pages.page(A)).facts;
    expect(uncompared).toBe(3);
    expect(after[0]?.others.map(({ session }) => session)).toEqual(
      Array.from({ length: 5 }, (_, n) => other(42 - n)),
    );
    expect(after[0]).toMatchObject({ less: { others: 35 }, otherSum: { sessions: 40 } });
  });

  it('goes on when it cannot be told whether a session was read', async () => {
    changesIn(other(1), 40, HOME, mail);
    registry.release(other(1));
    vi.spyOn(registry, 'ready').mockRejectedValue(new Error('database disk image is malformed'));
    pages.page(A);
    await pages.settled();
    expect(must(pages.page(A)).facts.after[0]?.others).toHaveLength(1);
  });

  it('goes on with the others when a page cannot be announced', async () => {
    const B = 'claude-code:b';
    registry.ingest(B, [
      starts(B, 0, HOME),
      asks(B, 1, 't1'),
      ...edits(B, 2, 't1', 'theirs', mail),
      ...runs(B, 30, 't1', 'c2'),
      ends(B, 31, 't1'),
    ]);
    changesIn(other(1), 40, HOME, mail);
    registry.flushAll();
    pages.page(A);
    pages.page(B);
    const announced: string[] = [];
    vi.spyOn(registry, 'announce').mockImplementation((id) => {
      if (id === A) throw new Error('disk I/O error');
      announced.push(id);
    });
    await pages.settled();
    expect(announced).toEqual([B]);
  });

  it('counts one whose record cannot be read', async () => {
    changesIn(other(1), 40, HOME, mail);
    const read = registry.readSession.bind(registry);
    vi.spyOn(registry, 'readSession').mockImplementation((id, options) => {
      if (id === other(1)) throw new Error('a damaged record');
      return read(id, options);
    });
    pages.page(A);
    await pages.settled();
    expect(must(pages.page(A)).facts.uncompared).toBe(1);
  });
});

describe('the output of a failed run', () => {
  it('ends with its result, also when the state holds only what was printed after it', () => {
    const result = [
      ' FAIL  src/total.test.ts > adds the tax',
      'AssertionError: expected 3 to be 4',
      '',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed | 10 passed (11)',
    ].join('\n');
    const later = Array.from({ length: 90 }, (_, n) => `  const line${n} = ${n};`).join('\n');
    const read = vi.spyOn(registry, 'eventsAfter');
    registry.ingest(A, [
      ...[starts(A, 0, HOME), asks(A, 1, 't1')],
      ...runs(A, 2, 't1', 'c1', `${result}\n${later}`, {}, 'npx vitest run; cat src/total.ts'),
    ]);
    const printed = () => must(must(pages.page(A)).facts.runs[0]).printed;
    expect(printed()?.text).toContain('AssertionError: expected 3 to be 4');
    expect(printed()?.text).toMatch(/1 failed \| 10 passed \(11\)$/);
    expect(printed()?.rest).toBe(true);
    // One entry was read for it. With the next page it is known.
    const alone = () => read.mock.calls.filter(([, from, to]) => to === from + 1);
    expect(alone()).toHaveLength(1);
    registry.ingest(A, [says(A, 3, 't1', 'I look at it.'), says(A, 4, 't1', 'I found it.')]);
    expect(printed()?.text).toMatch(/1 failed \| 10 passed \(11\)$/);
    expect(alone()).toHaveLength(1);
  });
});

describe('what comes on a press', () => {
  const idsIn = (way: unknown) => (way as PageWay).entries.map(({ id }) => id);

  it('goes on behind an entry of a long request, and says when that is gone', () => {
    const calls = Array.from({ length: 450 }, (_, n) => runs(A, 2 + n / 100, 't1', `c${n}`)).flat();
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ...calls, ends(A, 9, 't1')]);
    const first = pages.steps(A, { turn: 't1' }) as PageWay;
    expect([first.entries.length, first.more]).toEqual([200, 250]);
    const last = must(first.entries.at(-1)).id;
    const second = pages.steps(A, { turn: 't1', after: last }) as PageWay;
    expect([idsIn(second)[0], second.entries.length, second.more]).toEqual(['c200', 200, 50]);
    const third = pages.steps(A, { turn: 't1', after: 'c399' }) as PageWay;
    expect([idsIn(third)[0], third.entries.length, third.more]).toEqual(['c400', 50, 0]);
    expect(pages.steps(A, { turn: 't1', after: 'c449' })).toMatchObject({ entries: [], more: 0 });
    expect(pages.steps(A, { turn: 't1', after: 'nowhere' })).toBe('gone');
    expect(pages.steps(A, { turn: 'nowhere' })).toBeUndefined();
    expect(pages.steps(A, { step: 'nowhere' })).toBeUndefined();
    expect(idsIn(pages.steps(A, { step: 'c420' }))).toContain('c420');
  });

  it('knows a request without words, such as a picture alone, as the page does', () => {
    registry.ingest(A, [
      ...[starts(A, 0, HOME), asks(A, 1, 't1'), ...runs(A, 2, 't1', 'c1'), ends(A, 3, 't1')],
      ...[asks(A, 4, 't2', ''), ...runs(A, 5, 't2', 'c2'), ends(A, 6, 't2')],
      ...[asks(A, 7, 't3'), ...runs(A, 8, 't3', 'c3'), ends(A, 9, 't3')],
    ]);
    expect(must(pages.page(A)).turns.map(({ id }) => id)).toEqual(['t1', 't2', 't3']);
    const steps = ['t1', 't2', 't3'].map((turn) => idsIn(pages.steps(A, { turn })));
    expect(steps).toEqual([['c1'], ['c2'], ['c3']]);
    expect(pages.steps(A, { step: 'c2' })).toMatchObject({ turn: 't2' });
    expect(pages.more(A, 'turns', 't3')).toMatchObject({ turns: [{ id: 't1' }, { id: 't2' }] });
  });

  it('goes on inside another agent', () => {
    const agentId = 'helper';
    const calls = Array.from({ length: 250 }, (_, n) =>
      runs(A, 3 + n / 100, 't1', `h${n}`, 'ok', { agentId }),
    ).flat();
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1'),
      event(A, minute(2), { kind: 'subagent.started', turnId: 't1', subagentId: agentId }),
      ...calls,
      ends(A, 9, 't1'),
    ]);
    const [helper] = (pages.steps(A, { turn: 't1' }) as PageWay).entries;
    expect(helper).toMatchObject({ is: 'helper', more: 50 });
    const next = pages.steps(A, { turn: 't1', after: 'h199' }) as PageWay;
    expect(next.entries).toMatchObject([{ is: 'helper', id: helper?.id }]);
    const [entry] = next.entries;
    expect(entry?.is === 'helper' && [entry.steps[0]?.id, entry.steps.length, entry.more]).toEqual([
      'h200',
      50,
      undefined,
    ]);
  });

  it('reads the report that ends the task of another agent alone, however far behind it stands', () => {
    const SECRET = `ghp_${'a1B2'.repeat(9)}`;
    const [agentId, subagentId] = ['helper', 'helper'];
    const works = (at: number, turn: string, id: string) =>
      runs(A, at, turn, id, 'ok', { agentId });
    const over = (at: number, turnId: string, lastMessage: string) =>
      event(A, minute(at), { kind: 'subagent.ended', turnId, subagentId, lastMessage });
    const begins = (at: number, turnId: string) =>
      event(A, minute(at), { kind: 'subagent.started', turnId, subagentId });
    const empty = Array.from({ length: 200 }, (_, n) => [
      asks(A, 4 + n / 10, `e${n}`),
      ends(A, 4 + n / 10, `e${n}`),
    ]).flat();
    registry.ingest(A, [
      ...[starts(A, 0, HOME), asks(A, 1, 't1'), begins(2, 't1'), ...works(3, 't1', 'c1')],
      ...[ends(A, 3, 't1'), ...empty, asks(A, 40, 't2')],
      ...[over(41, 't2', `The key is ${SECRET}.`), begins(42, 't2'), ...works(43, 't2', 'c2')],
      ...[ends(A, 44, 't2'), asks(A, 45, 't3'), over(46, 't3', 'Nothing else.'), ends(A, 47, 't3')],
    ]);
    const shown = () =>
      ['t1', 't2'].map((turn) => {
        const [entry] = (pages.steps(A, { turn }) as PageWay).entries;
        return entry?.is === 'helper' ? entry.report?.text : undefined;
      });
    const hidden = expect.stringMatching(/^The key is ghp_\[GITHUB_TOKEN#\d+\]\.$/);
    const read = vi.spyOn(registry, 'eventsAfter');
    expect(shown()).toEqual([hidden, 'Nothing else.']);
    const count = read.mock.results.flatMap(({ value }) => value as unknown[]).length;
    expect(count).toBeLessThan(30);
    registry.close();
    registry = new SessionRegistry(store);
    pages = new SessionPages(registry, { now: () => NOW });
    expect(shown()).toEqual([hidden, 'Nothing else.']);
  });

  it('reads an older evicted report beyond the kept rounds by its entry number', () => {
    const subagentId = 'helper';
    const longReport = `Task 1 report. ${'Many details stayed here. '.repeat(28).trim()}`;
    const works = (at: number, turn: string, id: string) =>
      runs(A, at, turn, id, 'ok', { agentId: subagentId });
    const over = (at: number, turnId: string, lastMessage: string) =>
      event(A, minute(at), { kind: 'subagent.ended', turnId, subagentId, lastMessage });
    const begins = (at: number, turnId: string) =>
      event(A, minute(at), { kind: 'subagent.started', turnId, subagentId });
    const later = Array.from({ length: 9 }, (_, i) => {
      const n = i + 2;
      const t = (n - 1) * 10;
      return [
        asks(A, t, `t${n}`),
        begins(t + 1, `t${n}`),
        ...works(t + 2, `t${n}`, `c${n}`),
        over(t + 3, `t${n}`, `Report ${n}.`),
        ends(A, t + 4, `t${n}`),
      ];
    }).flat();
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1'),
      begins(2, 't1'),
      ...works(3, 't1', 'c1'),
      ends(A, 4, 't1'),
      asks(A, 5, 'gap'),
      ends(A, 6, 'gap'),
      over(7, 't2', longReport),
      ...later,
    ]);
    const [entry] = (pages.steps(A, { turn: 't1' }) as PageWay).entries;
    expect(entry?.is === 'helper' ? entry.report?.text : undefined).toBe(longReport);
  });

  it('has the whole output of a step, also when it ended in a later request', () => {
    const [call, end] = runs(A, 2, 't1', 'c1', `begin ${'x'.repeat(3_000)} end`);
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1', 'Build it'),
      must(call),
      ends(A, 3, 't1', 'It is being built.'),
      asks(A, 4, 't2', 'And now?'),
      ...runs(A, 5, 't2', 'c2', 'second'),
      { ...must(end), turnId: 't2', ts: minute(6) } as CanonicalEvent,
      ends(A, 7, 't2', 'It is built.'),
    ]);
    const way = pages.steps(A, { turn: 't1' }) as PageWay;
    expect(way.entries).toMatchObject([{ id: 'c1', printed: { of: 3_010 } }]);
    expect(idsIn(pages.steps(A, { turn: 't2' }))).toEqual(['c2']);
    expect(pages.steps(A, { step: 'c1' })).toMatchObject({ turn: 't1' });
    expect(pages.step(A, 'c1')?.printed?.text).toMatch(/^begin x{3000} end$/);
    expect(pages.step(A, 'nowhere')).toBeUndefined();
    expect(pages.step(A, 'constructor')).toBeUndefined();
  });

  it('gives the requests before one, and the files after so many', () => {
    const events = [starts(A, 0, HOME)];
    for (let n = 1; n <= 80; n++)
      events.push(asks(A, n, `t${n}`, `Request ${n}`), ends(A, n, `t${n}`, `Answer ${n}`));
    events.push(asks(A, 81, 't81', 'Write the files'));
    for (let n = 0; n < 320; n++)
      events.push(...edits(A, 82, 't81', `f${n}`, `${HOME}/src/${n}.ts`));
    registry.ingest(A, [...events, ends(A, 83, 't81')]);
    const page = must(pages.page(A));
    expect(page.turns.map(({ n }) => n)).toEqual(Array.from({ length: 20 }, (_, i) => 62 + i));

    const older = pages.more(A, 'turns', must(page.turns[0]).id) as PageMore;
    expect([older.turns?.[0]?.n, older.turns?.at(-1)?.n, older.more]).toEqual([12, 61, 11]);
    const oldest = pages.more(A, 'turns', 't12') as PageMore;
    expect([oldest.turns?.[0]?.n, oldest.turns?.at(-1)?.n, oldest.more]).toEqual([1, 11, 0]);
    expect(pages.more(A, 'turns', 'nowhere')).toBe('gone');

    expect([page.files.list.length, page.files.more]).toEqual([300, 20]);
    const rest = pages.more(A, 'files', '300') as PageMore;
    expect([rest.files?.length, rest.more]).toEqual([20, 0]);
    const known = new Set(page.files.list.map(({ path }) => path));
    expect(rest.files?.some(({ path }) => known.has(path))).toBe(false);
    expect(pages.more(A, 'files', '320')).toEqual({ files: [], more: 0 });
    // One that comes later is the newest, and takes the place of the oldest on the page.
    registry.ingest(A, [asks(A, 84, 't82'), ...edits(A, 85, 't82', 'f320', `${HOME}/src/new.ts`)]);
    const { list, more } = must(pages.page(A)).files;
    const all = [...list, ...((pages.more(A, 'files', '300') as PageMore).files ?? [])];
    expect([list.at(-1)?.path, more, new Set(all.map(({ path }) => path)).size]).toEqual([
      'src/new.ts',
      21,
      321,
    ]);
    expect(pages.turn(A, 't5')?.answer?.text).toBe('Answer 5');
    expect(pages.lines(A, 'src/7.ts')).toMatchObject([
      { lines: ['-const a = 1;', '+const a = 2;'] },
    ]);
    expect(pages.lines(A, 'nowhere')).toBeUndefined();
  });
});

describe('the row', () => {
  const SECRET = `ghp_${'a1B2'.repeat(9)}`;
  const rowOf = (id: string) => {
    const stored = registry.pages.row(id);
    return stored && { seq: stored.seq, ...JSON.parse(stored.json) };
  };

  it('comes at the end of a request, when waiting begins, and otherwise in its rhythm', () => {
    vi.useFakeTimers();
    try {
      let made = 0;
      const own = new SessionPages(registry, { now: () => NOW, clock: () => Date.now() });
      closers.push(() => own.close());
      own.follow();
      registry.subscribeAnnouncements(() => (made += 1));
      const now = (n: number) => 120 + n / 60;
      registry.ingest(A, [starts(A, now(0), HOME), asks(A, now(0), 't1', 'Show the price')]);
      vi.advanceTimersByTime(200);
      expect([made, rowOf(A)]).toMatchObject([1, { state: 'works', first: 'Show the price' }]);

      // At work it does not come again before 10 s are over, whatever happens.
      registry.ingest(A, runs(A, now(1), 't1', 'c1'));
      vi.advanceTimersByTime(9_000);
      expect(rowOf(A)).toMatchObject({ known: 'nothing' });
      vi.advanceTimersByTime(1_500);
      expect(rowOf(A)).toMatchObject({ known: 'runs', state: 'works' });

      registry.ingest(A, [ends(A, now(12), 't1', 'The price is shown.')]);
      vi.advanceTimersByTime(1_200);
      expect(rowOf(A)).toMatchObject({
        state: 'answered',
        seq: registry.readSession(A)?.state.latestSeq,
      });
      const before = made;
      vi.advanceTimersByTime(60_000);
      expect(made).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says after a pause no more that the agent works, and neither does a step', () => {
    vi.useFakeTimers();
    try {
      const own = new SessionPages(registry, { now: () => NOW, clock: () => Date.now() });
      closers.push(() => own.close());
      own.follow();
      registry.ingest(A, [starts(A, 110, HOME), asks(A, 111, 't1', 'Show the price')]);
      registry.ingest(A, runs(A, 112, 't1', 'c1').slice(0, 1));
      vi.advanceTimersByTime(11_000);
      expect(rowOf(A)).toMatchObject({ state: 'works', started: { label: 'npm test' } });
      const step = () => {
        const way = own.steps(A, { step: 'c1' });
        return [own.step(A, 'c1'), ...(typeof way === 'object' ? way.entries : [])];
      };
      expect(step()).toMatchObject([{ how: 'open' }, { how: 'open' }]);
      expect(JSON.stringify(step())).not.toContain('paused');

      const paused = minute(113);
      registry.pausedIntervals = [{ from: paused, to: minute(115) }];
      own.askAgain();
      vi.advanceTimersByTime(11_000);
      expect(rowOf(A)).toMatchObject({ state: 'ended', started: { paused }, end: { paused } });
      expect(step()).toMatchObject([{ paused }, { paused }]);
      expect(own.page(A)).toMatchObject({ state: 'ended', facts: { started: [{ paused }] } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('says after a pause no more that the agent waits, however long it had waited', () => {
    const asked = { kind: 'permission.requested', toolName: 'Bash', summary: 'npm test' };
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), event(A, minute(2), asked)]);
    expect(must(pages.page(A)).state).toBe('waits');
    registry.pausedIntervals = [{ from: minute(60), to: minute(70) }];
    expect(must(pages.page(A)).state).toBe('ended');
    // One of the time before it says nothing about that.
    registry.pausedIntervals = [{ from: minute(1.2), to: minute(1.5) }];
    expect(must(pages.page(A)).state).toBe('waits');
  });

  it('hands recording gaps to the page so held is omitted after a gap', () => {
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1'),
      ...runs(A, 2, 't1', 'c1'),
      ends(A, 3, 't1'),
    ]);
    expect(must(pages.page(A)).facts.after[0]?.held).toBe('record');
    registry.recordingGaps = [{ from: minute(2.5), to: minute(5) }];
    expect(must(pages.page(A)).facts.after[0]?.held).toBeUndefined();
    registry.recordingGaps = [{ from: minute(2.5), to: null }];
    expect(must(pages.page(A)).facts.after[0]?.held).toBeUndefined();
  });

  it('comes with the page that somebody looks at, also while the agent works', async () => {
    vi.useFakeTimers();
    try {
      const own = new SessionPages(registry, {
        now: () => NOW,
        clock: () => Date.now(),
        wait: async (ms) => void vi.advanceTimersByTime(ms),
      });
      closers.push(() => own.close());
      own.follow();
      const now = (n: number) => 120 + n / 60;
      registry.ingest(A, [starts(A, now(0), HOME), asks(A, now(0), 't1', 'Show the price')]);
      vi.advanceTimersByTime(200);
      const { version } = (await own.answer(A, undefined)) as SessionPage;
      vi.advanceTimersByTime(1);
      const heard: string[] = [];
      registry.subscribeAnnouncements(() => heard.push(rowOf(A)?.known));

      registry.ingest(A, runs(A, now(1), 't1', 'c1'));
      const page = (await own.answer(A, version)) as SessionPage;
      vi.advanceTimersByTime(1);
      expect([page.facts.known, rowOf(A)?.known, heard]).toEqual(['runs', 'runs', ['runs']]);

      // Nobody looks at it any more, so it has the time of every other row again.
      registry.ingest(A, edits(A, now(2), 't1', 'e1', `${HOME}/src/price.ts`));
      vi.advanceTimersByTime(9_000);
      expect(rowOf(A).seq).toBeLessThan(must(registry.readSession(A)).state.latestSeq);
      vi.advanceTimersByTime(1_500);
      expect(rowOf(A).seq).toBe(must(registry.readSession(A)).state.latestSeq);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['held by another program', { errcode: 5 }],
    ['full', { errcode: 13 }],
  ])('is made once more without a new entry after the store was %s', (_, code) => {
    vi.useFakeTimers();
    try {
      const own = new SessionPages(registry, { now: () => NOW, clock: () => Date.now() });
      own.follow();
      registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
      vi.advanceTimersByTime(5_000);
      const isBehind = () => rowOf(A)?.seq !== registry.readSession(A)?.state.latestSeq;
      expect(isBehind()).toBe(false);
      const refuse = () => {
        throw Object.assign(new Error('the store takes nothing'), code);
      };
      const taken = [
        vi.spyOn(store, 'transaction').mockImplementation(refuse),
        vi.spyOn(store, 'insertEvents').mockImplementation(refuse),
      ];
      registry.ingest(A, [asks(A, 3, 't2'), ends(A, 4, 't2', 'One test fails.')]);
      vi.advanceTimersByTime(20_000);
      // The older row says nothing of now, and nobody can say when the next one comes.
      expect([isBehind(), own.isRowDue(A)]).toEqual([true, false]);
      for (const one of taken) one.mockRestore();
      vi.advanceTimersByTime(60_000);
      expect(isBehind()).toBe(false);
      expect(vi.getTimerCount()).toBeLessThan(5);
      own.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is told again to an open list after the store refused it, also when it says the same', () => {
    vi.useFakeTimers();
    try {
      const own = new SessionPages(registry, { now: () => NOW, clock: () => Date.now() });
      own.follow();
      const routes = new PageRoutes(registry, () => NOW, own);
      const lines = new Map<string, unknown>();
      const tell = (one: SessionSummary) => void lines.set(one.id, routes.line(one).row);
      registry.subscribeSummaries(tell);
      registry.subscribeAnnouncements(tell);
      registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
      vi.advanceTimersByTime(5_000);
      const row = lines.get(A);
      expect(row).toBeDefined();
      const refuse = () => {
        throw Object.assign(new Error('the store takes nothing'), { errcode: 13 });
      };
      const taken = [
        vi.spyOn(store, 'transaction').mockImplementation(refuse),
        vi.spyOn(store, 'insertEvents').mockImplementation(refuse),
      ];
      // An entry of which the row says nothing.
      const name = { kind: 'session.updated', cwd: HOME };
      registry.ingest(A, [event(A, minute(3), name)]);
      vi.advanceTimersByTime(1_000);
      registry.ingest(A, [event(A, minute(4), name)]);
      vi.advanceTimersByTime(20_000);
      expect(lines.get(A)).toBeUndefined();
      for (const one of taken) one.mockRestore();
      vi.advanceTimersByTime(60_000);
      expect(lines.get(A)).toEqual(row);
      own.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is written at a stop when it is due, as far as the time allows', () => {
    vi.useFakeTimers();
    try {
      let took = 0;
      const own = new SessionPages(registry, {
        now: () => NOW,
        clock: () => Date.now() + took,
      });
      own.follow();
      const ids = Array.from({ length: 100 }, (_, n) => `claude-code:stopped-${n}`);
      for (const id of ids)
        registry.ingest(id, [
          starts(id, 120, HOME),
          asks(id, 120, 't1', 'Show the price'),
          ends(id, 120, 't1', 'It is shown.'),
        ]);
      vi.advanceTimersByTime(200);
      for (const id of ids) registry.ingest(id, [asks(id, 121, 't2', 'And the tax')]);
      vi.advanceTimersByTime(200);
      const isBehind = (id: string) => rowOf(id)?.seq !== registry.readSession(id)?.state.latestSeq;
      expect(ids.filter(isBehind)).toHaveLength(100);
      const { writeRow } = PageTables.prototype;
      vi.spyOn(registry.pages, 'writeRow').mockImplementation((...of) => {
        took += 40;
        return writeRow.apply(registry.pages, of);
      });
      own.close();
      const { length: left } = ids.filter(isBehind);
      expect(left).toBeLessThan(90);
      expect(left).toBeGreaterThan(0);
      expect(took).toBeLessThan(1_500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is cleaned once more while it is made, and stays small', () => {
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1', 'Put the key into the settings '.repeat(200)),
      ends(A, 2, 't1'),
    ]);
    const { state } = must(registry.readSession(A));
    // As a session stands in the store that an older rule for secrets went over.
    must(state.turns[0]).prompt = `Use ${SECRET} for it. ${'word '.repeat(400)}`;
    pages.renewRow(state);
    const { json } = must(registry.pages.row(A));
    expect(json).not.toContain(SECRET);
    expect(json).toContain('Use ');
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(1_536);
  });

  /** The row as the page of the open session gives it, and as it is renewed out of the store. */
  function bothRows(id: string) {
    const open = storedRow(must(pages.page(id)), must(registry.readSession(id)).state.latestSeq);
    registry.release(id);
    expect(registry.peek(id)).toBeUndefined();
    const { state } = must(registry.readSession(id, { keep: false }));
    new SessionPages(registry, { now: () => NOW }).renewRow(state);
    return [registry.pages.row(id), open];
  }

  it.each(names)('is the same out of the store as with the session open: %s', (name) => {
    const [renewed, open] = bothRows(play(name));
    expect(renewed).toEqual(open);
  });

  it('knows the question of the agent also when a notice came after it', () => {
    registry.ingest(A, [
      starts(A, 0, HOME),
      asks(A, 1, 't1'),
      ends(A, 2, 't1', 'The two ports are named. Should the old name stay as an alias?'),
      ends(A, 3, 't1', 'The build in the background has ended.'),
    ]);
    const [renewed, open] = bothRows(A);
    expect(renewed).toEqual(open);
    expect(must(renewed).json).toContain('Should the old name stay as an alias?');
  });

  it('is announced only when it says something else', () => {
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
    const announced: string[] = [];
    registry.subscribeAnnouncements(({ id }) => announced.push(id));
    const { state } = must(registry.readSession(A));
    pages.renewRow(state);
    pages.renewRow(state);
    expect(announced).toEqual([A]);
  });

  it('writes nothing in a program that only opens the store', () => {
    registry.ingest(A, [starts(A, 0, HOME), asks(A, 1, 't1'), ends(A, 2, 't1')]);
    registry.flushAll();
    expect(must(open(true).pages.page(A)).state).toBe('answered');
    expect(registry.pages.row(A)).toBeUndefined();
  });
});

describe('what time alone changes', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const B = 'claude-code:b';
  const calls = (id: string, turnId: string, callId: string, input = {}): CanonicalEvent =>
    event(id, new Date(Date.now()).toISOString(), {
      kind: 'tool.called',
      turnId,
      callId,
      toolName: 'Bash',
      title: 'Run the tests',
      input: { kind: 'command', command: 'npm test', ...input },
    });
  /** A session at work, with a check that has begun a moment ago. */
  const works = (id: string) => {
    const now = (Date.now() - NOW) / MINUTE + 120;
    return [starts(id, now, HOME), asks(id, now, 't1', 'Run all tests'), calls(id, 't1', 'c1')];
  };

  /** Salidium as it runs. Its time of day goes on with the timers of the test. */
  function running(computerStartedAt = 0) {
    const own = new SqliteStore(join(dir, 'test.db'));
    const list = new SessionRegistry(own, { now: () => Date.now() });
    const made = new SessionPages(list, {
      now: () => Date.now(),
      clock: () => Date.now(),
      computerStartedAt,
    });
    const routes = new PageRoutes(list, () => Date.now(), made);
    const told = new Map<string, SessionSummary[]>();
    made.follow();
    list.subscribeAnnouncements((one) =>
      told.set(one.id, [...(told.get(one.id) ?? []), routes.line(one)]),
    );
    const isOver = { yes: false };
    const end = () => {
      if (isOver.yes) return;
      isOver.yes = true;
      made.close();
      list.close();
      own.close();
    };
    closers.push(end);
    return { list, pages: made, told, end, row: (id: string) => told.get(id)?.at(-1)?.row };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => void vi.useRealTimers());

  it('is said in the list when an agent ended without a word, and Salidium runs on', () => {
    const { list, row, told } = running();
    list.ingest(A, works(A));
    vi.advanceTimersByTime(14 * MINUTE);
    expect(row(A)).toMatchObject({ state: 'works', started: { label: 'npm test' } });
    const before = told.get(A)?.length ?? 0;
    vi.advanceTimersByTime(2 * MINUTE);
    expect(row(A)).toMatchObject({ state: 'ended', end: { how: 'silent' } });
    vi.advanceTimersByTime(3 * HOUR);
    expect(told.get(A)).toHaveLength(before + 1);
    // Nothing is waited for any more.
    list.ingest(A, [ends(A, 121 + 196, 't1')]);
    vi.advanceTimersByTime(MINUTE);
    expect(row(A)).toMatchObject({ state: 'answered' });
  });

  it('is said after a new start, also of a session that fell silent only then', () => {
    const first = running();
    first.list.ingest(A, works(A));
    vi.advanceTimersByTime(13 * HOUR + 50 * MINUTE);
    first.list.ingest(B, works(B));
    vi.advanceTimersByTime(MINUTE);
    first.end();
    // As it is stored when the computer was switched off before the row changed.
    const [{ seq }, { v, json }] = [must(store.pages.row(A)), must(store.pages.row(B))];
    store.pages.writeRow(A, { v, seq, json });
    vi.advanceTimersByTime(9 * MINUTE);

    const { row } = running();
    vi.advanceTimersByTime(1_000);
    expect([row(A)?.state, row(B)]).toEqual(['ended', undefined]);
    vi.advanceTimersByTime(4 * MINUTE);
    expect(row(B)).toBeUndefined();
    vi.advanceTimersByTime(2 * MINUTE);
    expect(row(B)?.state).toBe('ended');
  });

  /** A session whose agent has asked for a permission a moment ago. */
  const waits = (id: string) => [
    ...works(id),
    event(id, new Date(Date.now()).toISOString(), {
      kind: 'permission.requested',
      turnId: 't1',
      toolName: 'Bash',
      summary: 'Run the tests',
    }),
  ];

  it('is said in the list and on an open page when a wait for the person is three days old', async () => {
    const { list, pages: own, row, told } = running();
    list.ingest(A, waits(A));
    vi.advanceTimersByTime(3 * 24 * HOUR - MINUTE);
    expect(row(A)).toMatchObject({ state: 'waits', waits: { for: 'permission' } });
    const page = (await own.answer(A, undefined)) as SessionPage;
    expect(page).toMatchObject({ state: 'waits', facts: { known: 'waits' } });
    const before = told.get(A)?.length ?? 0;
    vi.advanceTimersByTime(2 * MINUTE);
    expect(told.get(A)?.length).toBeGreaterThan(before);
    expect(row(A)).toMatchObject({ state: 'ended', waits: { for: 'permission' } });
    const later = (await own.answer(A, page.version)) as SessionPage;
    expect(later).toMatchObject({ state: 'ended', facts: { known: 'unanswered' } });
  });

  it('ends a wait when the computer was started again, and not when only Salidium was', () => {
    const first = running();
    first.list.ingest(A, waits(A));
    vi.advanceTimersByTime(MINUTE);
    expect(first.row(A)?.state).toBe('waits');
    first.end();
    vi.advanceTimersByTime(HOUR);

    const again = running();
    vi.advanceTimersByTime(2 * MINUTE);
    expect(JSON.parse(must(store.pages.row(A)).json)).toMatchObject({ state: 'waits' });
    again.end();
    vi.advanceTimersByTime(HOUR);

    // Nobody opens the session, and no entry comes.
    const { row } = running(Date.now() - MINUTE);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(row(A)).toMatchObject({ state: 'ended', waits: { for: 'permission' } });
  });

  it('leaves the record of a session alone that has to be read whole again first', () => {
    const first = running();
    first.list.ingest(A, works(A));
    vi.advanceTimersByTime(MINUTE);
    first.end();
    const db = new DatabaseSync(join(dir, 'test.db'));
    db.exec('DELETE FROM checkpoints');
    db.close();
    vi.advanceTimersByTime(14 * HOUR);

    const { list, row } = running();
    const read = vi.spyOn(list, 'readSession');
    vi.advanceTimersByTime(10 * MINUTE);
    expect([row(A), read.mock.calls]).toEqual([undefined, []]);
    // Then somebody has read it, for example because it goes on.
    list.get(A);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(row(A)?.state).toBe('ended');
  });

  it('is asked again a minute later when the store could not be read', () => {
    const first = running();
    first.list.ingest(A, works(A));
    vi.advanceTimersByTime(MINUTE);
    first.end();
    vi.advanceTimersByTime(14 * HOUR);
    vi.spyOn(PageTables.prototype, 'isRead').mockImplementationOnce(() => {
      throw Object.assign(new Error('held by another program'), { errcode: 5 });
    });
    const { row } = running();
    vi.advanceTimersByTime(MINUTE / 2);
    expect(row(A)).toBeUndefined();
    vi.advanceTimersByTime(MINUTE);
    expect(row(A)?.state).toBe('ended');
  });

  it('does not bring an archived session back', () => {
    const { list, told } = running();
    list.ingest(A, works(A));
    vi.advanceTimersByTime(MINUTE);
    const last = must(list.summaryOf(A)).lastEventAt;
    list.pages.putAway(A, new Date(Date.now()).toISOString(), last);
    vi.advanceTimersByTime(20 * MINUTE);
    expect(told.get(A)?.at(-1)).toMatchObject({
      away: expect.any(String),
      row: { state: 'ended' },
    });
  });

  it('makes no row more often while the agent works', () => {
    const { list, row } = running();
    list.ingest(A, works(A));
    vi.advanceTimersByTime(MINUTE);
    const written = vi.spyOn(list, 'readSession');
    for (let entry = 0; entry < 80; entry += 1) {
      list.ingest(A, [calls(A, 't1', `more-${entry}`)]);
      vi.advanceTimersByTime(MINUTE / 2);
    }
    expect(row(A)?.state).toBe('works');
    expect(written).toHaveBeenCalledTimes(80);
  });

  it('is said on a page that lies open, of a command in the background', async () => {
    const { list, pages: own, told } = running();
    list.ingest(A, [
      ...works(A).slice(0, 2),
      calls(A, 't1', 'c1', { command: 'npm run dev', background: true }),
      event(A, minute(120), {
        kind: 'tool.completed',
        turnId: 't1',
        callId: 'c1',
        toolName: 'Bash',
        isError: false,
        result: {
          kind: 'command',
          exit: { observation: 'unknown' },
          outputExcerpt: '',
          outputChars: 0,
          truncated: false,
          background: true,
        },
      }),
      ends(A, 120, 't1', 'It runs on port 3000.'),
    ]);
    vi.advanceTimersByTime(MINUTE);
    const page = (await own.answer(A, undefined)) as SessionPage;
    expect(page.facts.background).toEqual({ helpers: 0, commands: ['npm run dev'], lately: true });
    const before = told.get(A)?.length ?? 0;
    vi.advanceTimersByTime(3 * HOUR);
    expect(told.get(A)).toHaveLength(before + 1);
    const later = (await own.answer(A, page.version)) as SessionPage;
    expect(later.facts?.background).toEqual({ helpers: 0, commands: ['npm run dev'] });
  });
});

describe('a page that lies open', () => {
  it('spares its session from the limit in days for a day', async () => {
    const day = 24 * 60 * 60_000;
    let now = NOW;
    const late = new SessionRegistry(store, { now: () => now });
    const own = new SessionPages(late, { now: () => now });
    closers.push(() => {
      own.close();
      late.close();
    });
    for (const id of [A, 'claude-code:b']) {
      late.ingest(id, [starts(id, 0, HOME), asks(id, 1, 't1'), ends(id, 2, 't1')]);
      late.release(id);
    }
    store.setRetentionPolicy(30);
    now = NOW + 40 * day;
    await own.answer(A, undefined);
    late.applyRetention(new Date(now));
    expect([late.summaryOf(A)?.id, late.summaryOf('claude-code:b')]).toEqual([A, undefined]);
    late.applyRetention(new Date(now + day));
    expect(late.summaryOf(A)).toBeUndefined();
  });
});

describe('in a running daemon', () => {
  let daemon: DaemonHandle;
  afterEach(async () => daemon.stop());

  it('says of a session that comes in what the example says, and follows it', async () => {
    const { page: example } = examplePages.passed;
    const [turn] = example.turns;
    const userHome = join(dir, 'home');
    const cwd = join(userHome, 'harbor');
    const project = join(userHome, '.claude', 'projects', '-home-harbor');
    mkdirSync(project, { recursive: true });
    const session = '11111111-2222-4333-8444-555555555555';
    const id = `claude-code:${session}`;
    const file = join(project, `${session}.jsonl`);

    // Now, because a session at work is one whose last entry is not long ago, and not from before the
    // computer was started, which is less than a minute ago where GitHub runs this.
    let time = Math.max(Date.now() - 60_000, computerStartedAt());
    let line = 0;
    const record = (more: object) => {
      time += 1_000;
      line += 1;
      return `${JSON.stringify({
        cwd,
        sessionId: session,
        version: '2.1.233',
        gitBranch: 'main',
        userType: 'external',
        entrypoint: 'cli',
        isSidechain: false,
        uuid: `u${line}`,
        parentUuid: line > 1 ? `u${line - 1}` : null,
        timestamp: new Date(time).toISOString(),
        promptId: 'p1',
        ...more,
      })}\n`;
    };
    const agent = (content: object, stop = 'tool_use') =>
      record({
        type: 'assistant',
        requestId: `r${line}`,
        message: {
          model: 'claude-opus-5',
          id: `m${line}`,
          type: 'message',
          role: 'assistant',
          content: [content],
          stop_reason: stop,
          usage: { input_tokens: 2, output_tokens: 10 },
        },
      });
    const bash = (call: string, command: string, stdout: string) =>
      agent({ type: 'tool_use', id: call, name: 'Bash', input: { command } }) +
      record({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: call, content: stdout }],
        },
        toolUseResult: { stdout, stderr: '', interrupted: false, isImage: false },
      });
    const edit = (call: string, path: string) => {
      const filePath = join(cwd, path);
      const patch = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] };
      return (
        agent({
          type: 'tool_use',
          id: call,
          name: 'Edit',
          input: { file_path: filePath, old_string: 'old', new_string: 'new' },
        }) +
        record({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: call, content: 'ok' }],
          },
          toolUseResult: { filePath, oldString: 'old', newString: 'new', structuredPatch: [patch] },
        })
      );
    };
    const asked = must(turn?.asked).text;
    const answer = must(turn?.answer).text;
    writeFileSync(
      file,
      record({ type: 'user', message: { role: 'user', content: asked } }) +
        agent({ type: 'text', text: 'I look at how the mail gets its date first.' }),
    );

    daemon = await startDaemon({
      home: join(dir, 'salidium'),
      userHome,
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 30,
      logLevel: 'silent',
    });
    const get = (path: string, more: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(id)}/${path}`, {
        ...more,
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
    let page: SessionPage | undefined;
    let answers = 0;
    /** Asks as an open page does: with the version that it has, again and again. */
    const until = (isThere: (is: SessionPage) => boolean) =>
      vi.waitFor(
        async () => {
          const res = await get(`page?have=${encodeURIComponent(page?.version ?? '')}`);
          if (res.status === 200) {
            page = (await res.json()) as SessionPage;
            answers += 1;
          }
          expect(page && isThere(page)).toBe(true);
          return must(page);
        },
        { timeout: 20_000, interval: 20 },
      );

    expect(await until((is) => Boolean(is.turns[0]?.spoke))).toMatchObject({
      state: 'works',
      project: 'harbor',
      facts: { known: 'nothing' },
    });
    appendFileSync(
      file,
      edit('mail-2', 'src/mail/arrival.ts') + edit('mail-3', 'test/arrival.test.ts'),
    );
    await until((is) => is.files.sum.files === 2);
    // The end comes right after another entry.
    appendFileSync(
      file,
      bash('mail-4', 'npm test', 'ℹ tests 48\nℹ pass 48\nℹ fail 0') +
        bash('mail-5', "git commit -am 'Show the date'", '[main 4f2c1ab] Show the date'),
    );
    appendFileSync(file, agent({ type: 'text', text: answer }, 'end_turn'));
    const hook = { session_id: session, transcript_path: file, cwd, hook_event_name: 'Stop' };
    await fetch(`http://127.0.0.1:${daemon.port}/hooks/claude-code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...hook, prompt_id: 'p1', last_assistant_message: answer }),
    });
    const last = await until((is) => is.state === 'answered');
    const [run] = example.facts.runs;
    expect(last).toMatchObject({
      first: example.first,
      program: 'claude-code',
      requests: 1,
      turns: [{ asked: { text: asked }, answer: { text: answer }, later: [] }],
      facts: {
        known: 'runs',
        runs: [{ check: run?.check, command: run?.command, end: run?.end, counts: run?.counts }],
        after: [{ changed: [], perhaps: [], wrote: [], others: [] }],
        git: { commits: 1, last: { sha: example.facts.git.last?.sha, changedAfter: 0 } },
      },
      files: { sum: { files: example.files.sum.files } },
    });
    expect(last.files.list.map(({ path }) => path).sort()).toEqual(
      example.files.list.map(({ path }) => path).sort(),
    );
    // An open page is not sent again for nothing.
    expect(answers).toBeLessThanOrEqual(8);
    expect((await get(`page?have=${encodeURIComponent(last.version)}`)).status).toBe(204);

    const way = (await (await get('page/steps?turn=p1')).json()) as PageWay;
    expect(way.entries.map((one) => (one.is === 'step' ? one.id : one.is))).toEqual([
      'said',
      'mail-2',
      'mail-3',
      'mail-4',
      'mail-5',
    ]);
    const summaries = async () => {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/rows`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      return ((await res.json()) as { sessions: SessionSummary[] }).sessions;
    };
    await vi.waitFor(
      async () =>
        expect((await summaries())[0]?.row).toMatchObject({ state: 'answered', known: 'runs' }),
      { timeout: 20_000, interval: 20 },
    );
  }, 60_000);
});
