import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Answers as Salidium 0.9.0. Asked to end it says so and stays, until a test ends it. */
const OLD = `
let isLeaving = false;
const server = require('http').createServer((request, response) => {
  response.end(JSON.stringify({ pid: process.pid }), () => {
    if (!isLeaving) return;
    server.close();
    server.closeAllConnections();
    setTimeout(process.exit, 300);
  });
}).listen(0, '127.0.0.1', () => console.log(server.address().port));
process.on('SIGTERM', () => {
  server.close(() => console.log('asked'));
  server.closeAllConnections();
});
process.on('SIGUSR2', () => {
  isLeaving = true;
  console.log('leaving');
});
setInterval(() => {}, 1000);`;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let home: string;
let isolation: ProviderIsolation;
let old: ChildProcess;
let command: ChildProcess | undefined;

const daemonPid = (): number | undefined => {
  const file = join(home, 'daemon.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).pid : undefined;
};

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'salidium-slow-end-'));
  isolation = isolateProviders();
  old = spawn(process.execPath, ['-e', OLD], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = Number((await once(old.stdout as NonNullable<typeof old.stdout>, 'data'))[0]);
  writeFileSync(
    join(home, 'daemon.json'),
    JSON.stringify({ port, pid: old.pid, token: 'x'.repeat(64), version: '0.9.0', startedAt: '' }),
    { mode: 0o600 },
  );
});

afterEach(async () => {
  command?.kill('SIGKILL');
  old.kill('SIGKILL');
  const pid = daemonPid();
  if (pid !== undefined && pid !== old.pid) {
    process.kill(pid, 'SIGTERM');
    await expect.poll(daemonPid, { timeout: 30_000 }).toBeUndefined();
  }
  isolation.dispose();
  rmSync(home, { recursive: true, force: true });
});

/** The command as a person runs it, and what it says until it ends. */
function run(...args: string[]) {
  const child = spawn(
    process.execPath,
    ['--conditions=development', join(import.meta.dirname, 'main.ts'), ...args],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: isolation.environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    },
  );
  command = child;
  const said = { text: '' };
  for (const output of [child.stdout, child.stderr])
    output.on('data', (chunk: Buffer) => {
      said.text += chunk.toString();
    });
  return { child, said, ended: once(child, 'close') as Promise<[number | null]> };
}

it.each(['start', 'restart'])('%s begins when the old daemon has ended at last', async (name) => {
  const { said, ended } = run(name, '--no-open');
  await expect.poll(() => said.text, { timeout: 60_000 }).toContain('Waiting for that');
  expect(daemonPid()).toBe(old.pid);
  old.kill('SIGKILL');
  expect((await ended)[0], said.text).toBe(0);
  expect(said.text).toContain(`daemon running`);
  expect(daemonPid()).not.toBe(old.pid);
  expect(() => process.kill(daemonPid() as number, 0)).not.toThrow();
});

it('starts the new one also when the old one ended by itself after its last answer', async () => {
  const answered = once(old.stdout as NonNullable<typeof old.stdout>, 'data');
  // It says who it is and closes its port, and its process is gone a moment later.
  process.kill(old.pid as number, 'SIGUSR2');
  await answered;
  const { said, ended } = run('start', '--no-open');
  expect((await ended)[0], said.text).toBe(0);
  expect(said.text).toContain('daemon running');
});

it('says after Ctrl+C that the old one ends all the same, and how to start again', async () => {
  const asked = once(old.stdout as NonNullable<typeof old.stdout>, 'data');
  const { child, said, ended } = run('restart', '--no-open');
  await asked;
  child.kill('SIGINT');
  expect((await ended)[0]).toBe(130);
  expect(said.text).toBe(
    `\nInterrupted. Salidium (process ${old.pid}) was asked to stop and ends by itself. When it has ended, nothing runs. To start Salidium then: npx salidium start\n`,
  );
});
