import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import { expect, it } from 'vitest';

/** What a person sees who types a command that does not exist. */
function typed(command: string): { status: number | null; stdout: string; lines: string[] } {
  const home = mkdtempSync(join(tmpdir(), 'salidium-nearest-'));
  const isolation = isolateProviders();
  try {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--conditions=development', join(import.meta.dirname, 'main.ts'), command],
      { encoding: 'utf8', timeout: 40_000, env: isolation.environment({ SALIDIUM_HOME: home }) },
    );
    return { status, stdout, lines: stderr.trimEnd().split('\n') };
  } finally {
    isolation.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

it.each([
  ['stauts', 'status'],
  ['unistall', 'uninstall'],
  ['hooks', 'install-hooks'],
])(
  'names what comes nearest to `%s` and says the error last',
  (command, meant) => {
    const { status, stdout, lines } = typed(command);
    expect(status).toBe(2);
    expect(stdout).toBe('');
    expect(lines).toHaveLength(2);
    const named = lines[0]?.match(/npx salidium [a-z-]+/g) ?? [];
    expect(named).toContain(`npx salidium ${meant}`);
    expect(named.length).toBeLessThanOrEqual(3);
    expect(lines[1]).toBe(
      `unknown command: ${command}. See all of them with \`npx salidium help\`.`,
    );
  },
  60_000,
);

it('names no command when none comes near', () => {
  expect(typed('xyzzy').lines).toEqual([
    'unknown command: xyzzy. See all of them with `npx salidium help`.',
  ]);
}, 60_000);
