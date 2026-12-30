import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { wrongGateFlag } from './gateFlags.ts';

type Command = Parameters<typeof wrongGateFlag>[0];
const COMMANDS: readonly Command[] = [
  'review',
  'verify',
  'invariants',
  'check-session',
  'tests',
  'graph',
  'explore',
  'diagnostics',
  'pack',
  'catalog',
  'compare',
  'tour',
  'checkpoint',
  'scip',
];
const root = join(import.meta.dirname, '../../../..');

describe('an option that a command with a gate does not have', () => {
  it.each([
    ['verify', '--fail-on-invariants', 'Nearest: --fail-on-invariant.'],
    ['verify', '--fail-on-tests', 'Nearest: --fail-on-'],
    ['verify', '--runtests', 'Nearest: --run-tests.'],
    ['review', '--fail-on-invarient', 'Nearest: --fail-on-invariant.'],
    ['review', '--fail-on-dataflow', '`salidium verify` has it.'],
    ['review', '--fail-on-invariant=true', '--fail-on-invariant takes no value'],
    ['invariants', '--recrod', 'Nearest: --record.'],
    ['check-session', '--fail-on-dirft', 'Nearest: --fail-on-drift.'],
  ] as const)('%s %s', (command, flag, said) => {
    expect(wrongGateFlag(command, [command, flag])).toContain(said);
    expect(wrongGateFlag(command, [command, '.', '--json', flag, 'x'])).toContain(said);
  });

  it('takes the word behind an option for its value', () => {
    expect(wrongGateFlag('verify', ['verify', '--patch', '-', '--fail-on-risk', 'high'])).toBe(
      undefined,
    );
    expect(wrongGateFlag('review', ['review', '--base=a=b', '--head', '--odd'])).toBe(undefined);
  });
});

describe('an option without what belongs to it', () => {
  // `--base=$BASE` with an empty BASE looked at the folder instead, which has no edits in CI.
  it.each([
    ['verify', '--base'],
    ['verify', '--invariants'],
    ['verify', '--prefix'],
    ['verify', '--session'],
    ['review', '--base'],
    ['review', '--format'],
    ['tests', '--base'],
    ['graph', '--symbol'],
    ['pack', '--query'],
    ['invariants', '--invariants'],
  ] as const)('%s %s', (command, flag) => {
    const said = `Missing value for ${flag}.`;
    expect(wrongGateFlag(command, [command, '.', `${flag}=`, '--json'])).toBe(said);
    expect(wrongGateFlag(command, [command, '.', `${flag}=  `])).toBe(said);
    expect(wrongGateFlag(command, [command, '.', flag, ''])).toBe(said);
    expect(wrongGateFlag(command, [command, '.', flag])).toBe(said);
  });

  it.each(['verify', 'review'] as const)('%s with an end and no start of a range', (command) => {
    const said = wrongGateFlag(command, [command, '.', '--head=main', '--fail-on-invariant']);
    expect(said).toContain('--base');
    expect(wrongGateFlag(command, [command, '.', '--head', 'b', '--base', 'a'])).toBe(undefined);
  });

  it('tests with an end and no start of a range', () => {
    expect(wrongGateFlag('tests', ['tests', '.', '--head=main'])).toContain('--base');
    expect(wrongGateFlag('tests', ['tests', '.', '--head=b', '--base=a'])).toBe(undefined);
  });
});

describe('an option that another command does not have', () => {
  it.each([
    ['tests', '--bsae=HEAD~1', 'Nearest: --base.'],
    ['graph', '--sybmol=pay', 'Nearest: --symbol.'],
    ['pack', '--budget=900', 'Nearest: --budget-tokens.'],
    ['catalog', '--no-ndalock', 'Nearest: --no-nda-lock.'],
    ['checkpoint', '--comit=HEAD', 'Nearest: --commit.'],
  ] as const)('%s %s', (command, flag, said) => {
    expect(wrongGateFlag(command, [command, flag])).toContain(said);
  });
});

describe('what Salidium itself writes and documents', () => {
  /** Hooks and guardrails that 0.8.0 to 0.10.0 put into a repository or into an agent's settings. */
  it.each([
    ['review', '--fail-on-invariant --fail-on-risk=high'],
    ['review', '--fail-on-invariant --fail-on-risk=medium'],
    ['verify', '--fail-on-invariant --fail-on-dataflow --fail-on-risk=high --json'],
    ['verify', '--json'],
  ] as const)('%s %s', (command, flags) => {
    expect(wrongGateFlag(command, [command, ...flags.split(' ')])).toBe(undefined);
  });

  it('knows every option in the help, the README and the documentation', () => {
    const seen = new Set<string>();
    for (const file of [
      'packages/cli/src/main.ts',
      'packages/cli/src/commands/checkSession.ts',
      'README.md',
      'docs/using-salidium.md',
      'docs/ci/salidium-review.yml',
    ]) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const command of COMMANDS) {
        const entry = new RegExp(
          `(?:^ {2}|npx (?:--yes )?|\\| \`)salidium ${command}(?![\\w-])`,
          'gm',
        );
        for (const { index } of text.matchAll(entry)) {
          // To the next command, table row or empty line.
          const rest = text.slice(index + 6);
          const end = rest.search(/\n\s*\n|\n\||\n {2}salidium |\n```/);
          const flags = rest.slice(0, end).match(/(?<![\w-])--[a-z][a-z-]*[a-z]/g) ?? [];
          for (const flag of flags) {
            if (['--test', '--yes', '--fail-on'].includes(flag)) continue;
            // Its help says which other commands use the index.
            if (command === 'scip' && flag === '--precise') continue;
            seen.add(`${command} ${flag}`);
            const said = wrongGateFlag(
              command,
              [command, flag, 'x', '--base=y'].slice(
                0,
                ['review', 'verify', 'tests'].includes(command) ? 4 : 3,
              ),
            );
            expect(said, `${file}: ${command} ${flag}`).toBe(undefined);
          }
        }
      }
    }
    expect(seen.size).toBeGreaterThan(25);
  });
});
