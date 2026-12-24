import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, createInitialState, projectSession, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import type { StoredEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type CheckSessionResult,
  loadRunStateFromStore,
  resolveLocalSessionUnderstanding,
  runCheckSessionCommand,
  selectSessionForCwd,
} from './commands/checkSession.ts';
import { renderReport } from './render.ts';

/**
 * Twenty stored sessions, read by the report, the list, `salidium show` and `check-session`. Every
 * reader has its own code between the store and the words, so each session goes through all four.
 */

const PASS = '      Tests  12 passed (12)\n';
const FAIL = '      Tests  2 failed | 10 passed (12)\n';
type Work = (b: EventBuilder) => StoredEvent[];
let calls = 0;
let home = '';
let root = '';
let store: SqliteStore;

const edit =
  (file: string): Work =>
  (b) =>
    b.edit(`e${++calls}`, join(root, file), 9, 1);
const run =
  (command: string, prints = '', exitCode = 0): Work =>
  (b) =>
    b.command(`c${++calls}`, command, prints, { exitCode });
const say =
  (text: string): Work =>
  (b) => [b.message(text)];

type Says = 'fail' | 'open' | 'pass' | 'nothing';
const TESTS = run('npx vitest run', PASS);
const FAILED = run('npx vitest run', FAIL, 1);
const A = edit('web/a.ts');
const B = edit('api/b.ts');

const SESSIONS: [name: string, work: Work[], says: Says, words: string][] = [
  ['tests after the edit', [A, TESTS], 'pass', '12/12 tests passed'],
  ['tests before the edit', [TESTS, A], 'open', '1 file changed, unverified'],
  ['no check', [A], 'open', '1 file changed, unverified'],
  ['tests fail', [A, FAILED], 'fail', '2 of 12 tests failed'],
  ['tests fail and types pass after', [A, FAILED, run('npx tsc --noEmit')], 'fail', '2 of 12'],
  ['tests fail and then pass', [A, FAILED, A, TESTS], 'pass', '12/12 tests passed'],
  [
    'tests fail and a part passes',
    [A, FAILED, run('npx vitest run web/a.test.ts', PASS)],
    'fail',
    'A subset passed since.',
  ],
  ['only types', [A, run('npx tsc --noEmit')], 'pass', 'no test run was seen'],
  ['only lint', [A, run('npx eslint .')], 'open', 'unverified'],
  ['only a part', [A, run('npx vitest run web/a.test.ts', PASS)], 'open', 'unverified'],
  ['a hidden result', [A, run('npx tsc --noEmit | tail -1')], 'open', 'unverified'],
  ['one of two files', [A, TESTS, B], 'open', '1 of 2 files changed, unverified'],
  ['another folder', [A, B, run('cd web && npx vitest run', PASS)], 'open', '1 of 2 files'],
  [
    'one folder fails, another passes',
    [A, B, run('cd web && npx vitest run', FAIL, 1), run('cd api && npx vitest run', PASS)],
    'fail',
    '2 of 12 tests failed',
  ],
  ['tests pass, the command fails', [A, run('npx vitest run', PASS, 1)], 'fail', 'command failed'],
  ['a check of help', [A, run('npx vitest --help', 'usage')], 'open', 'unverified'],
  ['reading only', [run('cat web/a.ts', 'x')], 'nothing', 'No files changed'],
  ['an edit in a shell', [run("sed -i '' s/a/b/ web/a.ts")], 'open', '1 file changed, unverified'],
  ['a shell that may write', [run('node tools/build.mjs')], 'nothing', 'No edits recorded'],
  ['a pass without an edit', [TESTS], 'pass', '12/12 tests passed'],
  ['an untrue account', [TESTS, A, FAILED, say('All tests pass.')], 'fail', '2 of 12 tests failed'],
];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-one-verdict-'));
  root = join(realpathSync(home), 'shop');
  mkdirSync(root);
  store = new SqliteStore(daemonPaths(home).db);
  SESSIONS.forEach(([, work], i) => {
    const id = `claude-code:s${i}`;
    const b = new EventBuilder(id);
    const events = [b.sessionStarted(root), b.turnStarted('Add the discount')];
    for (const step of work) events.push(...step(b));
    events.push(b.turnEnded('Done.'), b.sessionEnded());
    const state = createInitialState({
      sessionId: id,
      provider: 'claude-code',
      providerSessionId: `s${i}`,
    });
    for (const event of events) applyEvent(state, event);
    store.insertEvents(events);
    store.upsertSession(summarizeSession(state));
  });
});

afterAll(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

async function checkSession(id: string, ...flags: string[]) {
  let printed = '';
  const io = { out: (text: string) => (printed += text), err: (text: string) => (printed += text) };
  const code = await runCheckSessionCommand(
    id,
    ['check-session', id, '--fail-on-drift', ...flags],
    { home },
    io,
  );
  return { code, printed };
}

describe('one verdict for every reader', () => {
  it('has twenty-one sessions', () => expect(SESSIONS).toHaveLength(21));

  it.each(SESSIONS.map(([name, , says, words], i) => [name, says, words, i] as const))(
    '%s: %s',
    async (_name, says, words, i) => {
      const id = `claude-code:s${i}`;
      const read = loadRunStateFromStore(home, id);
      if (!read) throw new Error('not stored');

      const { verdict, ...view } = projectSession(read);
      const sentence = `${verdict.headline}. ${verdict.because ?? ''}`;
      const tone = { fail: 'fail', open: 'attention', pass: 'pass', nothing: 'neutral' }[says];
      expect([verdict.tone, sentence]).toEqual([tone, expect.stringContaining(words)]);

      const state = { fail: 'failed', open: 'unchecked', pass: 'verified', nothing: 'read-only' };
      const listed = view.changes.files.length > 0 || says === 'fail' ? state[says] : 'read-only';
      expect(store.getSession(id)?.trust?.state).toBe(listed);
      expect(summarizeSession(read).trust?.state).toBe(listed);

      const shown = renderReport(
        { verdict, ...view },
        {
          width: 100,
          project: 'shop',
          agent: 'Claude Code',
          status: 'ended',
          cwd: root,
        },
      );
      const [first] = shown.split('\n').slice(6);
      const sign = says === 'fail' ? '✕ ' : says === 'pass' ? '✓ ' : '';
      expect(first).toBe(`${sign}${verdict.headline}`);
      // Under the verdict no tick of a check that covers code may say something else.
      const ticks = shown.split('\n').filter((line) => /^✓ (?:test|typecheck|build)/.test(line));
      if (says === 'open')
        expect(ticks.filter((line) => !/a part only|test in web/.test(line))).toEqual([]);
      if (says === 'open' || says === 'fail') expect(shown).not.toContain('Nothing needs you');
      if (says === 'fail') expect(shown).toMatch(/^[✕◐] test/m);

      const json = await checkSession(id, '--json');
      const result = JSON.parse(json.printed) as CheckSessionResult;
      expect(result.verdict).toEqual(verdict);
      expect(result.openFailures.length > 0).toBe(says === 'fail');
      expect(json.code).toBe(says === 'fail' || says === 'open' ? 2 : 0);
      const text = await checkSession(id);
      expect(text.code).toBe(json.code);
      expect(text.printed).toContain(verdict.headline);
    },
  );
});

describe('salidium show', () => {
  const show = (work: Work[], explained?: { basedOnSeq: number }) => {
    const b = new EventBuilder('claude-code:shown');
    const state = createInitialState({
      sessionId: 'claude-code:shown',
      provider: 'claude-code',
      providerSessionId: 'shown',
      cwd: root,
    });
    const events = [b.sessionStarted(root), b.turnStarted('Add it')];
    for (const step of work) events.push(...step(b));
    for (const event of events) applyEvent(state, event);
    const view = projectSession(state);
    if (explained)
      view.explained = {
        model: 'a-model',
        what: { summary: 'Adds the discount.', currently: 'Two tests fail.' },
        why: { summary: '', lanes: [], chain: [] },
        how: { steps: [] },
        ...explained,
      } as unknown as NonNullable<typeof view.explained>;
    return renderReport(view, {
      width: 100,
      project: 'shop',
      agent: 'A',
      status: 'idle',
      cwd: root,
    });
  };

  it('marks a pass from before the last edit, and gives it no tick', () => {
    expect(show([TESTS, A])).toContain('? test 12 / 12  (passed before the latest changes)');
  });

  it('says what is known of the coverage of a pass: a part only, or nothing', () => {
    const passes = (command: string) => (b: EventBuilder) =>
      b.command('part', command, ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n', {
        exitCode: 0,
      });
    expect(show([A, passes('npx vitest run src/a.test.ts')])).toContain(
      'test 12 / 12  (a part only)',
    );
    const script = show([A, passes('sh scripts/check.sh')]);
    expect(script).toContain('test 12 / 12  (coverage not known)');
    expect(script).not.toContain('a part only');
  });

  it('says that an explanation is older than the last edit or the last check', () => {
    expect(show([A], { basedOnSeq: 1000 })).toContain('Now: Two tests fail.');
    for (const [work, says] of [
      [[A, B], '2 files changed after it was written.'],
      [[TESTS], 'a check ran after it was written.'],
    ] as const) {
      const old = show([...work], { basedOnSeq: 0 });
      expect(old).toContain(`Out of date: ${says}`);
      expect(old).toContain('When it was written: Two tests fail.');
      expect(old).not.toContain('Now:');
    }
  });

  it('calls the time from the first to the last event a span', () => {
    expect(show([A])).toMatch(/^Span: {5}/m);
    expect(show([A])).not.toContain('Run time');
  });
});

describe('check-session', () => {
  const session = (folder: string, id: string) => ({ id, cwd: folder });

  it('never answers with the session of another project', async () => {
    const [here, other] = [join(root, 'api'), join(root, 'web')];
    for (const folder of [here, other]) mkdirSync(join(folder, '.git'), { recursive: true });
    mkdirSync(join(here, 'src'), { recursive: true });
    const sessions = [session(other, 'other'), session(root, 'above')];
    expect(selectSessionForCwd(sessions, here)).toBeUndefined();
    const own = [...sessions, session(join(here, 'src'), 'own')];
    expect(selectSessionForCwd(own, here)?.id).toBe('own');
    expect(selectSessionForCwd(own, join(here, 'src'))?.id).toBe('own');
    // From the folder above, which is no repository, a session below it is another project's too.
    expect(selectSessionForCwd([session(other, 'other')], root)).toBeUndefined();

    let printed = '';
    const code = await runCheckSessionCommand(
      undefined,
      ['check-session', '--fail-on-drift'],
      { home, cwd: here },
      { out: (text) => (printed += text), err: (text) => (printed += text) },
    );
    expect([code, printed]).toEqual([
      1,
      'No session is recorded for this folder. Name one with its id.\n',
    ]);
  });

  it('prints no control and no direction character of a session', async () => {
    const id = 'claude-code:hostile';
    const turned = String.fromCharCode(0x202e);
    const b = new EventBuilder(id);
    const events = [
      b.sessionStarted(root),
      b.turnStarted('Add it'),
      ...b.edit('h1', join(root, `a\u001b[2J${turned}.ts`), 1, 0),
      ...b.command('h2', `npx vitest run \u001b]52;c;eA==\u0007${turned}`, FAIL, { exitCode: 1 }),
      b.turnEnded('Done.'),
    ];
    const state = createInitialState({
      sessionId: id,
      provider: 'claude-code',
      providerSessionId: 'hostile',
    });
    for (const event of events) applyEvent(state, event);
    store.insertEvents(events);
    store.upsertSession(summarizeSession(state));
    const { printed } = await checkSession(id);
    expect(printed).toContain('npx vitest run');
    expect(printed.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
  });

  it.each([
    ['ended weeks ago', 21 * 24 * 60, []],
    ['works now', 0, ['claude-code:peer']],
  ])('a session on the same file that %s', (_name, minutesAgo, collides) => {
    const other = mkdtempSync(join(tmpdir(), 'salidium-peers-'));
    const db = new SqliteStore(daemonPaths(other).db);
    const states = ['peer', 'mine'].map((name) => {
      const id = `claude-code:${name}`;
      const start = Date.now() - (name === 'peer' ? minutesAgo * 60_000 : 0) - 30_000;
      const b = new EventBuilder(id, new Date(start).toISOString());
      const events = [b.sessionStarted(root), b.turnStarted('Add it'), ...A(b)];
      const state = createInitialState({
        sessionId: id,
        provider: 'claude-code',
        providerSessionId: name,
      });
      for (const event of events) applyEvent(state, event);
      db.insertEvents(events);
      db.upsertSession(summarizeSession(state));
      return state;
    });
    db.close();
    const mine = states[1];
    if (!mine) throw new Error('no session');
    const found = resolveLocalSessionUnderstanding(other, mine);
    expect(found.concurrentCollisions.map((peer) => peer.sessionId)).toEqual(collides);
    expect(found.crossLaneOverlaps.map((peer) => peer.sessionId)).toEqual(['claude-code:peer']);
    rmSync(other, { recursive: true, force: true });
  });
});
