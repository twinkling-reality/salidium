import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { claimHistory, SqliteStore, startDaemon } from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-silent-daemon-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { doctorCommand } = await import('./doctor.ts');
const {
  runForgetCommand,
  runPinCommand,
  runReingestCommand,
  runRetentionCommand,
  runShowCommand,
  runStorageCommand,
} = await import('./ingest.ts');
const { runConfigCommand, runExplanationsCommand } = await import('./service.ts');
const { maintenanceCommand, statusCommand } = await import('./status.ts');

const ID = 'claude-code:only-one';
const SINCE = '2026-12-25T10:00:00.000Z';
const quietly = { json: false, quiet: false };
const status = () => statusCommand({ ...quietly, watch: false, intervalSeconds: 5 });
const closers: Array<() => void> = [];
let printed = '';

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const b = new EventBuilder(ID);
  const state = createInitialState({
    sessionId: ID,
    provider: 'claude-code',
    providerSessionId: 'only-one',
  });
  const events = [b.sessionStarted('/made-up/shop'), b.turnStarted('Add it')];
  for (const event of events) applyEvent(state, event);
  const store = new SqliteStore(join(home, 'salidium.db'));
  store.insertEvents(events);
  store.upsertSession(summarizeSession(state));
  store.close();
  printed = '';
  for (const output of [process.stdout, process.stderr])
    vi.spyOn(output, 'write').mockImplementation((chunk) => {
      printed += String(chunk);
      return true;
    });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
});

/** `daemon.json` names this process, which is there. Nothing answers on port 1. */
function recorded(port = 1) {
  const daemon = { port, pid: process.pid, token: 'x', version: '0.0.0', startedAt: SINCE };
  writeFileSync(join(home, 'daemon.json'), JSON.stringify(daemon));
}

const OTHER = `Salidium did not answer. Its last process number, ${process.pid}, may belong to another program by now. If Salidium has stopped, \`npx salidium start\` starts it.\n`;
const BUSY = `Salidium (process ${process.pid}) is running but did not answer. Try again in a minute; if it still does not answer then, end that process and run \`npx salidium start\`.\n`;

const WAITS = 'Salidium is running and busy at the moment. Waiting for its answer.\n';

/** Ten seconds pass whenever a command looks at the clock. */
function hurry() {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
}

/** What each command does, and what it says after the sentence about the daemon. */
const COMMANDS: Array<[string, () => Promise<number>, string]> = [
  [
    'config set',
    () => runConfigCommand('set', ['history.days', '30'], quietly),
    'The configuration was not changed.\n',
  ],
  [
    'config reset',
    () => runConfigCommand('reset', [], quietly),
    'The configuration was not changed.\n',
  ],
  ['explanations', () => runExplanationsCommand('off'), 'The setting was not changed.\n'],
  ['show', () => runShowCommand(undefined, []), ''],
  ['maintenance drain', () => maintenanceCommand('drain', [], quietly), ''],
  ['storage optimize', () => maintenanceCommand('optimize', [], quietly), 'Nothing was changed.\n'],
  ['storage compact', () => maintenanceCommand('compact', [], quietly), 'Nothing was changed.\n'],
  [
    'storage forget',
    () => runStorageCommand('forget', ['--all'], { ...quietly, assumeYes: true }),
    'Nothing was deleted.\n',
  ],
  ['retention', () => runRetentionCommand('30'), 'Nothing was changed.\n'],
  ['pin', () => runPinCommand('pin', ID), 'Nothing was changed.\n'],
  ['reingest', () => runReingestCommand(ID, [ID]), 'Nothing was changed.\n'],
  ['forget', () => runForgetCommand(ID, true), 'Nothing was deleted.\n'],
];

describe('beside a process that has the number of the daemon and is silent', () => {
  it.each(COMMANDS)('%s does not say that Salidium runs, nor to stop it', async (_, run, then) => {
    recorded();
    expect(await run()).not.toBe(0);
    expect(printed).toBe(`${OTHER}${then}`);
  });

  it.each(COMMANDS)('%s knows the daemon by its history', async (_, run, then) => {
    recorded();
    closers.push(claimHistory(home) as () => void);
    const changesASetting = then.includes('changed') && !then.startsWith('Nothing');
    if (changesASetting) hurry();
    expect(await run()).not.toBe(0);
    expect(printed).toBe(`${changesASetting ? WAITS : ''}${BUSY}${then}`);
  });

  it.each([
    ['status', status],
    ['doctor', () => doctor()],
  ])('%s says what is known', async (_, run) => {
    recorded();
    await run();
    // The alert below it is written by the daemon's own code.
    expect(printed.split('Alerts:')[0]).toContain(OTHER);
    expect(printed.split('Alerts:')[0]).not.toMatch(/is running|catching up|importing/);
  });
});

const doctor = () => doctorCommand({ ...quietly, bundle: false, dryRun: false });
const REPORTS: Array<[string, () => Promise<number>, RegExp]> = [
  ['status', status, /^Daemon: .*running/im],
  ['doctor', doctor, /^daemon running on \d+$/m],
];

describe('beside a daemon on a computer that is slow', () => {
  /** All requests of this process that still wait, and after how long each gives up. */
  const waiting: Array<{ ms: number; end: AbortController }> = [];
  beforeEach(() => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const end = new AbortController();
      waiting.push({ ms, end });
      return end.signal;
    });
  });
  afterEach(() => {
    waiting.length = 0;
  });

  /** The writer of the history. It knows its name, and says so once `before` is over. */
  async function writer(before: () => void) {
    const server = createServer(({ url }, response) => {
      if (url !== '/api/info') response.writeHead(404).end();
      else {
        before();
        response.end(JSON.stringify({ pid: process.pid }));
      }
    }).listen(0, '127.0.0.1');
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, 'listening');
    recorded((server.address() as AddressInfo).port);
    closers.push(claimHistory(home) as () => void);
  }

  it.each(REPORTS)('%s waits some seconds for its name', async (_, run, runs) => {
    await writer(() => {
      // Four seconds pass.
      for (const { ms, end } of waiting) if (ms <= 4_000) end.abort(new Error('too late'));
    });
    await run();
    expect(printed).toMatch(runs);
    expect(printed).not.toMatch(/did not answer|not answering|Critical/i);
  });

  it.each(REPORTS)('%s asks the writer of the history again', async (_, run, runs) => {
    await writer(() => {});
    // The first question finds a port that nobody listens on yet.
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'));
    await run();
    expect(printed).toMatch(runs);
    expect(printed).not.toMatch(/did not answer|not answering|Critical/i);
  });
});

/** A daemon that says who it is. All the rest is up to `rest`. */
async function answering(rest: (path: string, response: ServerResponse, method: string) => void) {
  const server = createServer(({ url = '', method = '' }, response) => {
    if (url === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
    else rest(url, response, method);
  }).listen(0, '127.0.0.1');
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  recorded((server.address() as AddressInfo).port);
}

const onlyItsName = (asked: string[] = []) =>
  answering((path, _, method) => asked.push(`${method} ${path}`));

describe('beside a daemon that is too busy for more than its name', () => {
  it('status and config show read the settings from the file', async () => {
    await onlyItsName();
    await status();
    expect(printed).toContain('Desktop notifications: ');
    printed = '';
    expect(await runConfigCommand('show', [], quietly)).toBe(0);
    expect(printed).toContain('history.days');
  }, 60_000);

  it('a command that needs the answer says so in a sentence', async () => {
    await onlyItsName();
    const main = join(import.meta.dirname, '../main.ts');
    const command = spawn(process.execPath, [
      '--conditions=development',
      main,
      'maintenance',
      'queue',
    ]);
    let said = '';
    command.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const [code] = await once(command, 'close');
    expect(said).toBe('Salidium is running but has not answered in time. Try again in a minute.\n');
    expect(code).toBe(1);
  }, 60_000);

  it('show does not wait for ever', async () => {
    const asked: string[] = [];
    await onlyItsName(asked);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shown = runShowCommand(undefined, []).catch((error: Error) => error);
    // The wait looks at the clock of the tests, which it moves on by itself.
    await vi.waitFor(() => expect(asked).toContain('GET /api/sessions'), 30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await shown).toMatchObject({ name: 'TimeoutError' });
  }, 60_000);

  it('config reset says that the change may be made', async () => {
    const asked: string[] = [];
    await onlyItsName(asked);
    expect(await runConfigCommand('reset', ['history.days'], quietly)).toBe(2);
    expect(asked.at(-1)).toBe('DELETE /api/operations/config?key=history.days');
    expect(printed).toBe(
      'Salidium is busy and has not answered yet, so the change may be made already. `npx salidium config show` says what is set.\n',
    );
  }, 60_000);
});

describe('show, when the daemon fails at its answer', () => {
  it.each([[[]], [['--brief']]])(
    'names a damaged store and what to do: %j',
    async (options) => {
      const db = join(home, 'salidium.db');
      const file = new DatabaseSync(db);
      file.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const entries = file
        .prepare("SELECT pageno, pgsize FROM dbstat WHERE name = 'events' AND pagetype = 'leaf'")
        .all() as Array<{ pageno: number; pgsize: number }>;
      file.close();
      const bytes = openSync(db, 'r+');
      for (const { pageno, pgsize } of entries)
        writeSync(bytes, 'x'.repeat(pgsize), (pageno - 1) * pgsize);
      closeSync(bytes);
      const daemon = await startDaemon({
        home,
        userHome: join(home, 'user'),
        port: 0,
        providers: [],
        gitEnrichment: false,
        historyDays: 0,
        logLevel: 'silent',
      });
      try {
        expect(await runShowCommand(ID, [ID, ...options])).toBe(1);
      } finally {
        await daemon.stop();
      }
      expect(printed).toBe(
        `A part of the store cannot be read, and what is in it is missing: ${db}. Stop Salidium first. Then put a copy of it back, or move the file away: Salidium then starts a new store from the recent session files of your agents.\n`,
      );
    },
    60_000,
  );

  it('names the file with the reason when the store is not damaged', async () => {
    await answering((_, response) => {
      response.writeHead(500).end('{"error":"internal error"}');
    });
    expect(await runShowCommand(undefined, [])).toBe(1);
    expect(printed).toBe(
      `Salidium could not answer because of an error of its own (/api/sessions: 500). The reason is in ${join(home, 'daemon.log')}.\n`,
    );
  }, 60_000);
});

describe('a daemon that refuses what a command asks', () => {
  const forget = (assumeYes: boolean) =>
    runStorageCommand('forget', ['--project=/made-up/shop'], { ...quietly, assumeYes });

  it.each<[command: string, asks: string, run: () => Promise<number>]>([
    ['storage forget', 'storage preview', () => forget(false)],
    ['storage forget --yes', 'storage deletion', () => forget(true)],
    ['show --brief', `the brief of ${ID}`, () => runShowCommand(undefined, ['--brief'])],
    ['maintenance queue', 'queue inspection', () => maintenanceCommand('queue', [], quietly)],
    ['maintenance drain', 'queue drain', () => maintenanceCommand('drain', [], quietly)],
    ['config set', 'configuration', () => runConfigCommand('set', ['history.days', '30'], quietly)],
    ['config reset', 'configuration', () => runConfigCommand('reset', [], quietly)],
  ])(
    'is of another version when it does not know the question, and only then: %s',
    async (_, asks, run) => {
      const saidTo = async (status: number, body: string) => {
        await answering((path, response) => {
          if (path === '/api/sessions') response.end(JSON.stringify([{ id: ID, cwd: '/made-up' }]));
          else response.writeHead(status).end(body);
        });
        printed = '';
        // What a command throws is printed by the program around it.
        const code = await run().catch((error: Error) => {
          printed += `${error.message}\n`;
          return 1;
        });
        expect(code).not.toBe(0);
        return printed;
      };
      const otherVersion =
        'the daemon that runs is another version of Salidium than this command; run `npx salidium restart`\n';
      expect(await saidTo(404, '{"error":"not found"}')).toBe(otherVersion);
      const refused = await saidTo(409, '{"error":"busy"}');
      expect(refused).toContain(asks);
      expect(refused).toContain('409');
      expect(refused).not.toContain('another version');
    },
  );

  it('show --brief names a session that is gone since it was listed', async () => {
    await answering((path, response) => {
      if (path === '/api/sessions') response.end(JSON.stringify([{ id: ID, cwd: '/made-up' }]));
      else response.writeHead(404).end('{"error":"unknown session"}');
    });
    await expect(runShowCommand(undefined, ['--brief'])).rejects.toThrow(`no session ${ID}`);
  });
});
