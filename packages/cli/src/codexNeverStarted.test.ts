import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { afterEach, expect, it } from 'vitest';

const directory = mkdtempSync(join(tmpdir(), 'salidium-codex-idle-'));
const isolation = isolateProviders();
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  isolation.dispose();
});

/** Codex contacts its own servers as soon as it runs, and Salidium says that it sends nothing. */
it('starts no Codex to find out whether its hooks were approved', () => {
  const home = join(directory, 'home');
  const bin = join(directory, 'bin');
  const started = join(directory, 'started');
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\n: > '${started}'\n`);
  chmodSync(join(bin, 'codex'), 0o700);
  const environment = isolation.environment({
    SALIDIUM_HOME: home,
    SALIDIUM_PORT: '0',
    SALIDIUM_HISTORY_DAYS: '0',
    SALIDIUM_NO_GIT: '1',
  });
  environment.PATH = [bin, environment.PATH].join(delimiter);
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--conditions=development', join(import.meta.dirname, 'main.ts'), ...args],
      { encoding: 'utf8', timeout: 40_000, env: environment },
    );
  const connected = run('install-hooks', 'codex');
  expect(connected.status).toBe(0);
  expect(connected.stdout).toContain('Open /hooks in Codex and trust the new Salidium hooks once.');
  expect(connected.stdout).not.toMatch(/ask Codex/i);
  expect(run('start').status).toBe(0);
  try {
    expect(run('status').stdout).toContain('approval: Not known, see /hooks in Codex');
    const { stdout } = run('doctor');
    // Once: it used to say below that it does not know what it had just said that it asks.
    expect(stdout.split('\n').filter((line) => /approv/i.test(line))).toEqual([
      expect.stringContaining('Codex hook approval is not known'),
    ]);
    expect(stdout).not.toMatch(/ask Codex/i);
    expect(existsSync(started)).toBe(false);
  } finally {
    run('stop');
  }
}, 120_000);
