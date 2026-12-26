// biome-ignore-all lint/suspicious/noTemplateCurlyInString: variables of the shell are the subject.
import { describe, expect, it } from 'vitest';
import { complaintsIn } from './complaints.ts';
import { concludeChecks, type Ending, type Open } from './concludeChecks.ts';
import { planCommand } from './planCommand.ts';
import type { Said } from './recordedLines.ts';

/*
 * Commands that really ran, on 25 and 26 December 2026, in zsh 5.9 as Claude Code starts it and in bash 3.2
 * as Codex does, once for each way in which their checks can end. The checks were the stand-ins of
 * testing/shell, which write down how they ended. `new Machine().explore(command, 'claude in zsh')`
 * of testing/shell/shellRuns.ts records another one.
 *
 * A record: how the command ended, what it printed, and what follows for each check. Where the walk
 * says less than the runs show, the last words are what happened in all runs that left this record.
 * Of a check that a loop tries until it passes, that is what its last run did.
 */
type Recorded = readonly [end: number, output: string, says: string, was?: string];
type Command = readonly [command: string, ...records: Recorded[]];

const IN_BOTH: readonly Command[] = [
  ['npx tsc --noEmit', [0, '', 'passed'], [1, '', 'failed']],
  ['npx tsc --noEmit && echo TYPES OK', [0, 'TYPES OK', 'passed'], [1, '', 'failed']],
  [
    'npx tsc --noEmit || echo FAILED; git status --short',
    [0, '', 'passed'],
    [0, 'FAILED', 'failed'],
  ],
  ['npx tsc --noEmit; echo "exit $?"', [0, 'exit 0', 'passed'], [0, 'exit 1', 'failed']],
  ['npx tsc --noEmit | tail -5', [0, '', 'passed or failed']],
  ['set -o pipefail; npx tsc --noEmit | tail -5', [0, '', 'passed'], [1, '', 'failed']],
  [
    'set -o pipefail; npx tsc --noEmit | tail -5 && echo TYPES OK',
    [0, 'TYPES OK', 'passed'],
    [1, '', 'failed'],
  ],
  ['! npx tsc --noEmit', [1, '', 'passed'], [0, '', 'failed']],
  [
    'npx tsc --noEmit && npx eslint .',
    [0, '', 'passed, passed'],
    [1, '', 'passed or failed, failed or left out'],
  ],
  [
    'npx tsc --noEmit; npx eslint .',
    [0, '', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed'],
  ],
  [
    'npx tsc --noEmit || npx eslint .',
    [0, '', 'passed or failed, passed or left out'],
    [1, '', 'failed, failed'],
  ],
  [
    'if npx tsc --noEmit; then echo GOOD; else echo BAD; fi',
    [0, 'GOOD', 'passed'],
    [0, 'BAD', 'failed'],
  ],
  [
    'if npx tsc --noEmit; then npx eslint .; fi',
    [0, '', 'passed or failed, passed or left out'],
    [1, '', 'passed, failed'],
  ],
  ['npx tsc --noEmit && echo $?; git status --short', [0, '0', 'passed'], [0, '', 'failed']],
  [
    'npx tsc --noEmit; code=$?; git status --short; exit $code',
    [0, '', 'passed'],
    [1, '', 'failed'],
  ],
  [
    'npx tsc --noEmit; code=$?; echo "types $code"; git status --short',
    [0, 'types 0', 'passed'],
    [0, 'types 1', 'failed'],
  ],
  ['(npx tsc --noEmit; echo DONE)', [0, 'DONE', 'passed or failed']],
  ['(cd api && npx tsc --noEmit) || exit 3', [0, '', 'passed'], [3, '', 'failed']],
  [
    'check() { npx tsc --noEmit || return 2; echo LINT; npx eslint .; }; check',
    [0, 'LINT', 'passed, passed'],
    [2, '', 'failed, left out'],
    [1, 'LINT', 'passed, failed'],
  ],
  [
    'for p in api src; do npx tsc --noEmit || echo "FAILED $p"; done',
    [0, '', 'passed'],
    [0, 'FAILED api', 'passed or failed'],
    [0, 'FAILED api\nFAILED src', 'passed or failed', 'failed'],
  ],
  [
    'for p in api src; do npx tsc --noEmit || break; done; echo END',
    [0, 'END', 'passed or failed'],
  ],
  ['for i in 1 2 3; do npx tsc --noEmit && break; done', [0, '', 'passed'], [1, '', 'failed']],
  [
    'for i in 1 2; do npx tsc --noEmit && break; echo again; done',
    [0, '', 'passed'],
    // The walk does not count the rounds.
    [0, 'again', 'passed or failed', 'passed'],
    [0, 'again\nagain', 'passed or failed', 'failed'],
  ],
  [
    'for i in 1 2; do if npx tsc --noEmit; then echo GOOD; break; fi; done',
    [0, 'GOOD', 'passed'],
    [0, '', 'failed'],
  ],
  [
    'for i in 1 2; do npx tsc --noEmit && npx eslint . && break; done',
    [0, '', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed or left out'],
  ],
  [
    'for i in 1 2; do npx tsc --noEmit && exit 0; done; exit 1',
    [0, '', 'passed'],
    [1, '', 'failed'],
  ],
  ['until npx tsc --noEmit; do echo again; done', [0, '', 'passed'], [0, 'again', 'passed']],
  ["trap 'echo BYE' EXIT; npx tsc --noEmit", [0, 'BYE', 'passed'], [1, 'BYE', 'failed']],
  ['npx tsc --noEmit & npx eslint .; wait', [0, '', 'passed or failed, passed or failed']],
  [
    'npm run typecheck && npm run lint',
    [
      0,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed, passed',
    ],
    [1, '\n> shop@1.0.0 typecheck\n> run typecheck\n', 'failed, left out'],
    [
      1,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, failed or left out',
      'passed, failed',
    ],
  ],
  [
    'npm run typecheck; npm run lint',
    [
      0,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, passed',
    ],
    [
      1,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, failed',
    ],
  ],
  [
    'case $1 in a) npx tsc --noEmit;; *) npx eslint .;; esac',
    [0, '', 'passed or left out, passed or left out', 'left out, passed'],
    [1, '', 'failed or left out, failed or left out', 'left out, failed'],
  ],
  [
    'npx tsc --noEmit && git push || echo "something failed"',
    [0, '', 'passed'],
    [0, 'something failed', 'passed or failed'],
  ],
  [
    '[ -f src/a.ts ] && npx tsc --noEmit',
    [0, '', 'passed'],
    [1, '', 'failed or left out', 'failed'],
  ],
  ['npx tsc --noEmit; [ $? -eq 0 ] && echo YES', [0, 'YES', 'passed'], [1, '', 'failed']],
  ["bash -c 'npx tsc --noEmit; exit 0'", [0, '', 'passed or failed']],
  [
    'npx tsc --noEmit > /dev/null 2>&1 && echo ok || echo bad',
    [0, 'ok', 'passed'],
    [0, 'bad', 'failed'],
  ],
  ['npx tsc --noEmit || true', [0, '', 'passed or failed']],
  [
    'npx tsc --noEmit || true; npx eslint .',
    [0, '', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed'],
  ],
  [
    'n=0; while [ $n -lt 2 ]; do npx tsc --noEmit || exit 1; n=$((n+1)); done; echo ALL',
    [0, 'ALL', 'passed or left out', 'passed'],
    [1, '', 'passed or failed'],
  ],
  [
    'for p in api src; do npx tsc --noEmit && continue; echo "FAILED $p"; done',
    [0, '', 'passed'],
    [0, 'FAILED api', 'passed or failed'],
    [0, 'FAILED api\nFAILED src', 'passed or failed', 'failed'],
  ],
  [
    'types() { npx tsc --noEmit; }; types && npx eslint .',
    [0, '', 'passed, passed'],
    [1, '', 'passed or failed, failed or left out'],
  ],
  [
    'types() { npx tsc --noEmit; return $?; }; types; echo "exit $?"',
    [0, 'exit 0', 'passed'],
    [0, 'exit 1', 'failed'],
  ],
  [
    'if npx tsc --noEmit; then echo TYPES; elif npx eslint .; then echo LINT; else exit 4; fi',
    [0, 'TYPES', 'passed, left out'],
    [0, 'LINT', 'failed, passed'],
    [4, '', 'failed, failed'],
  ],
  ['(npx tsc --noEmit && exit 0; exit 5)', [0, '', 'passed'], [5, '', 'failed']],
  ['npx tsc --noEmit || { echo FAILED; exit 1; }', [0, '', 'passed'], [1, 'FAILED', 'failed']],
  [
    'npx tsc --noEmit || { echo FAILED; false; }; npx eslint .',
    [0, '', 'passed, passed'],
    [0, 'FAILED', 'failed, passed'],
    [1, '', 'passed, failed'],
    [1, 'FAILED', 'failed, failed'],
  ],
  ['while ! npx tsc --noEmit; do echo again; done', [0, '', 'passed'], [0, 'again', 'passed']],
  [
    'npx tsc --noEmit && npx eslint . && echo ALL || echo SOME',
    [0, 'ALL', 'passed, passed'],
    [0, 'SOME', 'passed or failed, failed or left out'],
  ],
  [
    'npx tsc --noEmit | npx eslint .',
    [0, '', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed'],
  ],
  [
    '{ npx tsc --noEmit; npx eslint .; } | tail -3; echo done',
    [0, 'done', 'passed or failed, passed or failed'],
  ],
  [
    'r=0; npx tsc --noEmit || r=1; npx eslint . || r=2; exit $r',
    [0, '', 'passed or failed, passed or failed', 'passed, passed'],
    [1, '', 'passed or failed, passed or failed', 'failed, passed'],
    [2, '', 'passed or failed, passed or failed', 'passed or failed, failed'],
  ],
  [
    'npx tsc --noEmit; a=$?; npx eslint .; b=$?; echo "types $a"; echo "lint $b"',
    [0, 'types 0\nlint 0', 'passed, passed'],
    [0, 'types 1\nlint 0', 'failed, passed'],
    [0, 'types 0\nlint 1', 'passed, failed'],
    [0, 'types 1\nlint 1', 'failed, failed'],
  ],
  ['mkdir -p out && npx tsc --noEmit', [0, '', 'passed'], [1, '', 'failed']],
  ['mkdir README.md && npx tsc --noEmit', [1, 'mkdir: README.md: File exists', 'left out']],
  ['set -e; npx tsc --noEmit || true; echo DONE', [0, 'DONE', 'passed or failed']],
  [
    'set -e; npx tsc --noEmit && echo TYPES; echo DONE',
    [0, 'TYPES\nDONE', 'passed'],
    [0, 'DONE', 'failed'],
  ],
  [
    'npx tsc --noEmit; echo "a: $?"; npx eslint .; echo "b: $?"',
    [0, 'a: 0\nb: 0', 'passed, passed'],
    [0, 'a: 1\nb: 0', 'failed, passed'],
    [0, 'a: 0\nb: 1', 'passed, failed'],
    [0, 'a: 1\nb: 1', 'failed, failed'],
  ],
  [
    'npm run typecheck || npm run lint',
    [0, '\n> shop@1.0.0 typecheck\n> run typecheck\n', 'passed, left out'],
    [
      0,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, passed or left out',
      'failed, passed',
    ],
    [
      1,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n\n> shop@1.0.0 lint\n> run lint\n',
      'failed, failed',
    ],
  ],
  [
    'npm run typecheck; echo "--- lint"; npm run lint',
    [
      0,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n--- lint\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, passed',
    ],
    [
      1,
      '\n> shop@1.0.0 typecheck\n> run typecheck\n\n--- lint\n\n> shop@1.0.0 lint\n> run lint\n',
      'passed or failed, failed',
    ],
  ],
  [
    'npx tsc --noEmit; code=$?; [ $code -eq 0 ] && echo YES || echo NO',
    [0, 'YES', 'passed'],
    [0, 'NO', 'failed'],
  ],
  [
    'npx tsc --noEmit; code=$?; git status --short; if [ $code -ne 0 ]; then exit 3; fi',
    [0, '', 'passed'],
    [3, '', 'failed'],
  ],
  // What `cp` says shows that it ran.
  [
    'npx tsc --noEmit; npx eslint . && cp nowhere/x src',
    [1, 'cp: nowhere/x: No such file or directory', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed'],
  ],
  [
    'npx tsc --noEmit || cp nowhere/x src',
    [0, '', 'passed or failed', 'passed'],
    [1, 'cp: nowhere/x: No such file or directory', 'failed'],
  ],
  [
    'if npx tsc --noEmit; then cp nowhere/x src; else npx eslint .; fi',
    [1, 'cp: nowhere/x: No such file or directory', 'passed, left out'],
    [0, '', 'passed or failed, passed or left out', 'failed, passed'],
    [1, '', 'failed, failed'],
  ],
  [
    'if npx tsc --noEmit; then true; else cp nowhere/x src; fi',
    [0, '', 'passed or failed', 'passed'],
    [1, 'cp: nowhere/x: No such file or directory', 'failed'],
  ],
  // Here the end says nothing, and what `cp` says still does.
  [
    'npx tsc --noEmit || cp nowhere/x src; echo END',
    [0, 'cp: nowhere/x: No such file or directory\nEND', 'failed'],
  ],
  [
    'if npx tsc --noEmit; then true; else cp nowhere/x src; fi; echo END',
    [0, 'cp: nowhere/x: No such file or directory\nEND', 'failed'],
  ],
  [
    'if npx tsc --noEmit; then true; elif npx eslint .; then cp nowhere/x src; fi; echo END',
    [0, 'cp: nowhere/x: No such file or directory\nEND', 'failed, passed'],
  ],
  // In one round it ran, and in the other one perhaps not.
  [
    'for f in a b; do npx tsc --noEmit && cp nowhere/x src; done; echo END',
    [0, 'cp: nowhere/x: No such file or directory\nEND', 'passed or failed'],
  ],
  // In a shell that the command starts itself `set -e` holds.
  [
    "bash -c 'set -e; npx tsc --noEmit; npx eslint .'",
    [0, '', 'passed, passed'],
    [1, '', 'passed or failed, failed or left out'],
  ],
  [
    "bash -c 'npx tsc --noEmit | tail -5; exit ${PIPESTATUS[0]}'",
    [0, '', 'passed'],
    [1, '', 'failed'],
  ],
  ['exec npx tsc --noEmit; npx eslint .', [0, '', 'passed, left out'], [1, '', 'failed, left out']],
  // `head` read one line and went, and that ended `cat` without a word.
  [
    'seq 100000 > big.txt; set -o pipefail; cat big.txt | head -1 && npx eslint .',
    [141, '1', 'failed or left out', 'left out'],
  ],
  [
    'for f in a b; do npx tsc --noEmit; r=$?; if [ $f = b ]; then exit $r; fi; done',
    [0, '', 'passed or failed'],
    [1, '', 'passed or failed'],
  ],
  [
    'for i in 1 2; do npx tsc --noEmit && break; echo "again $i"; done',
    [0, '', 'passed'],
    [0, 'again 1', 'passed or failed', 'passed'],
    [0, 'again 1\nagain 2', 'passed or failed', 'failed'],
  ],
];

const IN_ZSH: readonly Command[] = [
  // Zsh keeps this name for itself.
  [
    'npx tsc --noEmit; status=$?; npx eslint .',
    [1, '(eval):1: read-only variable: status', 'passed or failed, left out'],
  ],
  [
    'lint() { npx tsc --noEmit; status=$?; npx eslint .; }; lint; echo END',
    [1, 'lint: read-only variable: status', 'passed or failed, left out'],
  ],
  // It has no `PIPESTATUS`.
  ['npx tsc --noEmit | tail -5; exit ${PIPESTATUS[0]}', [0, '', 'passed or failed']],
  [
    'npx tsc --noEmit | tail -5; echo "${PIPESTATUS[0]}"; npx eslint . && echo OK; git status --short',
    [0, '\nOK', 'passed or failed, passed'],
    [0, '', 'passed or failed, failed'],
  ],
  [
    'npx tsc --noEmit | tail -5; [ ${PIPESTATUS[0]} -eq 0 ] && echo YES || echo NO',
    [0, '(eval):[:1: unknown condition: -eq\nNO', 'passed or failed'],
  ],
  [
    'npx tsc --noEmit | tail -5; exit $pipestatus[1]',
    [0, '', 'passed or failed', 'passed'],
    [1, '', 'failed'],
  ],
  [
    'builtin cd nowhere && npx tsc --noEmit',
    [1, '(eval):cd:1: no such file or directory: nowhere', 'left out'],
  ],
  [
    'npx tsc --noEmit | tail -5; echo "exit ${pipestatus[1]}"',
    [0, 'exit 0', 'passed'],
    [0, 'exit 1', 'failed'],
  ],
  ['set -e\nnpx tsc --noEmit\necho DONE', [0, 'DONE', 'passed or failed']],
  [
    'set -e; npx tsc --noEmit; npx eslint .',
    [0, '', 'passed or failed, passed'],
    [1, '', 'passed or failed, failed or left out', 'passed or failed, failed'],
  ],
  [
    'cd nowhere && npx tsc --noEmit',
    [1, '(eval):cd:1: no such file or directory: nowhere', 'left out'],
  ],
  [
    'cd nowhere; npx tsc --noEmit',
    [0, '(eval):cd:1: no such file or directory: nowhere', 'passed'],
    [1, '(eval):cd:1: no such file or directory: nowhere', 'failed'],
  ],
  ['npx tsc --noEmit nowhere/*.ts', [1, '(eval):1: no matches found: nowhere/*.ts', 'left out']],
  ['set -euo pipefail; npx tsc --noEmit | tail -3; echo DONE', [0, 'DONE', 'passed or failed']],
];

const IN_BASH: readonly Command[] = [
  // Without the name of the shell nobody knows that it was bash.
  [
    'npx tsc --noEmit | tail -5; exit ${PIPESTATUS[0]}',
    [0, '', 'passed or failed', 'passed'],
    [1, '', 'failed'],
  ],
  [
    'npx tsc --noEmit | tail -5; exit $pipestatus[1]',
    [255, '/bin/bash: line 0: exit: [1]: numeric argument required', 'passed or failed'],
  ],
  ['npx tsc --noEmit | tail -5; echo "${PIPESTATUS[0]}"', [0, '0', 'passed'], [0, '1', 'failed']],
  ['set -e\nnpx tsc --noEmit\necho DONE', [0, 'DONE', 'passed'], [1, '', 'failed']],
  [
    'set -e; npx tsc --noEmit; npx eslint .',
    [0, '', 'passed, passed'],
    [1, '', 'passed or failed, failed or left out'],
  ],
  [
    'cd nowhere && npx tsc --noEmit',
    [1, '/bin/bash: line 0: cd: nowhere: No such file or directory', 'left out'],
  ],
  [
    'cd nowhere; npx tsc --noEmit',
    [0, '/bin/bash: line 0: cd: nowhere: No such file or directory', 'passed'],
    [1, '/bin/bash: line 0: cd: nowhere: No such file or directory', 'failed'],
  ],
  [
    'set -euo pipefail; npx tsc --noEmit | tail -3; echo DONE',
    [0, 'DONE', 'passed'],
    [1, '', 'failed'],
  ],
];

const words = ({ pass, fail, skip }: Pick<Open, 'pass' | 'fail' | 'skip'>) =>
  [pass && 'passed', fail && 'failed', skip && 'left out'].filter(Boolean).join(' or ');

/** What follows for each check, in the words of the tables. */
function saysOf(command: string, end: number, output: string, more: Partial<Ending> = {}) {
  const lines = output.split('\n');
  const plan = planCommand(command, '/repo/shop', complaintsIn(lines));
  const ends = end === 0 ? ('ok' as const) : ('bad' as const);
  const ending = { ends, ...(end ? { code: end } : {}), lines, complete: true, ...more };
  return concludeChecks(plan, ending)?.checks.map(words).join(', ');
}

describe('what follows for the checks of a command that really ran', () => {
  const inZsh = [...IN_BOTH, ...IN_ZSH].map((one) => ['zsh', one] as const);
  const inBash = [...IN_BOTH, ...IN_BASH].map((one) => ['bash', one] as const);

  it.each([...inZsh, ...inBash])('in %s: %s', (shell, [command, ...records]) => {
    // Claude Code starts its shell in a way that makes `set -e` do nothing.
    const strict = shell === 'bash';
    for (const [end, output, says] of records)
      expect([end, output, saysOf(command, end, output, { strict })]).toEqual([end, output, says]);
  });

  it('never leaves out what happened', () => {
    for (const [command, ...records] of [...IN_BOTH, ...IN_ZSH, ...IN_BASH])
      for (const [, , says, was = says] of records) {
        const [said, happened] = [says, was].map((text) => text.split(', '));
        for (const [index, one] of (happened ?? []).entries())
          for (const way of one.split(' or '))
            expect(said?.[index]?.split(' or '), command).toContain(way);
      }
  });
});

describe('the number with which a check failed', () => {
  const codesOf = (command: string, end: number, output: string) => {
    const lines = output.split('\n');
    const ends = end === 0 ? ('ok' as const) : ('bad' as const);
    const ending = { ends, ...(end ? { code: end } : {}), lines, complete: true };
    return concludeChecks(planCommand(command, '/repo/shop'), ending)?.checks.map(
      ({ code }) => code,
    );
  };

  it('is that of the command, or one that the command printed', () => {
    const [check, lint] = ['npx tsc --noEmit', 'npx eslint .'];
    expect(codesOf(`${check} && ${lint}`, 2, '')).toEqual([2, 2]);
    expect(codesOf(`${check}; ${lint}`, 2, '')).toEqual([undefined, 2]);
    expect(codesOf(`(cd api && ${check})`, 2, '')).toEqual([2]);
    expect(codesOf(`${check}; echo "exit $?"`, 0, 'exit 143')).toEqual([143]);
    expect(codesOf(`${check} || echo "exit $?"`, 0, 'exit 2')).toEqual([2]);
    expect(codesOf(`${check}; code=$?; ls; echo "types $code"`, 0, 'src\ntypes 2')).toEqual([2]);
    expect(codesOf(`${check}; code=$?; ls; exit $code`, 2, 'src')).toEqual([2]);
    expect(codesOf(`${check}; exit $?`, 2, '')).toEqual([2]);
    expect(codesOf(`set -o pipefail; ${check} | tail -5; echo "exit $?"`, 0, 'exit 2')).toEqual([
      2,
    ]);
    // Of a pipe it is that of the last part that failed.
    expect(codesOf(`set -o pipefail; ${check} | ${lint}`, 2, '')).toEqual([undefined, 2]);
  });

  it('is not known where the shell made another of it', () => {
    const check = 'npx tsc --noEmit';
    expect(codesOf(`! ${check}`, 0, '')).toEqual([undefined]);
    expect(codesOf(`${check} || exit 3`, 3, '')).toEqual([undefined]);
    expect(codesOf(`${check}; [ $? -eq 0 ]`, 1, '')).toEqual([undefined]);
    expect(codesOf(`${check} | tail -5; echo "exit $?"`, 0, 'exit 0')).toEqual([undefined]);
    const loop = `for i in 1 2; do ${check}; echo "exit $?"; done`;
    expect(codesOf(loop, 0, 'exit 1\nexit 1')).toEqual([1]);
    expect(codesOf(loop, 0, 'exit 1\nexit 143')).toEqual([undefined]);
  });
});

describe('a record that tells less', () => {
  it('leaves the end of the command open', () => {
    const open = { ends: undefined };
    expect(saysOf('npx tsc --noEmit && echo OK', 0, '', open)).toBe('failed');
    expect(saysOf('npx tsc --noEmit && echo OK', 0, 'OK', open)).toBe('passed');
    expect(saysOf('npx tsc --noEmit', 0, '', open)).toBe('passed or failed');
  });

  it('says nothing by a line that is missing when a part of the output is', () => {
    const command = 'npx tsc --noEmit || echo FAILED; git status --short';
    expect(saysOf(command, 0, '', { complete: false })).toBe('passed or failed');
    expect(saysOf(command, 0, 'FAILED', { complete: false })).toBe('failed');
  });

  it('takes a line for that of a step only where no other program can have printed it', () => {
    const [check, output] = ['npx tsc --noEmit; echo "exit $?"', 'exit 0\nexit 1'];
    expect(saysOf(`${check}; cat notes.md`, 0, output)).toBe('passed');
    expect(saysOf(`cat notes.md; ${check}`, 0, output)).toBe('failed');
    expect(saysOf(`cat a.md; ${check}; cat b.md`, 0, output)).toBe('passed or failed');
  });

  it('looks for the line of a step where a line ends, because the next one begins behind it', () => {
    const command = 'npx tsc --noEmit && echo OK; ls';
    expect(saysOf(command, 0, 'OK, no more')).toBe('failed');
    // A step before it may have left its line open, as `printf` does.
    expect(saysOf(command, 0, 'types: OK')).toBe('passed or failed');
    // Another step prints that whole line.
    const both = 'npx tsc --noEmit; echo "exit $?"; npx eslint .; echo "lint exit $?"';
    expect(saysOf(both, 0, 'exit 0\nlint exit 1')).toBe('passed, failed');
    // It is a rule of a table.
    expect(saysOf('npx tsc --noEmit && echo ---; ls', 0, '-------\n---')).toBe('passed');
  });

  it('says nothing of a command that it could not have been', () => {
    expect(saysOf('npx tsc --noEmit; echo A; exit 0', 1, 'A')).toBeUndefined();
  });

  it('says nothing of a command that cannot be read', () => {
    expect(saysOf('npx tsc --noEmit && (echo', 1, '')).toBeUndefined();
  });
});

describe('what the checks said themselves', () => {
  const plan = planCommand('npm test && npm run lint && ./deploy.sh', '/repo/shop');
  const ending: Ending = { ends: 'bad', code: 1, lines: [''], complete: true };

  it('is held against the end as well', () => {
    const followed = (check: number, said: Said) =>
      concludeChecks(plan, ending, new Map([[check, said]]))
        ?.checks.map(words)
        .join(', ');
    expect(followed(0, {})).toBe('passed or failed, passed or failed or left out');
    expect(followed(0, { end: 'ok' })).toBe('passed, passed or failed');
    expect(followed(0, { end: 'bad' })).toBe('failed, left out');
    // What printed something has run, so what stands before it passed.
    expect(followed(1, { end: 'bad', line: 0 })).toBe('passed, failed');
  });

  it('tells whether one of them failed for sure, and which alone would explain it', () => {
    const whoFailed = (command: string, end: 'ok' | 'bad' = 'bad') =>
      concludeChecks(planCommand(command, '/repo/shop'), { ...ending, ends: end })?.whoFailed();
    expect(whoFailed('npm test && npm run lint')).toEqual({ someFailed: true, suspects: [0, 1] });
    expect(whoFailed('npm test && ./deploy.sh')).toEqual({ someFailed: false, suspects: [0] });
    expect(whoFailed('npm test; exit 1')).toEqual({ someFailed: false, suspects: [] });
    expect(whoFailed('npm test && npm run lint', 'ok')).toEqual({
      someFailed: false,
      suspects: [],
    });
  });
});

describe('what became of the steps that change files', () => {
  const worksOf = (command: string, end: number, output = '') => {
    const lines = output.split('\n');
    const plan = planCommand(command, '/repo/shop', complaintsIn(lines));
    const ends = end === 0 ? ('ok' as const) : ('bad' as const);
    return concludeChecks(plan, { ends, lines, complete: true })?.works.map(
      ({ after, ...went }) => `${words(went)} after ${after}`,
    );
  };

  it('stands with the last check that may have begun before it ended', () => {
    expect(worksOf('sed -i "" s/a/b/ a.ts && npm test && rm b.ts', 0)).toEqual([
      'passed after -1',
      'passed after 0',
    ]);
    expect(worksOf('npm test & rm b.ts; wait', 0)).toEqual(['passed after 0']);
    expect(worksOf('npm test || rm b.ts', 0)).toEqual(['passed or left out after 0']);
  });

  it('is held against the last round of a loop', () => {
    const [test, change] = ['npm test', 'sed -i "" s/a/b/ a.ts'];
    const loopOf = (...steps: string[]) => `for p in a b; do ${steps.join('; ')}; done`;
    expect(worksOf(loopOf(test, change), 0)).toEqual(['passed after 0']);
    expect(worksOf(loopOf(change, test), 0)).toEqual(['passed after -1']);
  });
});
