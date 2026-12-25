import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
