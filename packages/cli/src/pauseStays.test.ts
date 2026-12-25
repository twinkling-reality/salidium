import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { localTime } from '@salidium/core';
import { pauseCollection } from '@salidium/daemon';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entry = join(import.meta.dirname, 'main.ts');
let home: string;
let isolation: ProviderIsolation;
const started: number[] = [];

const environment = () =>
  isolation.environment({
    SALIDIUM_HOME: home,
    SALIDIUM_PORT: '0',
    SALIDIUM_HISTORY_DAYS: '0',
    SALIDIUM_NO_GIT: '1',
    SALIDIUM_EXPLAINER: 'off',
  });
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--conditions=development', entry, ...args], {
    encoding: 'utf8',
    timeout: 40_000,
    env: environment(),
  });
const paused = () => existsSync(join(home, 'hooks-paused'));
const daemonPid = () =>
  (JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')) as { pid: number }).pid;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-pause-stays-'));
  isolation = isolateProviders();
});
afterEach(async () => {
  try {
    started.push(daemonPid());
  } catch {
    /* None was running. */
  }
  for (const pid of started.splice(0))
    if (alive(pid)) {
      process.kill(pid, 'SIGTERM');
      await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
    }
  isolation.dispose();
  rmSync(home, { recursive: true, force: true });
});

describe('a pause a person set', () => {
  it('stays when the login service starts the daemon again after a crash or a restart of the Mac', async () => {
    expect(run('start').status).toBe(0);
    const first = daemonPid();
    expect(run('pause').status).toBe(0);
    process.kill(first, 'SIGKILL');
    await expect.poll(() => alive(first)).toBe(false);
    expect(paused()).toBe(true);
    // What launch-daemon.sh runs, at login and after every exit that was not clean.
    const again = spawn(process.execPath, ['--conditions=development', entry, 'daemon'], {
      env: environment(),
      stdio: 'ignore',
    });
    if (again.pid) started.push(again.pid);
    await expect.poll(() => daemonPid(), { timeout: 15_000 }).toBe(again.pid);
    expect(paused()).toBe(true);
  }, 60_000);

  it('stays when Salidium is started again, until `resume`, and the start says so', () => {
    expect(run('start').status).toBe(0);
    expect(run('pause').status).toBe(0);
    const { expiresAt } = JSON.parse(readFileSync(join(home, 'hooks-paused'), 'utf8')) as {
      expiresAt: string;
    };
    const said = `Your pause goes on until ${localTime(expiresAt)}. End it with \`npx salidium resume\`.\n`;
    expect(run('start').stderr).toBe(said);
    expect(paused()).toBe(true);
    // A stop on top of the pause ends with the next start, and the pause goes on.
    expect(run('stop').status).toBe(0);
    expect(run('status').stdout).toContain('Your pause');
    expect(run('restart', '--no-open').stderr).toBe(said);
    expect(run('status').stdout).toContain(
      `Collection: Paused until ${localTime(expiresAt)}, or until`,
    );
    expect(run('resume').status).toBe(0);
    expect(paused()).toBe(false);
    expect(run('start').stderr).toBe('');
  }, 90_000);

  it.each(['compact', 'optimize'])(
    'stays when storage is made smaller with `storage %s`',
    (command) => {
      expect(run('start').status).toBe(0);
      expect(run('pause').status).toBe(0);
      // Most of it is over already, so that a new end would be seen.
      const marker = join(home, 'hooks-paused');
      const until = new Date(Date.now() + 60 * 60_000).toISOString();
      const pause = JSON.parse(readFileSync(marker, 'utf8')) as object;
      writeFileSync(marker, JSON.stringify({ ...pause, expiresAt: until, manualUntil: until }));
      const result = run('storage', command, '--yes');
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(run('status').stdout).toContain(
        `Collection: Paused until ${localTime(until)}, or until`,
      );
    },
    90_000,
  );

  it('stays when it was set while storage was made smaller, and that is said', async () => {
    expect(run('start').status).toBe(0);
    const work = spawn(
      process.execPath,
      ['--conditions=development', entry, 'storage', 'compact', '--yes'],
      { env: environment(), stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let said = '';
    work.stderr.on('data', (chunk) => {
      said += String(chunk);
    });
    const ended = once(work, 'exit');
    await expect.poll(paused, { timeout: 20_000, interval: 5 }).toBe(true);
    const { manualUntil } = pauseCollection(home);
    await ended;
    expect(paused()).toBe(true);
    expect(said).toBe(
      `Your pause goes on until ${localTime(String(manualUntil))}. End it with \`npx salidium resume\`.\n`,
    );
  }, 90_000);

  it('is not read out of the hold that storage work left when it was killed', () => {
    pauseCollection(home, 'maintenance');
    expect(run('status').stdout).toContain(
      'Collection: On hold for storage work, until Salidium starts\n',
    );
    expect(run('doctor').stdout).toContain('on hold for storage work');
    // Killed before it stopped the daemon, which goes on beside the hold.
    expect(run('start').status).toBe(0);
    pauseCollection(home, 'maintenance');
    expect(run('start').status).toBe(0);
    expect(paused()).toBe(false);
  }, 60_000);

  it('says so when a clock that was set back kept it from being left out', () => {
    pauseCollection(home, 'manual', new Date(Date.now() + 60 * 60_000));
    expect(run('resume').stdout).toContain(
      'The clock of this computer was set back during your pause, so what your agents did in it is recorded all the same.\n',
    );
    pauseCollection(home, 'manual', new Date(Date.now() - 60 * 60_000));
    expect(run('resume').stdout).not.toContain('clock');
  }, 60_000);
});
