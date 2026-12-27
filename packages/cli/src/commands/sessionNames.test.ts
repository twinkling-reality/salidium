import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { SqliteStore, startDaemon } from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-session-names-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runForgetCommand, runPinCommand, runReingestCommand, runShowCommand, runStorageCommand } =
  await import('./ingest.ts');
const { runCheckSessionCommand } = await import('./checkSession.ts');
const { handleMcpRequestAsync } = await import('./mcp.ts');
const { runVerifyCommand } = await import('./verify.ts');

/** Two that share a start, and one that is alone. Every session changed one file and checked nothing. */
const LOGIN = 'claude-code:aaaa1111-0000-4000-8000-00000000beef';
const NOTES = 'codex:aaaa2222-0000-4000-8000-00000000cafe';
const MENU = 'claude-code:bbbb3333-0000-4000-8000-00000000f00d';
/** One that Salidium does not hold, although another session ran in a folder with its id. */
const GONE = 'claude-code:dddd5555-0000-4000-8000-000000000bad';
const SESSIONS: (readonly [id: string, title: string, cwd?: string])[] = [
  [LOGIN, 'Fix the login'],
  [NOTES, 'Tidy the notes'],
  [MENU, 'Widen the menu'],
];
const db = join(home, 'salidium.db');
let output = '';

function record(sessions: typeof SESSIONS): void {
  const store = new SqliteStore(db);
  for (const [id, title, cwd = `/work/${title.split(' ').at(-1)}`] of sessions) {
    const [provider = '', providerSessionId = ''] = id.split(':');
    const b = new EventBuilder(id);
    const events = [
      b.sessionStarted(cwd),
      b.turnStarted(title),
      ...b.edit(`e-${id}`, `${cwd}/a.ts`, 3, 1),
      b.turnEnded('Done.'),
      b.sessionEnded(),
    ];
    const state = createInitialState({ sessionId: id, provider, providerSessionId });
    for (const event of events) applyEvent(state, event);
    store.insertEvents(events);
    store.upsertSession({ ...summarizeSession(state), title });
    const path = join(home, `${providerSessionId}.jsonl`);
    writeFileSync(path, '');
    store.upsertSource({ path, sessionId: id, provider, inode: 1, byteOffset: 0, lineNo: 0 });
  }
  store.close();
}

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  record(SESSIONS);
  output = '';
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
});

const read = <T>(what: (store: SqliteStore) => T): T => {
  const store = new SqliteStore(db, { readOnly: true });
  try {
    return what(store);
  } finally {
    store.close();
  }
};
const ids = () => read((store) => store.listSessions().map((s) => s.id)).sort();
const askAgent = async (sessionId: string) => {
  const answer = (await handleMcpRequestAsync(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'salidium_check_session', arguments: { sessionId } },
    },
    home,
  )) as { result: { content: { text: string }[]; isError: boolean } };
  output += answer.result.content[0]?.text ?? '';
  return answer.result.isError ? 1 : 0;
};
const main = join(import.meta.dirname, '../main.ts');
function gitRepository(): string {
  const repo = join(home, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 1;\n');
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.test', ...args], {
      cwd: repo,
    });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  return repo;
}
const check = (named: string) => runCheckSessionCommand(named, ['check-session', named], { home });

/** Every command that takes a session, apart from `show`, which needs a daemon. */
const COMMANDS: [name: string, run: (named: string) => Promise<number> | number][] = [
  ['check-session', check],
  ['pin', (named) => runPinCommand('pin', named)],
  ['unpin', (named) => runPinCommand('unpin', named)],
  ['reingest', (named) => runReingestCommand(named, [])],
  ['forget', (named) => runForgetCommand(named, true)],
  ['forget without --yes', (named) => runForgetCommand(named, false)],
];

describe('a session in a command', () => {
  it.each(COMMANDS)('%s takes the start of an id and its end', async (name, run) => {
    for (const named of ['bbbb3333', '0000f00d']) {
      output = '';
      const code = await run(named);
      expect(code, output).toBe(name.startsWith('forget') ? 2 : 0);
      expect(output).toContain(MENU);
      if (name.startsWith('forget'))
        expect(output).toContain(`npx salidium forget ${MENU} --yes\n`);
    }
  });

  it.each([
    ...COMMANDS,
    [
      'verify --session',
      (named: string) => runVerifyCommand(['verify', home, `--session=${named}`], { home }),
    ] as (typeof COMMANDS)[number],
  ])('%s names both when two fit, and does nothing', async (_name, run) => {
    expect(await run('aaaa')).toBeGreaterThan(0);
    expect(output).toContain('more than one session matches aaaa. Name one by its id:\n');
    expect(output).toContain(`  ${LOGIN}  "Fix the login", in /work/login\n`);
    expect(output).toContain(`  ${NOTES}  "Tidy the notes", in /work/notes`);
    expect(ids()).toHaveLength(3);
    expect(read((store) => store.pendingReingestJobs())).toEqual([]);
  });

  it.each(COMMANDS)('%s says so when none fits', async (_name, run) => {
    expect(await run('dddd4444')).toBe(1);
    expect(output.trimEnd()).toBe('no session matching dddd4444, by id, name, repository or path');
    expect(ids()).toHaveLength(3);
  });

  it.each(COMMANDS)('%s never takes another session for a whole id', async (_name, run) => {
    record([
      ['claude-code:cccc4444-0000-4000-8000-00000000d00d', 'Sort it', `/tmp/${GONE.slice(12)}/pad`],
    ]);
    for (const named of [GONE, GONE.slice(12), GONE.slice(12).toUpperCase()]) {
      output = '';
      expect(await run(named), output).toBe(1);
      expect(output).toContain(`no session matching ${named},`);
    }
    expect(ids()).toHaveLength(4);
    expect(read((store) => store.pendingReingestJobs())).toEqual([]);
  });

  it.each([
    ['a session that Salidium has not read yet', GONE, GONE],
    ['a word that another session has in its name', 'widen', 'widen'],
    ['a part of the id of one it has', 'bbbb3333', MENU],
  ])('`verify --session` writes its result to %s as that one', async (_what, named, id) => {
    record([
      ['claude-code:cccc4444-0000-4000-8000-00000000d00d', 'Sort it', `/tmp/${GONE.slice(12)}/pad`],
    ]);
    const repo = gitRepository();
    output = '';
    await runVerifyCommand([repo, `--session=${named}`, '--json'], { home, cwd: repo });
    expect(JSON.parse(output)).toMatchObject({ attribution: { recorded: true, sessionId: id } });
  });

  it('`verify --session` keeps its result when the store cannot be read', async () => {
    writeFileSync(db, 'this is no store\n'.repeat(100));
    const repo = gitRepository();
    await runVerifyCommand([repo, '--session=bbbb3333', '--json'], { home, cwd: repo });
    expect(JSON.parse(output)).toMatchObject({
      attribution: { recorded: true, sessionId: 'bbbb3333' },
    });
  });

  it('is not found by the short id of another session that its folder or its name holds', async () => {
    record([
      ['claude-code:cccc4444-0000-4000-8000-00000000d00d', `Go on with ${GONE.slice(12)}`],
      ['claude-code:cccc5555-0000-4000-8000-00000000d00e', 'Sort it', `/tmp/${GONE.slice(12)}/pad`],
    ]);
    for (const named of ['dddd5555', '00000bad', '4000-8000']) {
      output = '';
      expect(await runPinCommand('pin', named), output).toBe(1);
      expect(output).toContain(`no session matching ${named},`);
    }
    expect(await runPinCommand('pin', 'go on')).toBe(0);
  });

  it('is one, and a command that is given more does nothing and says what to type', () => {
    record([['claude-code:cccc4444-0000-4000-8000-00000000d00d', 'Fix the footer']]);
    const isolation = isolateProviders();
    onTestFinished(() => isolation.dispose());
    const typed = (...args: string[]) =>
      spawnSync(process.execPath, ['--conditions=development', main, ...args], {
        encoding: 'utf8',
        env: isolation.environment({ SALIDIUM_HOME: home, SALIDIUM_PORT: '0' }),
      });
    const unquoted = typed('pin', 'fix', 'login');
    expect(unquoted.stderr).toBe(
      'pin takes one session. Put the words of its name in quotes: npx salidium pin "fix login"\n',
    );
    expect(unquoted).toMatchObject({ status: 2, stdout: '' });
    expect(typed('pin', 'the login').stdout).toContain(`Pinned: ${LOGIN}`);
    expect(typed('forget', LOGIN, MENU, '--yes').stderr).toBe(
      `forget takes one session at a time:\n  npx salidium forget ${LOGIN} --yes\n  npx salidium forget ${MENU} --yes\n`,
    );
    expect(ids()).toHaveLength(4);
  }, 60_000);

  it('is found by an agent by its id alone, without the names of other work', async () => {
    for (const named of ['bbbb3333', '0000f00d']) {
      output = '';
      expect(await askAgent(named), output).toBe(0);
      expect(output).toContain(MENU);
    }
    output = '';
    expect(await askAgent('aaaa')).toBe(1);
    expect(output).toContain(LOGIN);
    expect(output).toContain(NOTES);
    expect(await askAgent('menu')).toBe(1);
    expect(output).toContain('No session has the id menu,');
    expect(output).not.toMatch(/login|\/work/i);
  });

  it('is found by the words of its name', async () => {
    expect(await check('menu')).toBe(0);
    expect(output).toContain(MENU);
    output = '';
    expect(await runPinCommand('pin', 'widen the')).toBe(0);
    expect(output).toBe(`Pinned: ${MENU}  "Widen the menu", in /work/menu\n`);
  });

  it('is forgotten only by its whole id, because that cannot be undone', async () => {
    for (const named of ['menu', 'bbbb3333', '0000f00d', 'claude-code:bbbb3333']) {
      output = '';
      expect(await runForgetCommand(named, true)).toBe(2);
      expect(output).toBe(
        `This matches ${named}:\n  ${MENU}  "Widen the menu", in /work/menu\nForgetting cannot be undone, so name it by its whole id: npx salidium forget ${MENU} --yes\n`,
      );
    }
    expect(ids()).toHaveLength(3);
    expect(await runForgetCommand(MENU, true)).toBe(0);
    expect(await runForgetCommand(LOGIN.slice(12), true)).toBe(0);
    expect(ids()).toEqual([NOTES]);
  });

  describe('whose deletion was stopped in the middle', () => {
    const recorded = (id: string) => {
      const raw = new DatabaseSync(db, { readOnly: true });
      const row = raw.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(id);
      raw.close();
      return Number(row?.n);
    };
    beforeEach(() => {
      const store = new SqliteStore(db);
      store.forgetSession(MENU);
      store.close();
      expect(recorded(MENU)).toBeGreaterThan(0);
    });

    it.each(['bbbb3333', MENU])(
      'is forgotten to the end by the same command, %s',
      async (named) => {
        expect(await runForgetCommand(named, true), output).toBe(0);
        expect(output).toContain(`Forgot the rest of ${MENU}`);
        expect(recorded(MENU)).toBe(0);
        expect(ids()).toEqual([LOGIN, NOTES]);
        output = '';
        expect(await runForgetCommand(named, true)).toBe(1);
        expect(output).toContain('no session matching');
      },
    );

    it('is forgotten to the end when a file of 0.9.0 was not written anew', async () => {
      const raw = new DatabaseSync(db);
      raw.exec("DELETE FROM meta WHERE key = 'pages_clean'");
      raw.close();
      // As when the command is killed there: the records are gone, their words are in the file.
      const killed = vi.spyOn(SqliteStore.prototype, 'rebuildPages').mockImplementation(() => {
        throw new Error('killed');
      });
      await expect(runForgetCommand(MENU, true)).rejects.toThrow('killed');
      killed.mockRestore();
      expect(recorded(MENU)).toBe(0);
      expect(await runForgetCommand(MENU, true), output).toBe(0);
      expect(output).toBe(`Removed what was left of ${MENU} in the file.\n`);
      const store = new SqliteStore(db);
      expect(store.pagesAreClean()).toBe(true);
      store.close();
      output = '';
      expect(await runForgetCommand(MENU, true)).toBe(1);
      expect(output).toContain('no session matching');
    });

    it('is forgotten to the end also while Salidium runs', async () => {
      const full = vi.spyOn(SqliteStore.prototype, 'eraseForgotten').mockImplementation(() => {
        throw new Error('database or disk is full');
      });
      const daemon = await startDaemon({
        home,
        userHome: home,
        port: 0,
        providers: [],
        gitEnrichment: false,
        historyDays: 0,
        logLevel: 'silent',
      });
      try {
        await expect.poll(() => full.mock.calls.length).toBeGreaterThan(0);
        full.mockRestore();
        expect(recorded(MENU)).toBeGreaterThan(0);
        expect(await runForgetCommand('bbbb3333', true), output).toBe(0);
        expect(output).toContain(`Forgot the rest of ${MENU}`);
        expect(recorded(MENU)).toBe(0);
      } finally {
        await daemon.stop();
      }
    });

    it('is not touched by a name that fits nothing', async () => {
      expect(await runForgetCommand('menu', true)).toBe(1);
      expect(recorded(MENU)).toBeGreaterThan(0);
    });

    it.each([
      ['its project', ['--project', '/work/menu'], 0],
      ['another project', ['--project', '/work/login'], 1],
      ['all', ['--all'], 2],
    ])('goes with the deletion of %s, which says so', async (_what, args, removed) => {
      const options = { assumeYes: true, json: false, quiet: false };
      expect(await runStorageCommand('forget', args, options)).toBe(0);
      expect(output).toContain(
        'Also erased the rest of 1 session, whose deletion had not come to its end.',
      );
      expect(output).toContain(`Forgot ${removed} session`);
      expect(recorded(MENU)).toBe(0);
    });
  });

  it.each([
    ['a person deleted', (store: SqliteStore) => store.forgetSession(MENU)],
    [
      'the limit removed',
      (store: SqliteStore) => store.applyRetention(30, new Date('2030-01-01'), 1),
    ],
  ])('is not queued to be read again when %s it', async (what, remove) => {
    const store = new SqliteStore(db);
    remove(store);
    const left = store.listSessions().map((s) => s.id);
    store.close();
    expect(left).toHaveLength(2);
    const gone = SESSIONS.map(([id]) => id).find((id) => !left.includes(id)) ?? '';
    expect(await runReingestCommand(gone, [])).toBe(1);
    expect(output).toBe(
      `${gone} is not read again: ${what === 'the limit removed' ? 'the limit for old sessions removed it' : 'it was deleted from Salidium'}.\n`,
    );
    expect(await runReingestCommand(undefined, ['--all'])).toBe(0);
    expect(output).toContain('2 session files queued');
    expect(read((store) => store.pendingReingestJobs().map((job) => job.sessionId)).sort()).toEqual(
      left.sort(),
    );
  });

  it('is removed from a file of 0.9.0 also when the limit took it, and nothing else is said', async () => {
    const store = new SqliteStore(db);
    store.applyRetention(30, new Date('2030-01-01'), 1);
    store.eraseForgotten();
    const left = store.listSessions().map((one) => one.id);
    store.close();
    const gone = SESSIONS.map(([id]) => id).find((id) => !left.includes(id)) ?? '';
    const raw = new DatabaseSync(db);
    raw.exec("DELETE FROM meta WHERE key = 'pages_clean'");
    raw.close();
    expect(await runForgetCommand(gone, true)).toBe(0);
    expect(output).toBe(`Removed what was left of ${gone} in the file.\n`);
    expect(ids()).toEqual(left.sort());
  });

  it('is found by `show` the same way, words take the newest, and a part must be one it knows', async () => {
    const daemon = await startDaemon({
      home,
      userHome: home,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      expect(await runShowCommand('bbbb3333', [])).toBe(0);
      expect(output).toContain('menu');
      output = '';
      expect(await runShowCommand('aaaa', [])).toBe(1);
      expect(output).toContain(`more than one session matches aaaa.`);
      expect(output).toContain(LOGIN);
      expect(output).toContain(NOTES);
      output = '';
      expect(await runShowCommand('the', [])).toBe(0);

      expect(await runShowCommand(MENU, ['--delta=latest-turn'])).toBe(0);
      expect(output).toContain('WHAT CHANGED');
      output = '';
      expect(await runShowCommand(MENU, ['--delta=last-hour'])).toBe(2);
      expect(output).toBe(
        'delta must be since-last-pass, latest-turn, turn:N, subagent, subagent:ID or since-seq:N\n',
      );

      // CLI #10: reject --json without --brief, invalid --detail/--width, preserve = in --query, sanitize miss.
      output = '';
      expect(await runShowCommand(MENU, ['--json'])).toBe(2);
      expect(output).toContain('--json requires --brief');
      output = '';
      expect(await runShowCommand(MENU, ['--detail=bogus'])).toBe(2);
      output = '';
      expect(await runShowCommand(MENU, ['--width=abc'])).toBe(2);
      output = '';
      expect(await runShowCommand('bad\u001b[31mname', [])).toBe(1);
      expect(output).not.toContain('\u001b');
      output = '';
      expect(await runShowCommand(MENU, ['--brief', '--query=foo=bar', '--json'])).toBe(0);
      expect(output).toContain('foo=bar');
    } finally {
      await daemon.stop();
    }
  });
});
