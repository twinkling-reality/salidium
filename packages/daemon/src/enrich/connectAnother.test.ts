import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REDACTION_VERSION } from '@salidium/core';
import type { Ask, Heard, SessionPage, SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon, writeSettings } from '../daemon.ts';
import { PageTables } from '../storage/pageTables.ts';
import { SECRET, STAND_IN } from './__fixtures__/standIn.ts';
import { rulesNumber } from './connectAnother.ts';

// What waits for room on the disk looks again at once.
vi.mock('../sessions/rest.ts', async (original) => ({
  ...(await original<typeof import('../sessions/rest.ts')>()),
  FULL_DISK_POLL_MS: 20,
}));

/*
 * The whole way with the real daemon: sessions come in through the files and hooks of Claude Code,
 * the press is a request, and a stand-in answers in the place of the program.
 */
vi.setConfig({ testTimeout: 60_000 });
const WAIT = { timeout: 20_000, interval: 20 };

const ONE = '11111111-2222-4333-8444-555555555555';
const TWO = '22222222-2222-4333-8444-555555555555';
const idOf = (session: string) => `claude-code:${session}`;

let root: string;
let home: string;
let folder: string;
let environment: NodeJS.ProcessEnv;
let daemon: DaemonHandle | undefined;

const files = () => join(root, 'home', '.claude', 'projects', '-work-project');
const fileOf = (session: string) => join(files(), `${session}.jsonl`);
const asked = () => (existsSync(join(home, 'asked')) ? readdirSync(join(home, 'asked')) : []);

interface Call {
  args: string[];
  cwd: string;
  input: string;
  conversation: string;
  pid: number;
}
const notes = (): Array<[string, unknown]> =>
  existsSync(environment.NOTES as string)
    ? readFileSync(environment.NOTES as string, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
const calls = () => notes().flatMap(([what, value]) => (what === 'call' ? [value as Call] : []));
const noted = (what: string) =>
  vi.waitFor(() => expect(notes().map(([is]) => is)).toContain(what), WAIT);
const runs = (pid: number | undefined) => {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
};
const isGone = (call: Call | undefined) =>
  vi.waitFor(() => expect([call?.pid !== undefined, runs(call?.pid)]).toEqual([true, false]), WAIT);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-press-')));
  home = join(root, 'salidium');
  folder = join(root, 'work', 'project');
  for (const dir of [folder, home, join(root, 'bin'), files()]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'bin', 'claude'), STAND_IN);
  chmodSync(join(root, 'bin', 'claude'), 0o700);
  environment = { PATH: join(root, 'bin'), NOTES: join(root, 'notes'), STAND_IN: 'answers' };
  // The daemon writes no summary here, whatever is chosen.
  vi.stubEnv('SALIDIUM_EXPLAINER', 'off');
  writeSettings(home, {
    explainerCadence: 'turn',
    explainerBackend: 'auto',
    explainerModel: null,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon?.stop();
  daemon = undefined;
  vi.unstubAllEnvs();
  for (const { pid } of calls())
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // It is gone, as it should be.
    }
  rmSync(root, { recursive: true, force: true });
});

async function start(more: Parameters<typeof startDaemon>[0] = {}): Promise<void> {
  daemon = await startDaemon({
    home,
    userHome: join(root, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
    askAnother: { environment, platform: 'darwin' },
    ...more,
  });
}

function call(path: string, method = 'GET', body?: object, more = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${daemon?.token}`,
      'Content-Type': 'application/json',
      ...more,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const of = (session: string, rest = '') =>
  `/api/sessions/${encodeURIComponent(idOf(session))}${rest}`;
/** Its page, undefined when there is no such session. */
async function pageOf(session: string): Promise<SessionPage | undefined> {
  const res = await call(of(session, '/page'));
  return res.status === 200 ? ((await res.json()) as SessionPage) : undefined;
}
const press = async (session: string, method = 'POST') => {
  const res = await call(of(session, '/another-agent'), method);
  return [res.status, ...(res.status === 409 ? [((await res.json()) as Ask).because] : [])];
};
/** Waits until the page of a session says something. */
const until = (session: string, isThere: (page: SessionPage) => unknown) =>
  vi.waitFor(async () => {
    const page = await pageOf(session);
    expect(page && isThere(page)).toBeTruthy();
    return page as SessionPage;
  }, WAIT);
/** With its file: a hook can be faster than that, and the store learns its name after its entries. */
const isAnswered = (requests: number) => (page: SessionPage) =>
  page.state === 'answered' && page.requests === requests && page.ask.file !== undefined;
const lines = async () =>
  ((await (await call('/api/sessions/rows')).json()) as { sessions: SessionSummary[] }).sessions;

let time = 0;
/** One line of the file in which Claude Code records a session. */
function record(session: string, turn: string, more: object): string {
  time = Math.max(time + 1, Date.now());
  return `${JSON.stringify({
    cwd: folder,
    sessionId: session,
    version: '2.1.346',
    gitBranch: 'main',
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: false,
    uuid: `${session}-${time}`,
    parentUuid: null,
    timestamp: new Date(time).toISOString(),
    promptId: turn,
    ...more,
  })}\n`;
}
const says = (session: string, turn: string, content: object, stop: string) =>
  record(session, turn, {
    type: 'assistant',
    requestId: `r${time}`,
    message: {
      model: 'claude-opus-5-6',
      id: `m${time}`,
      type: 'message',
      role: 'assistant',
      content: [content],
      stop_reason: stop,
      usage: { input_tokens: 2, output_tokens: 10 },
    },
  });
const edits = (session: string, turn: string, filePath: string) => {
  const patch = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] };
  const input = { file_path: filePath, old_string: 'old', new_string: 'new' };
  const tool = { type: 'tool_use', id: `call-${filePath}`, name: 'Edit', input };
  const result = { type: 'tool_result', tool_use_id: tool.id, content: 'ok' };
  return (
    says(session, turn, tool, 'tool_use') +
    record(session, turn, {
      type: 'user',
      message: { role: 'user', content: [result] },
      toolUseResult: { filePath, oldString: 'old', newString: 'new', structuredPatch: [patch] },
    })
  );
};

/** A request and its answer, as Claude Code writes them down. */
function works(session: string, turn: string, request: string, changed: string[] = []): void {
  appendFileSync(
    fileOf(session),
    record(session, turn, { type: 'user', message: { role: 'user', content: request } }) +
      changed.map((path) => edits(session, turn, path)).join('') +
      says(session, turn, { type: 'text', text: `Done with ${turn}.` }, 'end_turn'),
  );
}
const stops = (session: string, turn: string) =>
  call('/hooks/claude-code', 'POST', {
    session_id: session,
    transcript_path: fileOf(session),
    cwd: folder,
    hook_event_name: 'Stop',
    prompt_id: turn,
    last_assistant_message: `Done with ${turn}.`,
  });
/** A hook brings the request before the file does. */
const begins = (session: string, turn: string, prompt: string) =>
  call('/hooks/claude-code', 'POST', {
    session_id: session,
    transcript_path: fileOf(session),
    cwd: folder,
    hook_event_name: 'UserPromptSubmit',
    prompt_id: turn,
    prompt,
  });
/** The same, in a daemon that runs. */
async function goesOn(session: string, n: number): Promise<SessionPage> {
  works(session, `p${n}`, `Request number ${n}`);
  await stops(session, `p${n}`);
  return until(session, isAnswered(n));
}

describe('a press on "Ask another agent"', () => {
  it('has the answer come to its request, and leaves nothing else behind', async () => {
    await start();
    // A hook brings the request first, and a long one without its middle. The file has all of it.
    const request = `Rename every key.${' And look.'.repeat(400)} THE MIDDLE.${' And look.'.repeat(400)}`;
    writeFileSync(fileOf(ONE), '');
    await begins(ONE, 'p1', request);
    await until(ONE, ({ state }) => state === 'works');
    works(ONE, 'p1', request, [
      join(folder, 'src/keys.ts'),
      join(folder, 'web/.env.local'),
      join(root, 'elsewhere/notes.md'),
    ]);
    await stops(ONE, 'p1');
    const before = await until(ONE, isAnswered(1));
    expect(before.ask).toEqual({ can: 'start', file: fileOf(ONE) });
    expect(before.files).toMatchObject({ closed: 1, outside: { files: 1 } });

    environment.STAND_IN = 'hostile';
    expect(await press(ONE)).toEqual([202]);
    // The list learns of it, though no entry came and nobody has the page open.
    await vi.waitFor(
      async () => expect((await lines())[0]?.row?.asked?.first).toContain('One'),
      WAIT,
    );
    const { turns, ask } = await until(ONE, (page) => page.turns.at(-1)?.heard);
    const heard = turns.at(-1)?.heard as Heard;
    expect(heard).toMatchObject({ program: 'Claude Code', model: 'claude-sonnet-5-6' });
    expect(heard.text).toContain('One');
    expect(heard.text).not.toContain(SECRET);
    expect(ask.state).toBeUndefined();

    const [{ args, cwd, input, conversation } = {} as Call, ...others] = calls();
    expect(others).toEqual([]);
    expect(cwd).toBe(folder);
    expect(conversation).toContain('THE MIDDLE.');
    expect(conversation).toContain('Done with p1.');
    expect(input).toContain('web/.env.local');
    expect(input).toContain(join(root, 'elsewhere/notes.md'));
    expect(input).not.toContain('src/keys.ts');
    expect(asked()).toEqual([]);

    // Its own session is refused, also when the program records it in spite of its flags.
    const own = args[args.indexOf('--session-id') + 1] as string;
    const comesNot = async () => {
      works(own, 'p1', 'An AI agent worked for me');
      await stops(own, 'p1');
      works(TWO, 'p1', 'Something else');
      await stops(TWO, 'p1');
      await until(TWO, ({ state }) => state === 'answered');
      expect(await pageOf(own)).toBeUndefined();
      expect((await lines()).map(({ id }) => id).sort()).toEqual([ONE, TWO].map(idOf));
      expect(daemon?.collectionStatus().gaps).toMatchObject({ active: [], recovered: [] });
    };
    await comesNot();
    await daemon?.stop();
    await start();
    await comesNot();
    // A new request brings the question back, and the old answer stays at its own.
    const next = await goesOn(ONE, 2);
    expect(next.ask.can).toBe('start');
    expect(next.turns.map((turn) => turn.heard?.model)).toEqual(['claude-sonnet-5-6', undefined]);
  });

  it('gives no value away that the session hid later, and shows none in the answer', async () => {
    const value = 'mango-Wq8821k';
    Object.assign(environment, { STAND_IN: 'repeats', REPEATS: value });
    await start();
    writeFileSync(fileOf(ONE), '');
    works(ONE, 'p1', `Why does ${value} not work?`);
    works(ONE, 'p2', `It is set as API_TOKEN=${value} there`);
    await stops(ONE, 'p2');
    await until(ONE, isAnswered(2));
    expect(await press(ONE)).toEqual([202]);
    const { turns } = await until(ONE, (page) => page.turns.at(-1)?.heard);
    expect(turns.at(-1)?.heard?.text).toBe('It signs in with [SECRET#1] there.');
    expect(calls()[0]?.conversation).toContain('Why does [SECRET#1] not work?');
    expect(
      JSON.stringify(calls().map(({ input, conversation }) => [input, conversation])),
    ).not.toContain(value);
  });

  it('is stopped from the page of the next request, and nothing of it stays', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    expect(await press(ONE)).toEqual([202]);
    await noted('waits');
    const looking = await until(ONE, ({ ask }) => ask.state === 'looking');
    expect(await press(ONE)).toEqual([409, 'busy']);

    const { ask } = await goesOn(ONE, 2);
    expect(ask).toEqual({
      can: 'start',
      because: 'busy',
      since: looking.ask.since,
      file: fileOf(ONE),
    });
    expect(await press(ONE, 'DELETE')).toEqual([204]);
    const after = await until(ONE, (page) => !page.ask.because);
    expect(after.ask).toEqual({ can: 'start', file: fileOf(ONE) });
    expect(after.turns.map(({ heard }) => heard)).toEqual([undefined, undefined]);
    expect(notes().map(([what]) => what)).toContain('term');
    await isGone(calls()[0]);
    expect(asked()).toEqual([]);
  });

  it('is told while the agent works on the next request, and can be stopped there', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    expect(await press(ONE)).toEqual([202]);
    await noted('waits');
    const { since } = (await until(ONE, ({ ask }) => ask.state === 'looking')).ask;
    await begins(ONE, 'p2', 'Request number 2');
    const atWork = await until(ONE, ({ state }) => state === 'works');
    expect(atWork.ask).toEqual({ can: 'none', since, request: 1 });
    expect(await press(ONE, 'DELETE')).toEqual([204]);
    await isGone(calls()[0]);
    const { state, ask } = await until(ONE, (page) => !page.ask.since);
    expect([state, ask]).toEqual(['works', { can: 'none' }]);
  });

  it('answers one at a time, and tells a page that waits when the place is free', async () => {
    works(ONE, 'p1', 'Request number 1');
    works(TWO, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    await until(TWO, isAnswered(1));
    environment.STAND_IN = 'slow';
    expect(await press(ONE)).toEqual([202]);
    const waiting = await until(TWO, ({ ask }) => ask.because === 'busy');
    expect(waiting.ask).toEqual({ can: 'start', because: 'busy', file: fileOf(TWO) });
    expect(await press(TWO)).toEqual([409, 'busy']);
    // The second session cannot stop the question of the first one.
    expect(await press(TWO, 'DELETE')).toEqual([204]);
    expect((await pageOf(ONE))?.ask.state).toBe('looking');

    const announced: string[] = [];
    daemon?.registry.subscribeAnnouncements(({ id }) => announced.push(id));
    expect(await press(ONE, 'DELETE')).toEqual([204]);
    await until(ONE, ({ ask }) => ask.failed === 'stopped');
    expect(announced).toEqual(expect.arrayContaining([ONE, TWO].map(idOf)));
    environment.STAND_IN = 'answers';
    expect(await press(TWO)).toEqual([202]);
    await until(TWO, (page) => page.turns[0]?.heard);
  });

  it.each([
    ['its session', () => call(of(ONE), 'DELETE')],
    [
      'every session',
      () =>
        call('/api/operations/storage/delete', 'POST', { scope: { kind: 'all' } }).then(
          (res) => res,
        ),
    ],
  ])('ends when %s is deleted while the agent looks', async (_, remove) => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    await press(ONE);
    await noted('waits');
    expect(asked()).toHaveLength(1);
    expect((await remove()).status).toBe(200);
    await isGone(calls()[0]);
    await vi.waitFor(() => expect(asked()).toEqual([]), WAIT);
    expect(await pageOf(ONE)).toBeUndefined();
    // The place is free again, once all that was started is gone.
    works(TWO, 'p1', 'Request number 1');
    await stops(TWO, 'p1');
    await until(TWO, (page) => isAnswered(1)(page) && !page.ask.because);
    environment.STAND_IN = 'answers';
    expect(await press(TWO)).toEqual([202]);
    await until(TWO, (page) => page.turns[0]?.heard);
    await daemon?.stop();
    const db = new DatabaseSync(join(home, 'salidium.db'), { readOnly: true });
    const answers = db.prepare('SELECT session_id AS id FROM session_answers').all();
    db.close();
    expect(answers.map(({ id }) => id)).toEqual([idOf(TWO)]);
  });

  it('ends with the daemon, and a daemon that was killed leaves nothing to the next one', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    await press(ONE);
    await noted('waits');
    await daemon?.stop();
    expect(runs(calls()[0]?.pid)).toBe(false);
    expect(asked()).toEqual([]);

    mkdirSync(join(home, 'asked', 'left-over'), { recursive: true });
    writeFileSync(join(home, 'asked', 'left-over', 'conversation.txt'), 'Rename every key.');
    await start();
    expect(asked()).toEqual([]);
    expect((await until(ONE, isAnswered(1))).ask).toEqual({ can: 'start', file: fileOf(ONE) });
  });

  it.each(['late', 'deaf'])(
    'leaves no text when the daemon stops and the agent is %s',
    async (mode) => {
      works(ONE, 'p1', 'Request number 1');
      await start();
      await until(ONE, isAnswered(1));
      environment.STAND_IN = mode;
      await press(ONE);
      await noted('waits');
      expect(asked()).toHaveLength(1);
      // Whether the question has removed its own text by then is chance. This one nobody removes.
      writeFileSync(join(home, 'asked', 'left-over'), 'Rename every key.');
      await daemon?.stop();
      expect(runs(calls()[0]?.pid)).toBe(false);
      expect(asked()).toEqual([]);
    },
  );

  it('starts no agent when the daemon stops while the conversation is being written', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    const registry = daemon?.registry as DaemonHandle['registry'];
    const { eventsAfter } = registry;
    let stopped: Promise<void> | undefined;
    vi.spyOn(registry, 'eventsAfter').mockImplementation((...which) => {
      if (asked().length) stopped ??= daemon?.stop();
      return eventsAfter.apply(registry, which);
    });
    await press(ONE);
    await vi.waitFor(() => expect(stopped).toBeDefined(), WAIT);
    await stopped;
    expect(calls()).toEqual([]);
    expect(asked()).toEqual([]);
  });

  it('ends when "Local only" is chosen among the settings of the operation', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    await press(ONE);
    await noted('waits');
    const { config } = (await (await call('/api/operations')).json()) as {
      config: { revision: number };
    };
    const chosen = await call(
      '/api/operations/config',
      'PUT',
      { explainer: { cadence: 'off' } },
      { 'If-Match': String(config.revision) },
    );
    expect(chosen.status).toBe(200);
    await isGone(calls()[0]);
    const { ask } = await until(ONE, (page) => page.ask.state === 'failed');
    expect(ask).toMatchObject({ can: 'copy', because: 'no-calls', failed: 'stopped' });
  });

  it('is not offered in the mode "Local only", which also ends a question', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    environment.STAND_IN = 'slow';
    await press(ONE);
    await noted('waits');
    const choose = (cadence: string) => call('/api/settings/explainer', 'PUT', { cadence });
    expect((await choose('off')).status).toBe(200);
    await isGone(calls()[0]);
    const { ask } = await until(ONE, (page) => page.ask.state === 'failed');
    expect(ask).toMatchObject({ can: 'copy', because: 'no-calls', failed: 'stopped' });
    expect(await press(ONE)).toEqual([409, 'no-calls']);
    expect((await choose('turn')).status).toBe(200);
    expect((await pageOf(ONE))?.ask.can).toBe('start');
    // A model on this computer is called, so the first reason would be untrue.
    const local = { backend: 'ollama', model: 'made-up:1b' };
    expect((await call('/api/settings/explainer', 'PUT', local)).status).toBe(200);
    expect((await pageOf(ONE))?.ask).toMatchObject({ can: 'copy', because: 'local-only' });
    expect(await press(ONE)).toEqual([409, 'local-only']);
    await choose('off');
    expect((await pageOf(ONE))?.ask).toMatchObject({ can: 'copy', because: 'no-calls' });
    expect(calls()).toHaveLength(1);
  });

  it('is offered by a daemon as it is shipped, and starts nothing until somebody presses', async () => {
    works(ONE, 'p1', 'Request number 1');
    vi.stubEnv('PATH', environment.PATH);
    vi.stubEnv('NOTES', environment.NOTES);
    vi.stubEnv('STAND_IN', 'answers');
    vi.stubEnv('SALIDIUM_EXPLAINER', undefined);
    writeSettings(home, {
      explainerCadence: 'session',
      explainerBackend: 'codex',
      explainerModel: null,
    });
    daemon = await startDaemon({
      home,
      userHome: join(root, 'home'),
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 30,
      logLevel: 'silent',
    });
    const { ask } = await until(ONE, isAnswered(1));
    const isMac = process.platform === 'darwin';
    expect(ask).toEqual({
      ...(isMac ? { can: 'start' } : { can: 'copy', because: 'not-here' }),
      file: fileOf(ONE),
    });
    expect(await press(ONE, 'DELETE')).toEqual([204]);
    expect(calls()).toEqual([]);
  });
});

describe('an answer from before the rules for secrets changed', () => {
  it('has a number that rises with the version of the rules', () => {
    const versions = ['2026-12-24', '2026-12-24.5', '2026-12-24.12', '2026-12-25', '2027-01-01'];
    const numbers = versions.map((version) => rulesNumber(version));
    expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
    expect(Number.isSafeInteger(rulesNumber(REDACTION_VERSION))).toBe(true);
  });

  const older = (turnId: string) => ({
    turnId,
    seq: 1,
    at: new Date().toISOString(),
    seconds: 9,
    program: 'Claude Code',
    text: `The key ${SECRET} stands in the code.`,
    rules: 1,
  });
  const kept = () => daemon?.registry.pages.answers(idOf(ONE))[0];
  const row = () => daemon?.registry.pages.row(idOf(ONE))?.json;
  /** A daemon that stopped with such an answer and with its first words in the row of the list. */
  const hasOlder = async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    await vi.waitFor(() => expect(row()).toBeDefined(), WAIT);
    const written = daemon?.registry.pages.row(idOf(ONE));
    if (!written) throw new Error('no row');
    await daemon?.stop();
    const db = new DatabaseSync(join(home, 'salidium.db'));
    const pages = new PageTables(db);
    pages.writeAnswer(idOf(ONE), older('p1'));
    const said = { first: older('p1').text, points: 0 };
    pages.writeRow(idOf(ONE), {
      ...written,
      json: JSON.stringify({ ...JSON.parse(written.json), asked: said }),
    });
    db.close();
  };

  it('leaves its first words in no row, also when that could not be written at once', async () => {
    await hasOlder();
    const refused = vi.spyOn(PageTables.prototype, 'writeRow').mockImplementation(() => {
      throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    });
    await start();
    await vi.waitFor(() => expect(kept()?.rules).toBe(rulesNumber()), WAIT);
    expect(row() ?? '').not.toContain(SECRET);
    await daemon?.stop();
    refused.mockRestore();
    await start();
    await vi.waitFor(async () => {
      const [line] = await lines();
      expect(line?.row?.asked?.first).toBe(kept()?.text);
    }, WAIT);
  });

  it('is cleaned without another start when the disk was full or the store was held', async () => {
    await hasOlder();
    const { writeAnswer } = PageTables.prototype;
    const codes = [13, 5, 13];
    vi.spyOn(PageTables.prototype, 'writeAnswer').mockImplementation(function (
      this: PageTables,
      ...answer
    ) {
      const errcode = codes.shift();
      if (errcode) throw Object.assign(new Error('not now'), { errcode });
      return writeAnswer.apply(this, answer);
    });
    vi.stubEnv('SALIDIUM_LOG_FILE', join(root, 'log'));
    await start({ logLevel: 'info' });
    await vi.waitFor(() => expect(kept()?.rules).toBe(rulesNumber()), WAIT);
    expect(kept()?.text).not.toContain(SECRET);
    await daemon?.stop();
    const log = readFileSync(join(root, 'log'), 'utf8');
    expect(log.match(/answers of other agents were not cleaned/g)).toHaveLength(1);
  });

  it('is cleaned at the next start, and once', async () => {
    works(ONE, 'p1', 'Request number 1');
    await start();
    await until(ONE, isAnswered(1));
    daemon?.registry.pages.writeAnswer(idOf(ONE), older('p1'));
    await daemon?.stop();
    await start();
    await vi.waitFor(() => expect(kept()?.rules).toBe(rulesNumber()), WAIT);
    expect(kept()?.text).toMatch(/^The key .* stands in the code\.$/);
    expect(kept()?.text).not.toContain(SECRET);
    expect(kept()).toMatchObject({ turnId: 'p1', seconds: 9 });
    await vi.waitFor(async () => {
      const [line] = await lines();
      expect(line?.row?.asked?.first).toBe(kept()?.text);
    }, WAIT);
    expect(daemon?.registry.pages.withOlderAnswers(rulesNumber())).toEqual([]);
  });
});
