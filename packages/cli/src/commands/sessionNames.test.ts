import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { SqliteStore, startDaemon } from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-session-names-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runForgetCommand, runPinCommand, runReingestCommand, runShowCommand, runStorageCommand } =
  await import('./ingest.ts');
const { runCheckSessionCommand } = await import('./checkSession.ts');
const { handleMcpRequest } = await import('./mcp.ts');
const { runVerifyCommand } = await import('./verify.ts');

/** Two that share a start, and one that is alone. Every session changed one file and checked nothing. */
const LOGIN = 'claude-code:aaaa1111-0000-4000-8000-00000000beef';
const NOTES = 'codex:aaaa2222-0000-4000-8000-00000000cafe';
const MENU = 'claude-code:bbbb3333-0000-4000-8000-00000000f00d';
const SESSIONS = [
  [LOGIN, 'Fix the login'],
  [NOTES, 'Tidy the notes'],
  [MENU, 'Widen the menu'],
] as const;
const db = join(home, 'salidium.db');
let output = '';

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const store = new SqliteStore(db);
  for (const [id, title] of SESSIONS) {
    const [provider = '', providerSessionId = ''] = id.split(':');
    const b = new EventBuilder(id);
    const events = [
      b.sessionStarted(`/work/${title.split(' ').at(-1)}`),
      b.turnStarted(title),
      ...b.edit(`e-${id}`, `/work/${title.split(' ').at(-1)}/a.ts`, 3, 1),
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
const askAgent = (sessionId: string) => {
  const answer = handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'salidium_check_session', arguments: { sessionId } },
    },
    home,
  ) as { result: { content: { text: string }[]; isError: boolean } };
  output += answer.result.content[0]?.text ?? '';
  return answer.result.isError ? 1 : 0;
};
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
      expect(code, output).toBe(name === 'forget without --yes' ? 2 : 0);
      if (name !== 'reingest') expect(output).toContain(MENU);
      if (name === 'forget') break;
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

  it('is found by an agent by its id alone, without the names of other work', () => {
    for (const named of ['bbbb3333', '0000f00d']) {
      output = '';
      expect(askAgent(named), output).toBe(0);
      expect(output).toContain(MENU);
    }
    output = '';
    expect(askAgent('aaaa')).toBe(1);
    expect(output).toContain(LOGIN);
    expect(output).toContain(NOTES);
    expect(askAgent('menu')).toBe(1);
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

  it('is not forgotten by words alone, because that cannot be undone', async () => {
    expect(await runForgetCommand('menu', true)).toBe(2);
    expect(output).toContain(`npx salidium forget ${MENU} --yes`);
    expect(ids()).toHaveLength(3);
    expect(await runForgetCommand('bbbb3333', true)).toBe(0);
    expect(ids()).toEqual([LOGIN, NOTES]);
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
        'Also erased the rest of 1 session, whose deletion had been stopped.',
      );
      expect(output).toContain(`Forgot ${removed} session`);
      expect(recorded(MENU)).toBe(0);
    });
  });

  it('is found by `show` the same way, and words take the newest', async () => {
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
    } finally {
      await daemon.stop();
    }
  });
});
