import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHookCommand } from './hookInstall.ts';

/*
 * `salidium uninstall` ends with: "Hooks you added with salidium hook install or --with-guardrails:
 * salidium hook uninstall". These follow that line word for word, with settings in a temporary folder.
 */
describe('salidium hook uninstall, as the last line of salidium uninstall says it', () => {
  let base: string;
  let repo: string;
  let agents: string;
  let said: string;
  const run = (...words: string[]) => {
    said = '';
    const io = {
      out: (text: string) => {
        said += text;
      },
      err: (text: string) => {
        said += text;
      },
    };
    return runHookCommand(['hook', ...words, `--config-dir=${agents}`], {
      home: join(base, 'salidium'),
      cwd: repo,
      io,
    });
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'hook-removal-')));
    repo = join(base, 'repo');
    agents = join(base, 'agents');
    mkdirSync(repo);
    mkdirSync(agents);
    execFileSync('git', ['init', '-q', repo]);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it.each([
    ['claude-code', join('.claude', 'settings.json')],
    ['codex', join('.codex', 'hooks.json')],
  ])('takes the guardrail hooks out of %s', (agent, file) => {
    expect(run('install', agent)).toBe(0);
    expect(readFileSync(join(agents, file), 'utf8')).toContain('salidium');
    run('uninstall');
    expect(readFileSync(join(agents, file), 'utf8'), said).not.toContain('salidium');
  });

  it('takes the pre-push hook out of the repository', () => {
    expect(run('install', 'pre-push')).toBe(0);
    const hook = join(repo, '.git', 'hooks', 'pre-push');
    expect(readFileSync(hook, 'utf8')).toContain('salidium');
    run('uninstall');
    let left = '';
    try {
      left = readFileSync(hook, 'utf8');
    } catch {}
    expect(left, said).not.toContain('salidium');
  });

  it('takes the pre-commit hook out of the repository', () => {
    expect(run('install')).toBe(0);
    run('uninstall');
    expect(said).toContain('pre-commit: removed');
  });
});
