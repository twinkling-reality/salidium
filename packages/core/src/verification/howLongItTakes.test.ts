import { describe, expect, it } from 'vitest';
import type { Activity } from '../state/runState.ts';
import { concludeChecks } from './concludeChecks.ts';
import { judgeCommand } from './judgeCommand.ts';
import { planCommand } from './planCommand.ts';
import { scriptTextOf } from './scriptText.ts';

/** Four times as much takes four times as long, on a busy computer up to six. By the square it would take sixteen. */
const AT_MOST = 8;

/** So long the shorter one runs at each try, in milliseconds. One run can be over within a tick of the clock. */
const LONG_ENOUGH = 5;

/**
 * How many times as long the second takes. Both run equally often, are tried in turns, and the least of
 * each counts, because what else runs on this computer only ever adds to it.
 */
function timesAsLong(one: () => void, two: () => void): number {
  const spent = (run: () => void, times: number) => {
    const from = performance.now();
    for (let i = 0; i < times; i += 1) run();
    return performance.now() - from;
  };
  let times = 1;
  while (spent(one, times) < LONG_ENOUGH) times *= 2;
  const tries = Array.from({ length: 20 }, () => [spent(one, times), spent(two, times)] as const);
  return Math.min(...tries.map(([, time]) => time)) / Math.min(...tries.map(([time]) => time));
}

describe('a long command', () => {
  it.each<[string, (n: number) => string, (n: number) => string]>([
    ['steps', (n) => 'npx tsc --noEmit && echo ok; '.repeat(n), () => 'ok'],
    ['lines', () => 'npx tsc --noEmit && echo ok', (n) => 'some words\n'.repeat(n * 50)],
    ['loops', (n) => 'for p in a b; do npx tsc --noEmit || break; done; '.repeat(n), () => ''],
    [
      'words in a line',
      () => 'npx tsc --noEmit; echo "$a x $a x $b y"',
      (n) => 'x '.repeat(n * 50),
    ],
    ['signs in a line', () => 'npx tsc --noEmit; echo "$a x"', (n) => ' '.repeat(n * 500)],
  ])('of four times the %s takes at most eight times as long', (_, command, output) => {
    const ask = (n: number) => {
      const plan = planCommand(command(n), '/repo/shop');
      const lines = output(n).split('\n');
      return () => void concludeChecks(plan, { ends: 'ok', lines, complete: true });
    };
    expect(timesAsLong(ask(120), ask(480))).toBeLessThan(AT_MOST);
  });
});

it('looks once for the version in the line with which npm begins a script', () => {
  const ask = (n: number) => () => void scriptTextOf('npm test', [`> ${'a@'.repeat(n * 20)}`]);
  expect(timesAsLong(ask(120), ask(480))).toBeLessThan(AT_MOST);
});

describe('a long record', () => {
  const judge = (command: string, output: string) => {
    const exit = { observation: 'explicit' as const, code: 0 };
    const activity: Activity = {
      callId: 'c',
      toolName: 'Bash',
      kind: 'command',
      title: '',
      input: { kind: 'command', command, cwd: '/repo/shop' },
      startedAt: '2026-12-25T10:00:00.000Z',
      status: 'completed',
      isError: false,
      seqCalled: 1,
      eventIds: [],
      exit,
      result: {
        kind: 'command',
        exit,
        outputExcerpt: output,
        outputChars: output.length,
        truncated: false,
      },
    };
    return judgeCommand(activity, '/repo/shop', 'claude-code');
  };

  it.each<[string, string | ((n: number) => string), (n: number) => string]>([
    [
      'limits that were missed',
      'npm test 2>&1 | tail -20; ls',
      (n) => 'ERROR: Coverage for lines (1%) does not meet\n'.repeat(n),
    ],
    [
      'results',
      'cat notes.md; npm test 2>&1 | tail -200; node other.mjs',
      (n) => ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n'.repeat(n),
    ],
    [
      'lines of a file',
      'npx vitest run; npx tsc --noEmit; echo "== $a"; cat notes.md',
      (n) => 'error: no such account: a\n'.repeat(n),
    ],
    ['letters in the name of a package', 'npm test; ls', (n) => `> ${'a@'.repeat(n * 20)}`],
    [
      'errors of a compiler',
      'make test; make lint; python3 -m unittest',
      (n) => 'error: no\n'.repeat(n * 5),
    ],
    [
      'scripts of other names',
      (n) => Array.from({ length: n }, (_, i) => `npm run a${i}`).join('; '),
      (n) => 'some words\n'.repeat(n * 20),
    ],
    [
      'scripts and results',
      (n) => 'npm test; '.repeat(n),
      (n) => ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n'.repeat(n),
    ],
  ])('with four times the %s takes at most eight times as long', (_, command, output) => {
    const ask = (n: number) => {
      const [words, text] = [typeof command === 'string' ? command : command(n), output(n)];
      return () => void judge(words, text);
    };
    expect(timesAsLong(ask(120), ask(480))).toBeLessThan(AT_MOST);
  });
});
