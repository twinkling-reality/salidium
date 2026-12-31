import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Both agents present, with the Claude Code settings behind a link, and a home of its own. */
function machine() {
  const root = mkdtempSync(join(tmpdir(), 'salidium-hooks-attack-'));
  roots.push(root);
  const claude = join(root, 'claude');
  const codex = join(root, 'codex');
  mkdirSync(claude);
  mkdirSync(codex);
  const linked = join(root, 'dotfiles.json');
  writeFileSync(linked, '{ "model": "mine" }\n');
  symlinkSync(linked, join(claude, 'settings.json'));
  const run = (command: string) =>
    spawnSync(
      process.execPath,
      ['--conditions=development', join(import.meta.dirname, '..', 'main.ts'), command],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SALIDIUM_HOME: join(root, 'salidium'),
          CLAUDE_CONFIG_DIR: claude,
          CODEX_HOME: codex,
        },
      },
    );
  const codexHooks = () => {
    try {
      return readFileSync(join(codex, 'hooks.json'), 'utf8').includes('SALIDIUM_HOOK');
    } catch {
      return false;
    }
  };
  return { linked, run, codexHooks };
}

describe('one agent whose settings cannot be written', () => {
  it('does not keep the hooks of the other one from being removed', () => {
    const { linked, run, codexHooks } = machine();
    expect(run('install-hooks').status).toBe(0);
    expect(codexHooks()).toBe(true);
    rmSync(linked);
    const { stderr } = run('uninstall-hooks');
    expect(stderr).toContain('there is no file there');
    expect(codexHooks()).toBe(false);
  }, 30_000);

  it('does not keep the other one from being connected', () => {
    const { linked, run, codexHooks } = machine();
    chmodSync(linked, 0o444);
    expect(run('install-hooks').stderr).toContain('is read-only');
    expect(codexHooks()).toBe(true);
  }, 30_000);
});
