import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { claimHistory, SqliteStore } from '@salidium/daemon';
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
    expect(await run()).not.toBe(0);
    expect(printed).toBe(`${BUSY}${then}`);
  });

  it.each([
    ['status', status],
    ['doctor', () => doctorCommand({ ...quietly, bundle: false, dryRun: false })],
  ])('%s says what is known', async (_, run) => {
    recorded();
    await run();
    // The alert below it is written by the daemon's own code.
    expect(printed.split('Alerts:')[0]).toContain(OTHER);
    expect(printed.split('Alerts:')[0]).not.toMatch(/is running|catching up|importing/);
  });
});

/** A daemon that says who it is and then answers nothing. */
async function onlyItsName(asked: string[] = []) {
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    if (request.url === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
  }).listen(0, '127.0.0.1');
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  recorded((server.address() as AddressInfo).port);
}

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
