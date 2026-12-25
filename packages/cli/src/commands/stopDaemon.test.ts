import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimHistory } from '@salidium/daemon';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Answers as Salidium, and after SIGTERM only ends when this test ends it. */
const STAND_IN = `
const server = require('http').createServer((request, response) => {
  response.end(JSON.stringify({ pid: process.pid }));
}).listen(0, '127.0.0.1', () => console.log(server.address().port));
process.on('SIGTERM', () => {
  server.close(() => console.log('closed'));
  server.closeAllConnections();
});
setInterval(() => {}, 1000);`;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-stop-'));
});
let standIn: ChildProcess | undefined;

afterEach(() => {
  standIn?.kill('SIGKILL');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

function record(pid: number | undefined, port: number): void {
  writeFileSync(
    join(home, 'daemon.json'),
    JSON.stringify({ port, pid, token: 'x'.repeat(64), version: '0.9.0', startedAt: '' }),
    { mode: 0o600 },
  );
  vi.stubEnv('SALIDIUM_HOME', home);
  vi.resetModules();
}

it('still knows the daemon it asked to end, after that has stopped answering', async () => {
  const child = spawn(process.execPath, ['-e', STAND_IN], { stdio: ['ignore', 'pipe', 'ignore'] });
  standIn = child;
  const port = Number((await once(child.stdout, 'data'))[0]);
  const closed = once(child.stdout, 'data');
  const { pid } = child;
  record(pid, port);
  const { daemonLeft, stopDaemon } = await import('./shared.ts');

  const asked = { pid, exited: false, signaled: true };
  expect(await stopDaemon('', 200)).toEqual(asked);
  await closed;
  // `salidium uninstall` asks once with the login service, and once for a daemon without one.
  const again = await stopDaemon('', 200);
  expect(again).toEqual(asked);
  expect(daemonLeft(again)).toContain('was asked to stop');

  // The next command cannot know that, so it names both.
  vi.resetModules();
  const next = await import('./shared.ts');
  const left = next.daemonLeft(await next.stopDaemon('', 200));
  expect(left).toContain('did not answer as Salidium');
  expect(left).toContain('still ending');
}, 30_000);

it('gives the daemon that it asked a minute to end, and says why it waits', async () => {
  const child = spawn(process.execPath, ['-e', STAND_IN], { stdio: ['ignore', 'pipe', 'ignore'] });
  standIn = child;
  record(child.pid, Number((await once(child.stdout, 'data'))[0]));
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const began = Date.now();
  let looks = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => began + 1_000 * looks++);
  const { stopDaemon } = await import('./shared.ts');
  expect(await stopDaemon()).toEqual({ pid: child.pid, exited: false, signaled: true });
  expect(looks).toBeGreaterThanOrEqual(60);
  expect(said.mock.calls).toEqual([
    ['Salidium is still busy and ends as soon as it can. Waiting for that, up to a minute.\n'],
  ]);
  expect(process.listenerCount('SIGINT')).toBe(0);
}, 60_000);

it('waits a minute for the process that writes the history, and then says that it is busy', async () => {
  record(process.pid, 1);
  const release = claimHistory(home);
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const began = Date.now();
  let looks = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => began + 10_000 * looks++);
  const { stopDaemon } = await import('./shared.ts');
  const left = await stopDaemon();
  release?.();
  expect(left).toEqual({ pid: process.pid, exited: false, signaled: false, busy: true });
  expect(looks).toBeGreaterThan(6);
  expect(said).toHaveBeenCalledWith(expect.stringContaining('Waiting for its answer'));
});

it('does not take a silent program for Salidium because another process writes the history', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  standIn = child;
  record(child.pid, 1);
  const release = claimHistory(home);
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const { stopDaemon } = await import('./shared.ts');
  const left = await stopDaemon();
  release?.();
  expect(left).toEqual({ pid: child.pid, exited: false, signaled: false });
  expect(said).not.toHaveBeenCalled();
});
