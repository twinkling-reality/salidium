import { spawn } from 'node:child_process';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refusedReads } from '@salidium/core';
import type { Heard, SessionPage, StoredEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AskHands,
  type AskOrder,
  askArguments,
  askEnvironment,
  askQuestion,
  createAsker,
  emptyAsked,
  notOffered,
  readAnswer,
  unseenFiles,
} from './askAnother.ts';

// Each test starts a program of its own and waits for what it does, not for a time.
vi.setConfig({ testTimeout: 30_000 });

const SECRET = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
const TURNED = String.fromCharCode(0x202e);

/** In the place of Claude Code. It notes how it was called, then does what STAND_IN says. */
const STAND_IN = `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync, readFileSync, readdirSync, statSync } = require('node:fs');
const note = (what, value) => appendFileSync(process.env.NOTES, JSON.stringify([what, value]) + '\\n');
const args = process.argv.slice(2);
const added = args[args.indexOf('--add-dir') + 1];
const input = readFileSync(0, 'utf8');
note('call', { args, cwd: process.cwd(), input, environment: process.env, pid: process.pid,
  conversation: readFileSync(added + '/' + readdirSync(added)[0], 'utf8'), mode: statSync(added).mode & 0o777 });
const report = (more) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  result: 'I found nothing missing from what you asked for.', session_id: 'x', permission_denials: ['/secret/path'],
  modelUsage: { 'claude-haiku-4-5': { outputTokens: 3 }, 'claude-sonnet-5-6': { outputTokens: 90 } }, ...more });
const end = (text, code) => process.stdout.write(text, () => process.exit(code));
const failed = (more) => end(report({ is_error: true, result: 'words of the program', modelUsage: {}, ...more }), 1);
const wait = () => setInterval(() => {}, 1000);
const modes = {
  answers: () => end(report(), 0),
  slow: () => { process.on('SIGTERM', () => { note('term'); process.exit(143); }); note('waits'); wait(); },
  deaf: () => { process.on('SIGTERM', () => note('term')); note('waits'); wait(); },
  children: () => {
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write(' '); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', () => {
      const other = spawn('/bin/sleep', ['600'], { stdio: 'inherit' });
      note('children', [child.pid, other.pid]);
      end(report(), 0);
    });
  },
  error: () => failed({ api_error_status: 500, api_error_type: 'api_error' }),
  interrupted: () => end(report({ is_error: true }), 0),
  signedOut: () => failed({ api_error_status: null, api_error: 'no_credential' }),
  refusedKey: () => failed({ api_error_status: 401, api_error_type: 'authentication_error' }),
  limit: () => failed({ api_error_status: 429, api_error_type: 'rate_limit_error' }),
  tooLong: () => failed({ api_error_status: 400, api_error: 'prompt_too_long' }),
  noJson: () => end('Done, all is well', 0),
  tooMuch: () => { process.stdout.on('error', () => {}); setInterval(() => process.stdout.write('x'.repeat(65536)), 1); },
  longAnswer: () => end(report({ result: 'x'.repeat(16 * 1024 + 1) }), 0),
  hostile: () => end(report({ result: 'One\\u202eowT \\u001b[31mred\\u200b [a](https://example.com) ${SECRET}' }), 0),
  oldVersion: () => { process.stderr.write("error: unknown option '--restricted'\\n"); process.exit(1); },
};
modes[process.env.STAND_IN]();
`;

let root: string;
let folder: string;
let hands: AskHands & {
  answers: Array<[string, string, Heard]>;
  helpers: string[];
  warned: string[];
};

const notes = () =>
  existsSync(join(root, 'notes'))
    ? readFileSync(join(root, 'notes'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
const noted = (what: string) => notes().find(([name]) => name === what)?.[1];
const waits = () =>
  vi.waitFor(() => expect(notes().map(([what]) => what)).toContain('waits'), 20_000);
const runs = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const event = (kind: string, more: object) =>
  ({
    id: `${kind}-1`,
    sessionId: 's1',
    ts: '2026-12-25T01:02:03.000Z',
    tsSource: 'provider',
    turnId: 't1',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind,
    ...more,
  }) as StoredEvent;

const order = (more: Partial<AskOrder> = {}): AskOrder => ({
  session: { id: 's1', provider: 'claude-code', folder, recorded: true },
  page: {
    cwd: folder,
    ask: { can: 'start' },
    turns: [{ id: 't1', n: 1, added: [], later: [] }],
  } as unknown as SessionPage,
  changedFiles: [],
  ...more,
});

/** Asks once and gives what the page of the session says then. */
async function ask(mode: string, more: Partial<AskOrder> = {}) {
  hands.computer.environment.STAND_IN = mode;
  const asker = createAsker(hands);
  expect(asker.start(order(more))).toBeUndefined();
  expect(asker.state('s1', 't1').state).toBe('looking');
  await vi.waitFor(() => expect(asker.busy()).toBe(false), 20_000);
  return asker.state('s1', 't1');
}
const answer = () => hands.answers[0]?.[2];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-ask-')));
  folder = join(root, 'work', 'project');
  for (const dir of [folder, join(root, 'bin'), join(root, 'home', '.claude')])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'bin', 'claude'), STAND_IN);
  chmodSync(join(root, 'bin', 'claude'), 0o700);
  const answers: Array<[string, string, Heard]> = [];
  const helpers: string[] = [];
  const warned: string[] = [];
  hands = {
    answers,
    helpers,
    warned,
    computer: {
      userHome: join(root, 'home'),
      home: join(root, 'home', '.salidium'),
      environment: { PATH: join(root, 'bin'), NOTES: join(root, 'notes') },
      platform: 'darwin',
    },
    markHelper: (id) => helpers.push(id),
    events: () => [
      event('turn.started', { seq: 4, prompt: 'Rename all keys' }),
      event('agent.message', { seq: 5, text: 'Done.' }),
    ],
    answered: (...all) => answers.push(all),
    changed: vi.fn(),
    warn: (what) => warned.push(what),
  };
});

afterEach(() => {
  // What a test that failed left behind. Each stand-in leads a group of its own.
  for (const [what, value] of notes())
    if (what === 'call')
      try {
        process.kill(-value.pid, 'SIGKILL');
      } catch {
        // It is gone, as it should be.
      }
  rmSync(root, { recursive: true, force: true });
});

describe('the command line', () => {
  it('is the one that was tried against the real program', () => {
    expect(askArguments('5e2f', '/own/asked/1')).toEqual([
      ...'-p --restricted --safe-mode --strict-mcp-config --no-session-persistence'.split(' '),
      ...'--permission-prompts none --session-id 5e2f --tools Read,Grep,Glob'.split(' '),
      ...['--disallowedTools', 'Read(**/.env)', 'Read(**/.envrc)', ...refusedReads().slice(2)],
      ...'--add-dir /own/asked/1 --model sonnet --effort medium --output-format json'.split(' '),
    ]);
  });

  it('keeps how the program signs in, and nothing of another run around the daemon', () => {
    const environment = askEnvironment(
      {
        PATH: join(root, 'bin'),
        HOME: '/h',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_OAUTH_TOKEN: 'made-up',
        CLAUDE_CONFIG_DIR: '/h/c',
        DISABLE_TELEMETRY: '0',
      },
      folder,
    );
    expect(environment).toEqual({
      PATH: join(root, 'bin'),
      HOME: '/h',
      CLAUDE_CODE_OAUTH_TOKEN: 'made-up',
      CLAUDE_CONFIG_DIR: '/h/c',
      SALIDIUM_INTERNAL: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_MAX_RETRIES: '2',
    });
  });
});

describe('asking', () => {
  it('starts the program in the working tree, with the conversation and the question', async () => {
    hands.markHelper = (id) => {
      expect(notes()).toEqual([]);
      hands.helpers.push(id);
    };
    expect(await ask('answers')).toEqual({});
    const call = noted('call');
    const own = call.args[call.args.indexOf('--add-dir') + 1];
    expect(call.args).toEqual(askArguments(hands.helpers[0] ?? '', own));
    expect(call.cwd).toBe(folder);
    expect(call.environment).toMatchObject({
      SALIDIUM_INTERNAL: '1',
      CLAUDE_CODE_MAX_RETRIES: '2',
    });
    expect(own.startsWith(join(root, 'home', '.salidium', 'asked'))).toBe(true);
    expect(call.mode).toBe(0o700);
    expect(call.conversation).toBe(
      '[1] 01:02:03 person says\nRename all keys\n\n[2] 01:02:03 agent says\nDone.\n',
    );
    expect(call.input).toBe(askQuestion(order().page, join(own, 'conversation.txt'), []));
    expect(hands.answers).toEqual([
      [
        's1',
        't1',
        {
          at: expect.any(String),
          seq: 5,
          seconds: expect.any(Number),
          program: 'Claude Code',
          model: 'claude-sonnet-5-6',
          text: 'I found nothing missing from what you asked for.',
        },
      ],
    ]);
    expect(hands.changed).toHaveBeenCalledTimes(2);
    expect(readdirSync(join(root, 'home', '.salidium', 'asked'))).toEqual([]);
  });

  it.each([
    ['error', 'ended'],
    ['interrupted', 'ended'],
    ['signedOut', 'login'],
    ['refusedKey', 'login'],
    ['limit', 'limit'],
    ['tooLong', 'ended'],
    ['noJson', 'ended'],
    ['tooMuch', 'too-long'],
    ['longAnswer', 'too-long'],
  ])('keeps nothing of a program that ends with %s', async (mode, failed) => {
    expect(await ask(mode)).toEqual({ state: 'failed', failed });
    expect(hands.answers).toEqual([]);
    expect(hands.warned).toEqual([]);
    expect(readdirSync(join(root, 'home', '.salidium', 'asked'))).toEqual([]);
  });

  it('shows hidden signs in the answer and takes secrets out of it', async () => {
    await ask('hostile');
    expect(answer()?.text).toContain(
      'One[U+202E]owT [U+001B][31mred[U+200B] [a](https://example.com)',
    );
    expect(answer()?.text).not.toContain(SECRET);
    expect(answer()?.text).not.toContain(TURNED);
  });

  it('remembers a program that does not know the lock, until there is another version', async () => {
    expect(await ask('oldVersion')).toEqual({ state: 'failed', failed: 'ended' });
    const asker = createAsker(hands);
    expect(asker.start(order())).toBe('no-lock');
    appendFileSync(join(root, 'bin', 'claude'), '\n// A later version.\n');
    expect(notOffered(order().session, hands.computer)).toBeUndefined();
  });

  it('ends what the program left running, also what does not react', async () => {
    expect(await ask('children')).toEqual({});
    expect(answer()?.text).toBe('I found nothing missing from what you asked for.');
    const children: number[] = noted('children');
    expect(children).toHaveLength(2);
    await vi.waitFor(() => expect(children.filter(runs)).toEqual([]), 20_000);
  });

  it('gives up after its time', async () => {
    hands.timeoutMs = 1;
    expect(await ask('slow')).toEqual({ state: 'failed', failed: 'time' });
  });

  it.each(['slow', 'deaf'])('ends a %s program when the person presses Stop', async (mode) => {
    hands.computer.environment.STAND_IN = mode;
    const asker = createAsker(hands);
    asker.start(order());
    await waits();
    await asker.stop('s1');
    expect(notes().map(([what]) => what)).toContain('term');
    expect(runs(noted('call').pid)).toBe(false);
    expect(asker.state('s1', 't1')).toEqual({ state: 'failed', failed: 'stopped' });
    expect(asker.state('s1', 'a later request')).toEqual({});
    expect(readdirSync(join(root, 'home', '.salidium', 'asked'))).toEqual([]);
  });

  it('answers one question at a time, for all sessions', async () => {
    hands.computer.environment.STAND_IN = 'slow';
    const asker = createAsker(hands);
    expect(asker.start(order())).toBeUndefined();
    const other = order({ session: { ...order().session, id: 's2' } });
    expect(asker.start(order())).toBe('busy');
    expect(asker.start(other)).toBe('busy');
    expect(asker.state('s2', 't1')).toEqual({});
    await waits();
    await asker.stop('s2');
    expect(asker.busy()).toBe(true);
    await asker.stop('s1');
    expect(hands.helpers).toHaveLength(1);
    expect(asker.start(other)).toBeUndefined();
    await asker.close();
  });

  it.each(['drop', 'close'] as const)('says and keeps nothing after %s', async (how) => {
    hands.computer.environment.STAND_IN = 'slow';
    const asker = createAsker(hands);
    asker.start(order());
    await waits();
    await asker[how]('s1');
    expect(runs(noted('call').pid)).toBe(false);
    expect(asker.busy()).toBe(false);
    expect(asker.state('s1', 't1')).toEqual({});
    expect(hands.changed).toHaveBeenCalledTimes(1);
    expect(hands.answers).toEqual([]);
    expect(readdirSync(join(root, 'home', '.salidium', 'asked'))).toEqual([]);
  });

  it('starts nothing when the helper could not be written down', async () => {
    hands.markHelper = () => {
      throw Object.assign(new Error('/a/path is full'), { code: 'SQLITE_FULL' });
    };
    expect(await ask('answers')).toEqual({ state: 'failed', failed: 'ended' });
    expect(notes()).toEqual([]);
    expect(hands.warned).toEqual(['another agent could not be asked: SQLITE_FULL']);
  });

  it('leaves nothing behind after a daemon that was killed while it looked', async () => {
    const script = join(root, 'daemon.mts');
    writeFileSync(
      script,
      `import { createAsker } from ${JSON.stringify(new URL('./askAnother.ts', import.meta.url).href)};
      const given = ${JSON.stringify({ computer: hands.computer, order: order() })};
      given.computer.environment.STAND_IN = 'slow';
      const none = () => {};
      createAsker({ computer: given.computer, markHelper: none, events: () => [], answered: none, changed: none }).start(given.order);`,
    );
    const daemon = spawn(process.execPath, ['--conditions=development', script], {
      stdio: 'inherit',
    });
    await waits();
    const asked = join(root, 'home', '.salidium', 'asked');
    expect(readdirSync(asked)).toHaveLength(1);
    const ended = new Promise((resolve) => daemon.once('exit', resolve));
    daemon.kill('SIGKILL');
    await ended;
    emptyAsked(hands.computer.home);
    expect(existsSync(asked)).toBe(false);
    const next = createAsker(hands);
    expect(next.busy()).toBe(false);
    expect(next.state('s1', 't1')).toEqual({});
    emptyAsked(hands.computer.home);
  });
});

describe('when it is not offered', () => {
  const reason = (session: object = {}, asked = {}, computer = {}) =>
    notOffered({ ...order().session, ...session }, { ...hands.computer, ...computer }, asked);

  it('names the reason', () => {
    expect(reason()).toBeUndefined();
    expect(reason({}, { paired: true })).toBe('paired');
    expect(reason({}, { localOnly: true })).toBe('local-only');
    expect(reason({ provider: 'codex' })).toBe('not-this-program');
    expect(reason({}, {}, { platform: 'linux' })).toBe('not-here');
    expect(reason({ recorded: false })).toBe('no-file');
    expect(reason({ folder: undefined })).toBe('no-folder');
    expect(reason({ folder: join(root, 'gone') })).toBe('no-folder');
    expect(reason({}, {}, { environment: { PATH: '/nowhere' } })).toBe('no-program');
  });

  it('keeps out of every folder that holds the home folder or other conversations', () => {
    const { userHome, home } = hands.computer;
    const inside = (...names: string[]) => {
      const path = join(userHome, ...names);
      mkdirSync(path, { recursive: true });
      return path;
    };
    symlinkSync(userHome, join(root, 'link'));
    for (const wide of [
      '/',
      root,
      userHome,
      join(root, 'link'),
      inside('.claude'),
      inside('.codex'),
    ])
      expect(reason({ folder: wide })).toBe('wide-folder');
    expect(reason({ folder: inside('.claude', 'projects', 'a') })).toBe('wide-folder');
    mkdirSync(join(home, 'explainer'), { recursive: true });
    expect(reason({ folder: join(home, 'explainer') })).toBe('wide-folder');
    expect(reason({ folder: inside('.claude', 'skills', 'mine') })).toBeUndefined();
    expect(reason({ folder: inside('code') })).toBeUndefined();
    expect(reason({ folder: inside('.codex', 'worktrees', '1') })).toBeUndefined();
    expect(reason({ folder: inside('.codex', 'sessions', '2026') })).toBe('wide-folder');
  });

  it('takes no program out of the folder that it would look at', () => {
    mkdirSync(join(folder, 'bin'));
    writeFileSync(join(folder, 'bin', 'claude'), STAND_IN, { mode: 0o700 });
    expect(reason({}, {}, { environment: { PATH: join(folder, 'bin') } })).toBe('no-program');
  });

  it.each([
    ['{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}', true],
    ['{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}', true],
    ['{"env":{"CLAUDE_CODE_USE_VERTEX":"1"}}', true],
    ['{"apiKeyHelper":"/bin/key"}', true],
    ['{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"},}', true],
    [
      '{"env":{"ANTHROPIC_MODEL":"opus","ANTHROPIC_DEFAULT_SONNET_MODEL":"x","ANTHROPIC_LOG":"x"}}',
      false,
    ],
    ['{"env":{"CLAUDE_CODE_USE_POWERSHELL_TOOL":"1"},"model":"opus"}', false],
    [
      '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo $ANTHROPIC_API_KEY"}]}]}}',
      false,
    ],
    ['null', false],
  ])('looks for another service in %s', (settings, other) => {
    const cwd = join(folder, 'packages', 'a');
    for (const dir of [
      join(hands.computer.userHome, '.claude'),
      join(folder, '.claude'),
      join(cwd, '.claude'),
    ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'settings.json'), settings);
      expect(reason({ startedIn: cwd })).toBe(other ? 'other-service' : undefined);
      rmSync(join(dir, 'settings.json'));
    }
  });
});

describe('the files that it cannot see', () => {
  it('names those outside of its folder and those that the lock closes', () => {
    for (const dir of ['src', 'src/credentials']) mkdirSync(join(folder, dir), { recursive: true });
    writeFileSync(join(folder, 'src', 'a.ts'), '');
    writeFileSync(join(folder, 'src', 'credentials', 'index.ts'), '');
    writeFileSync(join(root, 'outside.ts'), '');
    symlinkSync(join(root, 'outside.ts'), join(folder, 'out.ts'));
    symlinkSync(join(folder, 'src', 'credentials'), join(folder, 'open'));
    symlinkSync(folder, join(root, 'same'));
    expect(
      unseenFiles(folder, [
        join(folder, 'src', 'a.ts'),
        'src/a.ts',
        join(folder, 'deleted.ts'),
        join(folder, 'src', 'credentials', 'index.ts'),
        join(folder, 'open', 'index.ts'),
        join(folder, '.env'),
        join(folder, 'out.ts'),
        join(root, 'outside.ts'),
      ]),
    ).toEqual([
      'src/credentials/index.ts',
      'open/index.ts',
      '.env',
      'out.ts',
      join(root, 'outside.ts'),
    ]);
    expect(
      unseenFiles(join(root, 'same'), [
        join(folder, 'src', 'a.ts'),
        join(root, 'same', 'src', 'a.ts'),
      ]),
    ).toEqual([]);
  });

  it('names forty at most behind the question, each in one line', () => {
    const page = order().page;
    const plain = askQuestion(page, '/own/conversation.txt', []);
    expect(plain).toMatch(/^An AI agent worked for me in the folder .* and change nothing\.$/s);
    expect(plain).toContain(
      'The whole conversation is in /own/conversation.txt, its last message is the report.',
    );
    const names = ['a\nb', ...Array.from({ length: 41 }, (_, i) => `f${i}`)];
    const line = askQuestion(page, '/own/conversation.txt', names).slice(plain.length);
    expect(line).toMatch(
      /^\n\nThe agent also changed files that you cannot open or find here: "a ⏎ b", "f0", .*"f38" and 2 more\. Do not report them as missing\.$/,
    );
  });
});

it('reads no answer out of a report with the wrong form', () => {
  const read = (out: string) => readAnswer({ how: 'exit', code: 0, out, err: '' });
  for (const out of ['null', '[]', '{}', '{"is_error":false}', '{"is_error":false,"result":" "}'])
    expect(read(out)).toEqual({ failed: 'ended' });
  expect(read('{"is_error":false,"result":"Fine"}')).toEqual({ text: 'Fine', model: '' });
});
