import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { localTime } from '@salidium/core';
import { createConsumerCredential, pauseCollection } from '@salidium/daemon';
import { expect, it } from 'vitest';

it('leaves a time that cannot be read as it is', () => {
  expect(localTime('soon')).toBe('soon');
});

it.each(['Pacific/Auckland', 'America/St_Johns'])(
  'prints times as the clock on the wall shows them in %s',
  (zone) => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-local-time-'));
    const isolation = isolateProviders();
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ['--conditions=development', join(import.meta.dirname, 'main.ts'), ...args],
        {
          encoding: 'utf8',
          timeout: 40_000,
          env: isolation.environment({ SALIDIUM_HOME: home, TZ: zone }),
        },
      ).stdout;
    const wall = (at: string) =>
      new Date(at).toLocaleString('sv-SE', {
        timeZone: zone,
        dateStyle: 'short',
        timeStyle: 'short',
      });
    try {
      const { expiresAt } = pauseCollection(home);
      const { credential } = createConsumerCredential(home, 'my tool');
      expect(run('status')).toContain(`Collection: Paused until ${wall(expiresAt)}, or until`);
      expect(run('consumer', 'list')).toContain(`  ${wall(credential.createdAt)}  my tool\n`);
      // A program compares times, so it gets them as they are stored.
      expect(run('consumer', 'list', '--json')).toContain(credential.createdAt);
      for (const command of ['status', 'doctor', 'stop'])
        expect(run(command)).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:\d\d/);
    } finally {
      isolation.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  },
  90_000,
);
