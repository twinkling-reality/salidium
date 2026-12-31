import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Runs once, right after the settings were read: what an agent writes while Salidium works. */
const meanwhile: { file: string; run: (() => void) | undefined } = { file: '', run: undefined };

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const read = (...args: Parameters<typeof fs.readFileSync>) => {
    const text = fs.readFileSync(...args);
    if (args[0] === meanwhile.file) {
      const run = meanwhile.run;
      meanwhile.run = undefined;
      run?.();
    }
    return text;
  };
  return { ...fs, default: { ...fs, readFileSync: read }, readFileSync: read };
});

const { connectBuiltInHooks } = await import('./hookConfiguration.ts');
const { realpathSync } = await import('node:fs');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function linkedHome(settings: string) {
  const root = mkdtempSync(join(tmpdir(), 'salidium-settings-attack-'));
  roots.push(root);
  const userHome = join(root, 'user');
  mkdirSync(join(userHome, '.claude'), { recursive: true });
  const target = join(root, 'agent.json');
  writeFileSync(target, settings);
  symlinkSync(target, join(userHome, '.claude', 'settings.json'));
  return { userHome, home: join(root, 'salidium'), target: realpathSync(target) };
}

describe('settings that change while hooks are connected', () => {
  it.each([
    ['another program saves a new setting', '{ "model": "mine" }\n'],
    // A program that truncates and then writes leaves the file empty for a moment.
    ['another program is in the middle of saving', ''],
  ])('keeps them when %s', (_, atRead) => {
    const { userHome, home, target } = linkedHome(atRead);
    const saved = { model: 'mine', permissions: { deny: ['Bash(rm:*)'] } };
    meanwhile.file = target;
    meanwhile.run = () => writeFileSync(target, JSON.stringify(saved));
    try {
      connectBuiltInHooks('claude-code', userHome, home, {});
    } catch {
      // Refusing is as good as keeping both: the settings have to be there in the end.
    }
    expect(meanwhile.run).toBeUndefined();
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject(saved);
  });
});
