import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';

let home: string;
let isolation: ReturnType<typeof isolateProviders>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-wording-'));
  mkdirSync(home, { recursive: true });
  isolation = isolateProviders();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  isolation.dispose();
});

const run = (...args: string[]) =>
  spawnSync(
    process.execPath,
    ['--conditions=development', join(import.meta.dirname, 'main.ts'), ...args],
    {
      encoding: 'utf8',
      timeout: 9_000,
      env: isolation.environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '7',
        SALIDIUM_NO_GIT: '1',
      }),
    },
  ).stdout;

it('stop during a pause does not say that the work of the pause will be read', () => {
  expect(run('pause')).toMatch(/is not recorded, also not later/);
  expect(run('stop')).not.toMatch(
    /What your agents do until Salidium starts again is read from their own files/,
  );
}, 20_000);

it('doctor and install-hooks do not say that Codex is asked', () => {
  const installed = run('install-hooks', 'codex');
  expect.soft(installed).toMatch(/Codex: connected/);
  expect.soft(installed).not.toMatch(/ask Codex for the current trust state/);
  expect.soft(run('doctor')).not.toMatch(/ask Codex for the current trust state/);
}, 30_000);
