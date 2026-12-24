import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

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

const home = mkdtempSync(join(tmpdir(), 'salidium-stop-'));
let standIn: ChildProcess | undefined;

afterEach(() => {
  standIn?.kill('SIGKILL');
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

it('still knows the daemon it asked to end, after that has stopped answering', async () => {
  const child = spawn(process.execPath, ['-e', STAND_IN], { stdio: ['ignore', 'pipe', 'ignore'] });
  standIn = child;
  const port = Number((await once(child.stdout, 'data'))[0]);
  const closed = once(child.stdout, 'data');
  const { pid } = child;
  writeFileSync(
    join(home, 'daemon.json'),
    JSON.stringify({ port, pid, token: 'x'.repeat(64), version: '0.9.0', startedAt: '' }),
    { mode: 0o600 },
  );
  vi.stubEnv('SALIDIUM_HOME', home);
  vi.resetModules();
  const { stopDaemon } = await import('./shared.ts');
  const { daemonLeft } = await import('./uninstall.ts');

  const asked = { pid, exited: false, signaled: true };
  expect(await stopDaemon(200)).toEqual(asked);
  await closed;
  // `salidium uninstall` asks once with the login service, and once for a daemon without one.
  const again = await stopDaemon(200);
  expect(again).toEqual(asked);
  expect(daemonLeft(again, home)).toContain('was asked to stop');

  // The next command cannot know that, so it names both.
  vi.resetModules();
  const next = await import('./shared.ts');
  const left = daemonLeft(await next.stopDaemon(200), home);
  expect(left).toContain('did not answer as Salidium');
  expect(left).toContain('still ending');
}, 30_000);
