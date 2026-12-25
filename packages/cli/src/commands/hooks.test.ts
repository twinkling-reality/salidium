import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A home with both agents in it, and the hooks commands run there as a person runs them. */
function machine() {
  const root = mkdtempSync(join(tmpdir(), 'salidium-hooks-command-'));
  roots.push(root);
  const claude = join(root, 'claude');
  const codex = join(root, 'codex');
  mkdirSync(claude);
  mkdirSync(codex);
  const claudeSettings = join(claude, 'settings.json');
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--conditions=development', join(import.meta.dirname, '..', 'main.ts'), ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          SALIDIUM_HOME: join(root, 'salidium'),
          CLAUDE_CONFIG_DIR: claude,
          CODEX_HOME: codex,
        },
      },
    );
  const codexHooks = () => readFileSync(join(codex, 'hooks.json'), 'utf8');
  return { claudeSettings, run, codexHooks };
}

describe('the hooks commands when one agent has settings that cannot be changed', () => {
  it('connects the other agent, names the one that failed, and exits 1', () => {
    const { claudeSettings, run, codexHooks } = machine();
    writeFileSync(claudeSettings, '{ "model": "mine" }\n');
    chmodSync(claudeSettings, 0o444);
    const { status, stdout, stderr } = run('install-hooks');
    expect(codexHooks()).toContain('SALIDIUM_HOOK');
    expect(stdout).toContain('Codex: connected');
    expect(stderr).toMatch(/^Claude Code: not connected\. .*is read-only/);
    expect(status).toBe(1);
  }, 30_000);

  it('says once what Codex asks of a person', () => {
    const { run } = machine();
    const notes = (text: string) => text.split('\n').filter((line) => line.includes('/hooks in'));
    expect(notes(run('install-hooks', 'codex').stdout)).toEqual([
      '  note: Open /hooks in Codex and trust the new Salidium hooks once.',
    ]);
    expect(notes(run('install-hooks', 'codex').stdout)).toEqual([
      expect.stringContaining('Codex hook approval is not known.'),
    ]);
  }, 30_000);

  it('removes the hooks of the other agent, names the one that failed, and exits 1', () => {
    const { claudeSettings, run, codexHooks } = machine();
    expect(run('install-hooks').status).toBe(0);
    writeFileSync(claudeSettings, '{ "model": ');
    const { status, stdout, stderr } = run('uninstall-hooks');
    expect(codexHooks()).not.toContain('SALIDIUM_HOOK');
    expect(stdout).toContain('Codex: removed');
    expect(stderr).toMatch(/^Claude Code: not removed\. .*is not valid JSON/);
    expect(status).toBe(1);
    expect(readFileSync(claudeSettings, 'utf8')).toBe('{ "model": ');
  }, 30_000);
});
