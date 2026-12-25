import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, createInitialState, projectSession, summarizeSession } from '@salidium/core';
import { recordedLines, rowOf, wordsIn } from '@salidium/core/facts';
import { EventBuilder } from '@salidium/core/testing';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '@salidium/core/testing/examplePages';
import {
  type DaemonHandle,
  daemonPaths,
  SqliteStore,
  startDaemon,
  storedPage,
} from '@salidium/daemon';
import type { SessionLines, SessionPage, StoredEvent } from '@salidium/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exampleEvents } from '../../core/src/testing/examplePagesEvents.ts';
import type { CheckSessionResult } from './commands/checkSession.ts';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-one-verdict-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const {
  loadRunState,
  resolveLocalSessionUnderstanding,
  runCheckSessionCommand,
  selectSessionForCwd,
} = await import('./commands/checkSession.ts');
const { runShowCommand } = await import('./commands/ingest.ts');
const { handleMcpRequestAsync } = await import('./commands/mcp.ts');
const { pageText } = await import('./pageText.ts');

/**
 * Twenty-one stored sessions and the examples of the page, read by the page, the list,
 * `salidium show`, `check-session` and the tool for agents, without a daemon and then with one.
 * Every reader has its own way from the store to the words, so each session goes through all.
 */

const PASS = '      Tests  12 passed (12)\n';
const FAIL = '      Tests  2 failed | 10 passed (12)\n';
type Work = (b: EventBuilder) => StoredEvent[];
let calls = 0;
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

/** Two examples can show the same session, so each is stored under its own name. */
const idOf = (name: ExampleName) => `${examplePages[name].page.id}-${name}`;
const EXAMPLES = Object.keys(examplePages) as ExampleName[];
const ALL = [
  ...SESSIONS.map(([name], i) => [name, `claude-code:s${i}`] as const),
  ...EXAMPLES.map((name) => [`the example ${name}`, idOf(name)] as const),
];

function record(id: string, events: readonly StoredEvent[], cwd?: string): void {
  const [provider = '', providerSessionId = ''] = id.split(':');
  const state = createInitialState({ sessionId: id, provider, providerSessionId, cwd });
  for (const event of events) applyEvent(state, event);
  store.insertEvents([...events]);
  store.upsertSession(summarizeSession(state));
}

beforeAll(() => {
  // The commands take the time of the computer, and so does the daemon.
  vi.useFakeTimers({
    now: Date.parse(EXAMPLE_NOW),
    toFake: ['Date'],
  });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  root = join(realpathSync(home), 'shop');
  mkdirSync(root);
  store = new SqliteStore(daemonPaths(home).db);
  SESSIONS.forEach(([, work], i) => {
    const id = `claude-code:s${i}`;
    const b = new EventBuilder(id);
    const events = [b.sessionStarted(root), b.turnStarted('Add the discount')];
    for (const step of work) events.push(...step(b));
    events.push(b.turnEnded('Done.'), b.sessionEnded());
    record(id, events);
  });
  for (const name of EXAMPLES)
    record(
      idOf(name),
      exampleEvents(name).map((event) => ({
        ...event,
        id: `${event.id}-${name}`,
        sessionId: idOf(name),
      })),
      examplePages[name].page.cwd,
    );
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  store.close();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
  delete process.env.SALIDIUM_HOME;
});

async function checkSession(id: string, ...flags: string[]) {
  let printed = '';
  const io = { out: (text: string) => (printed += text), err: (text: string) => (printed += text) };
  const code = await runCheckSessionCommand(id, ['check-session', id, ...flags], { home }, io);
  return { code, printed };
}

async function askAgent(sessionId: string) {
  const answer = (await handleMcpRequestAsync(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'salidium_check_session', arguments: { sessionId } },
    },
    home,
  )) as { result: { content: { text: string }[]; structuredContent: CheckSessionResult } };
  return { text: answer.result.content[0]?.text ?? '', result: answer.result.structuredContent };
}

/** One space for every blank and every line break, so that a line counts where it was broken too. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The lines of the page that a text leaves out. */
function leftOut(page: SessionPage, text: string): string[] {
  const lines = recordedLines(wordsIn(undefined, Date.now()), page).flatMap((line) =>
    line.split('\n'),
  );
  expect(lines.length).toBeGreaterThan(2);
  return lines.map(flat).filter((line) => !flat(text).includes(line));
}

/** The reasons under the sentence with the exit code, or none. */
function reasonsIn(text: string, drift: string): string[] {
  const lines = text.split('\n');
  const from = lines.findIndex((line) => line.startsWith(`${drift}, for `));
  if (from < 0) return [];
  const end = lines.indexOf('', from);
  return lines.slice(from + 1, end < 0 ? undefined : end).filter(Boolean);
}

/** Words of a verdict that no reader of the page says. */
const JUDGMENT =
  /VERIFIED|\bLEFT\b|REVIEW|Nothing needs you|Nothing is open|\[(?:VERIFY|FIX)\]|[✓✕◐]/;

describe('without a daemon', () => {
  it('has twenty-one sessions beside the examples', () => {
    expect(SESSIONS).toHaveLength(21);
  });

  it.each(ALL)('says the sentences of the page and names the reasons: %s', async (_name, id) => {
    const read = await storedPage(home, id);
    if (!read) throw new Error('not stored');
    const { page } = read;
    const plain = await checkSession(id);
    const strict = await checkSession(id, '--fail-on-drift');
    const json = await checkSession(id, '--fail-on-drift', '--json');
    const tool = await askAgent(id);
    for (const text of [plain.printed, strict.printed, tool.text]) {
      expect(leftOut(page, text)).toEqual([]);
      expect(text).not.toMatch(JUDGMENT);
    }

    const { hasDrift } = JSON.parse(json.printed) as CheckSessionResult;
    expect([plain.code, strict.code, json.code]).toEqual(hasDrift ? [0, 2, 2] : [0, 0, 0]);
    const reasons = reasonsIn(strict.printed, 'Exit code 2');
    expect(reasons.length > 0).toBe(hasDrift);
    expect(reasonsIn(plain.printed, 'Exit code 0, and 2 with --fail-on-drift')).toEqual(reasons);
    expect(reasonsIn(tool.text, 'hasDrift is true')).toEqual(reasons);
    expect(strict.printed.match(/^Exit code \d/gm)).toEqual([`Exit code ${strict.code}`]);
    expect(plain.printed.match(/^Exit code \d/gm)).toEqual(['Exit code 0']);
    expect(tool.text.match(/^hasDrift is \w+/gm)).toEqual([`hasDrift is ${hasDrift}`]);
    expect(tool.result).toEqual(JSON.parse(json.printed));
  });

  it.each(SESSIONS.map(([name, , says, words], i) => [name, says, words, i] as const))(
    'keeps the fields of the answer for scripts: %s: %s',
    async (_name, says, words, i) => {
      const id = `claude-code:s${i}`;
      const read = loadRunState(home, id);
      if (!read) throw new Error('not stored');

      const { verdict, ...view } = projectSession(read);
      const sentence = `${verdict.headline}. ${verdict.because ?? ''}`;
      const tone = { fail: 'fail', open: 'attention', pass: 'pass', nothing: 'neutral' }[says];
      expect([verdict.tone, sentence]).toEqual([tone, expect.stringContaining(words)]);

      const state = { fail: 'failed', open: 'unchecked', pass: 'verified', nothing: 'read-only' };
      const listed = view.changes.files.length > 0 || says === 'fail' ? state[says] : 'read-only';
      expect(store.getSession(id)?.trust?.state).toBe(listed);
      expect(summarizeSession(read).trust?.state).toBe(listed);

      const json = await checkSession(id, '--json', '--fail-on-drift');
      const result = JSON.parse(json.printed) as CheckSessionResult;
      expect(result.verdict).toEqual(verdict);
      expect(result.openFailures.length > 0).toBe(says === 'fail');
      expect(json.code).toBe(says === 'fail' || says === 'open' ? 2 : 0);
    },
  );
});

describe('beside a daemon', () => {
  let daemon: DaemonHandle;
  /** What `check-session` prints for each session while no daemon runs. */
  const alone = new Map<string, string>();
  beforeAll(async () => {
    for (const [, id] of ALL) alone.set(id, (await checkSession(id)).printed);
    daemon = await startDaemon({
      home,
      userHome: home,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    // Until it has caught up, it can need longer for an answer than the command waits.
    const linesWithout = async () => {
      const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/rows`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      const { sessions } = (await answer.json()) as SessionLines;
      return ALL.filter(([, id]) => !sessions.find((one) => one.id === id)?.row).length;
    };
    const caughtUp = async () => expect(await linesWithout()).toBe(0);
    await vi.waitFor(caughtUp, { timeout: 60_000, interval: 200 });
  }, 90_000);
  afterAll(() => daemon.stop());

  async function show(id: string) {
    let printed = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed += String(chunk);
      return true;
    });
    const code = await runShowCommand(id, ['show', id, '--width=100']);
    vi.restoreAllMocks();
    return { code, printed };
  }

  it.each(ALL)('says the same words as out of the store: %s', async (_name, id) => {
    const read = await storedPage(home, id);
    if (!read) throw new Error('not stored');
    const { page } = read;
    const { code, printed } = await show(id);
    expect(code).toBe(0);
    expect(leftOut(page, printed)).toEqual([]);
    expect(printed).toBe(pageText(page, { width: 100 }));
    expect(printed).not.toMatch(JUDGMENT);
    expect((await checkSession(id)).printed).toBe(alone.get(id));

    const row = async () => {
      const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/rows`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      const { sessions } = (await answer.json()) as SessionLines;
      return sessions.find((one) => one.id === id)?.row;
    };
    await expect.poll(row).toEqual(JSON.parse(JSON.stringify(rowOf(page))));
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

  /** Both ways to the same answer, each with the word for a reason that it uses. */
  const READERS = [
    ['the command', (id: string) => checkSession(id, '--fail-on-drift').then((a) => a.printed)],
    ['the tool', (id: string) => askAgent(id).then((a) => a.text)],
  ] as const;

  it.each(READERS)('tells one moment when a run ends while it is made: %s', async (name, ask) => {
    const id = `claude-code:racing ${name}`;
    const b = new EventBuilder(id);
    record(id, [b.sessionStarted(root), b.turnStarted('Add it'), ...A(b), ...TESTS(b)]);
    const answer = ask(id);
    // The first part of the answer is read. It now waits for the other sessions of the project.
    store.insertEvents(FAILED(b));
    const text = await answer;
    expect(text).toContain('10 passed, 2 failed');
    expect(text).toContain('This check failed and has not passed since: npx vitest run');
    expect(text).not.toContain('found none of these');
  });

  it.each(READERS)('keeps its reasons when an old entry is damaged: %s', async (name, ask) => {
    const id = `claude-code:damaged ${name}`;
    const b = new EventBuilder(id);
    const events = [b.sessionStarted(root), b.turnStarted('Add it'), ...A(b), ...FAILED(b)];
    record(id, events);
    const read = loadRunState(home, id);
    if (!read) throw new Error('not stored');
    store.saveCheckpoint(id, read.latestSeq, read.reducerVersion, read);
    const db = new DatabaseSync(daemonPaths(home).db);
    db.prepare("UPDATE events SET json = '{broken' WHERE session_id = ? AND seq = 1").run(id);
    db.close();
    const lines = (await ask(id)).split('\n');
    expect(lines.slice(0, 2)).toEqual([
      `Session ${id}`,
      'The recorded lines are missing here: an entry of this session is damaged. What follows comes from its last saved state.',
    ]);
    expect(lines).toContainEqual(expect.stringContaining('This check failed and has not passed'));
  });

  it.each(READERS)('answers beside a session that is damaged: %s', async (name, ask) => {
    const beside = `claude-code:damaged beside ${name}`;
    const b = new EventBuilder(beside);
    record(beside, [b.sessionStarted(root), b.turnStarted('Add it'), ...A(b)]);
    const db = new DatabaseSync(daemonPaths(home).db);
    db.prepare("UPDATE events SET json = '{broken' WHERE session_id = ? AND seq = 1").run(beside);
    db.close();
    try {
      const id = `claude-code:whole ${name}`;
      const c = new EventBuilder(id);
      record(id, [c.sessionStarted(root), c.turnStarted('Add it'), ...A(c), ...FAILED(c)]);
      expect(await ask(id)).toContain('This check failed and has not passed since');
    } finally {
      store.forgetSession(beside);
    }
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
