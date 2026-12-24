import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { SqliteStore } from '@salidium/daemon';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entry = join(import.meta.dirname, 'main.ts');
let home: string;
let isolation: ProviderIsolation;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-damaged-store-'));
  isolation = isolateProviders();
  const store = new SqliteStore(join(home, 'salidium.db'));
  store.close();
});
afterEach(() => {
  isolation.dispose();
  rmSync(home, { recursive: true, force: true });
});

const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--conditions=development', entry, ...args], {
    encoding: 'utf8',
    timeout: 40_000,
    env: isolation.environment({ SALIDIUM_HOME: home, SALIDIUM_NO_GIT: '1' }),
  });

describe('a store that cannot be read', () => {
  it.each([
    ['cut to half', (db: string) => truncateSync(db, Math.floor(statSync(db).size / 2))],
    ['not a database', (db: string) => writeFileSync(db, 'x'.repeat(8192))],
  ])(
    'is critical when it was %s, with the file and what to do',
    (_, damage) => {
      const db = join(home, 'salidium.db');
      damage(db);
      const status = run('status');
      expect(status.stdout).toContain('Health: Critical');
      expect(status.stdout).toContain(`cannot start: ${db}`);
      expect(status.stdout).toContain('move the file away');
      expect(status.status).toBe(4);
      const json = JSON.parse(run('status', '--json').stdout) as {
        operations?: { health: { store: { integrity: string } } };
      };
      expect(JSON.stringify(json)).toContain('"integrity":"failed"');
      expect(run('doctor').stdout).toContain(`cannot start: ${db}`);
    },
    60_000,
  );

  it('is not a healthy one while Salidium does not run', () => {
    const { stdout } = run('status');
    expect(stdout).toContain('Health: Not running');
    expect(stdout).not.toContain('cannot start');
  }, 60_000);
});
