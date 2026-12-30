import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { expect, it } from 'vitest';

it.each([
  ['doctor', 'store not made yet; Salidium makes it at the first start'],
  ['status', 'Store (exact): Not made yet; Salidium makes it at the first start'],
])(
  '`%s` calls the store of a new home new, not unavailable',
  (command, line) => {
    const folder = mkdtempSync(join(tmpdir(), 'salidium-new-home-'));
    const home = join(folder, 'salidium');
    const isolation = isolateProviders();
    try {
      const { stdout } = spawnSync(
        process.execPath,
        ['--conditions=development', join(import.meta.dirname, 'main.ts'), command],
        { encoding: 'utf8', timeout: 40_000, env: isolation.environment({ SALIDIUM_HOME: home }) },
      );
      expect(stdout.split('\n')).toContain(line);
      expect(existsSync(join(home, 'salidium.db'))).toBe(false);
    } finally {
      isolation.dispose();
      rmSync(folder, { recursive: true, force: true });
    }
  },
  60_000,
);

it('says that its folder cannot be made, and what helps', () => {
  const folder = mkdtempSync(join(tmpdir(), 'salidium-no-home-'));
  const isolation = isolateProviders();
  try {
    // A folder inside a file cannot be made by anybody, also not by root.
    writeFileSync(join(folder, 'file'), '');
    const home = join(folder, 'file', 'salidium');
    for (const command of ['start', 'graph']) {
      const { status, stderr } = spawnSync(
        process.execPath,
        ['--conditions=development', join(import.meta.dirname, 'main.ts'), command],
        {
          cwd: import.meta.dirname,
          encoding: 'utf8',
          timeout: 40_000,
          env: isolation.environment({ SALIDIUM_HOME: home }),
        },
      );
      expect([command, status, stderr]).toEqual([
        command,
        1,
        `Salidium could not make its folder ${home} (ENOTDIR). Set SALIDIUM_HOME to a folder that you can write in.\n`,
      ]);
    }
  } finally {
    isolation.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
