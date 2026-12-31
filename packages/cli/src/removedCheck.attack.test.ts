import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installClaudeCodeHooks } from './hookInstaller.ts';

let home = '';
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A command of the person's own that still carries the mark, because they changed our entry. */
describe.each([
  ['a command in place of ours', './scripts/lint.sh'],
  ['a command behind ours', 'salidium verify --json; ./scripts/lint.sh'],
])('a marked hook with %s', (_name, command) => {
  it.each([
    ['uninstall-hooks', true],
    ['install-hooks', false],
  ])('is not taken out by %s', (_command, remove) => {
    home = mkdtempSync(join(tmpdir(), 'salidium-mark-'));
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'));
    const hook = { type: 'command', command, salidiumManaged: true };
    writeFileSync(
      settings,
      JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [hook] }] } }),
    );
    installClaudeCodeHooks(home, join(home, 'state'), remove, {});
    expect(readFileSync(settings, 'utf8')).toContain('./scripts/lint.sh');
  });
});
