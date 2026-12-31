import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearsPauseOnRun } from './pauseOnRun.ts';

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
  home = mkdtempSync(join(tmpdir(), 'salidium-pause-alone-'));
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

describe('a pause a person set ends without a person', () => {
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

  it.each(['compact', 'optimize'])(
    'stays when storage is made smaller with `storage %s`',
    (command) => {
      expect(run('start').status).toBe(0);
      expect(run('pause').status).toBe(0);
      const result = run('storage', command, '--yes');
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(paused()).toBe(true);
    },
    90_000,
  );

  it('stays when a companion display is paired from the menu bar, which says nothing about it', () => {
    // SalidiumMenuBar.swift offers this while paused and runs exactly this, without --no-resume.
    const now = Date.now();
    const pause = {
      reason: 'manual' as const,
      manualFrom: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    };
    expect(clearsPauseOnRun('companion', 'pair', ['companion', 'pair', '--json'], pause)).toBe(
      false,
    );
  });
});
