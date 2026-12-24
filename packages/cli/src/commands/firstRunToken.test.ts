import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';

const entry = join(import.meta.dirname, '..', 'main.ts');
let home: string;
let isolation: ProviderIsolation;

const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--conditions=development', entry, ...args], {
    encoding: 'utf8',
    timeout: 40_000,
    env: isolation.environment({
      SALIDIUM_HOME: home,
      SALIDIUM_PORT: '0',
      SALIDIUM_HISTORY_DAYS: '0',
      SALIDIUM_NO_GIT: '1',
      SALIDIUM_EXPLAINER: 'off',
    }),
  });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-first-run-'));
  isolation = isolateProviders();
});

afterEach(() => {
  run('stop');
  isolation.dispose();
  rmSync(home, { recursive: true, force: true });
});

it('does not print the access token on a first run without a terminal', () => {
  const first = run('up', '--no-open', '--yes');
  expect(first.status).toBe(0);
  const { token } = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')) as {
    token: string;
  };
  expect(token).toHaveLength(64);
  expect(first.stdout).toContain('http://127.0.0.1:');
  expect(first.stdout.includes(token)).toBe(false);

  const opened = run('open', '--no-open');
  expect(opened.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ \(run this in a terminal/);
  expect(opened.stdout.includes(token)).toBe(false);
}, 60_000);
