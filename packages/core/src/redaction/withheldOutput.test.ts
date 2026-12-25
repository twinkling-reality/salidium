import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { resultReader, sameFacts } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import { withheld } from './withheldOutput.ts';

const VALUE = 'MARBLE-7742-QXWP';
const PART = '[contents suppressed]';
const GONE = 'src/gone.ts: No such file or directory';

type Ended = Parameters<ReturnType<typeof resultReader>>[0];

const ended = (outputExcerpt: string, code: number) =>
  ({
    id: 'a',
    sessionId: 'claude-code:a',
    ts: '2026-01-01T00:00:00.000Z',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'c',
    toolName: 'Bash',
    isError: false,
    result: {
      kind: 'command',
      exit: { observation: 'explicit', code },
      outputExcerpt,
      outputChars: outputExcerpt.length,
      truncated: false,
    },
  }) as unknown as Ended;

function stored(command: string, output: string, code: number): string {
  const { event } = redactEvent(ended(output, code) as CanonicalEvent, createRedactor(), {
    commandForCall: () => command,
    inputForCall: () => ({ kind: 'command', command }),
  });
  return (event as unknown as { result: { outputExcerpt: string } }).result.outputExcerpt;
}

const range = (count: number, line: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => line(i)).join('\n');
const COUNTS = '0 ignored; 0 measured; 0 filtered out; finished in 0.00s';

describe('a withheld output', () => {
  it.each<[name: string, command: string, output: string, code: number, kept: number]>([
    [
      '66 good results and a failed one',
      'cat .env; cargo test --workspace 2>&1 | grep "test result"',
      `${range(66, (i) => `test result: ok. ${i + 1} passed; 0 failed; ${COUNTS}`)}\ntest result: FAILED. 3 passed; 1 failed; ${COUNTS}`,
      0,
      67,
    ],
    [
      '60 packages, and the last one failed',
      'cat .env; pnpm -r test | grep Tests',
      range(60, (i) => `packages/p${i} test:  Tests  ${i === 59 ? '1 failed | 3' : 4} passed (4)`),
      0,
      60,
    ],
    [
      '95 type errors',
      'cat .env; npx tsc --noEmit',
      range(95, (i) => `src/f${i}.ts(${i + 1},5): error TS2345: Not assignable to type 'string'.`),
      2,
      95,
    ],
    [
      '260 tests of Go',
      'cat .env; go test -v ./...',
      `${range(260, (i) => `=== RUN   Test${i}\n--- ${i === 259 ? 'FAIL' : 'PASS'}: Test${i} (0.00s)`)}\nFAIL\nFAIL\texample.com/x\t0.01s`,
      1,
      261,
    ],
  ])(
    'keeps how each of many checks ended: %s',
    (_name, command, output, code, count) => {
      const printed = `LICENCE=${VALUE}\n${output}\n`;
      const kept = stored(command, printed, code);
      const read = resultReader(command);
      expect(read(ended(printed, code))).toContainEqual(
        expect.objectContaining({ outcome: 'fail' }),
      );
      expect(sameFacts(read(ended(printed, code)), read(ended(kept, code)))).toBe(true);
      expect(kept.split('\n')).toHaveLength(count + 1);
      expect(kept).not.toContain(VALUE);
      expect(stored(command, kept, code)).toBe(kept);
    },
    30_000,
  );

  it('is withheld whole where a part of it would tell something else', () => {
    // Counts what the redaction of the rest changes, so that no part tells the same.
    const read = (text: string) => [{ is: 'count', n: /count=(\d+)/.exec(text)?.[1] }];
    const hides = (text: string) => text.replace(/count=\d+/, 'count=[SECRET]');
    expect(withheld('cat .env', 'A=1\ncount=77\n', read, hides, hides)).toBe(SUPPRESSED);
  });

  const KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCB\nxyzQQpp77';
  const EXPORT = 'export $(cat .env | xargs) && node seed.js && rm seed.js';
  it.each([
    [
      EXPORT,
      '(eval):export:1: not valid in this context: quiet-herons',
      1,
      `(eval):export:1: not valid in this context: ${PART}`,
    ],
    [
      EXPORT,
      `(eval):export:1: not valid in this context: KEY-----\n${KEY}`,
      1,
      `(eval):export:1: not valid in this context: ${PART}`,
    ],
    [
      EXPORT,
      "bash: line 1: export: `7f3k': not a valid identifier",
      1,
      `bash: line 1: export: ${PART} not a valid identifier`,
    ],
    [
      EXPORT,
      "bash: line 1: export: `483920': not a valid identifier",
      1,
      `bash: line 1: export: ${PART} not a valid identifier`,
    ],
    [
      'cat $(cat .env) && rm src/a.ts',
      'cat: A=seven: No such file or directory\ncat: quiet-herons: No such file or directory',
      1,
      `cat: ${PART} No such file or directory`,
    ],
    [
      'mv src/a.ts $(cat .env)',
      'mv: rename src/a.ts to quiet-herons/x: No such file or directory',
      1,
      `mv: rename src/a.ts to ${PART} No such file or directory`,
    ],
    [
      'git checkout $(cat .env) && rm src/a.ts',
      "error: pathspec 'quiet-herons' did not match any file(s) known to git",
      1,
      `error: pathspec ${PART} did not match any file(s) known to git`,
    ],
    [
      'cat .env; npx tsc --noEmit',
      `src/a.ts(3,1): error TS2322: Type '"quiet-herons"' is not assignable to type 'number'.`,
      2,
      `${PART} error TS2322: Type ${PART} is not assignable to type 'number'.`,
    ],
    [
      'rm a.txt b.txt; cat .env',
      "rm: remove regular file 'a.txt'? rm: remove regular file 'b.txt'? LICENCE=quiet-herons",
      0,
      `rm: remove regular file 'a.txt'? rm: remove regular file 'b.txt'? ${PART}`,
    ],
    [
      'cp a.txt b.txt; rm c.txt; cat .env',
      "cp: overwrite 'b.txt'? rm: remove regular file 'c.txt'? quiet-herons",
      0,
      `cp: overwrite 'b.txt'? rm: remove regular file 'c.txt'? ${PART}`,
    ],
  ])('loses what a program quotes from the file: %s, %s', (command, output, code, left) => {
    const kept = stored(command, `${output}\n`, code);
    expect(kept).toBe(`${SUPPRESSED}\n${left}`);
    const read = resultReader(command);
    expect(sameFacts(read(ended(`${output}\n`, code)), read(ended(kept, code)))).toBe(true);
    expect(stored(command, kept, code)).toBe(kept);
  });

  it.each([
    [
      'source .env; npm test',
      '.env: line 2: quiet-herons: command not found',
      `.env: line 2: ${PART} command not found`,
    ],
    [
      'set -a; . ./.env; npm test',
      './.env:3: command not found: 483920',
      `./.env:3: command not found: ${PART}`,
    ],
    [
      './run.sh',
      'run.sh: failed to read /w/.env: line 3: unexpected character "+" in "quiet-herons"',
      `run.sh: failed to read /w/.env: line 3: unexpected character "+" in ${PART}`,
    ],
  ])('is not needed for a file that a shell only reads: %s', (command, line, left) => {
    const kept = stored(command, `${line}\nTests  12 passed (12)\n`, 0);
    expect(kept).toBe(`${left}\nTests  12 passed (12)\n`);
    expect(stored(command, kept, 0)).toBe(kept);
    const other = line.replace('.env', 'run.sh');
    expect(stored(command, other, 0)).toBe(other);
  });

  it.each([
    ['cat .env; rm src/gone.ts', `LICENCE=${VALUE}rm: ${GONE}`, 1, `${PART}rm: ${GONE}`],
    ['cat ~/.ssh/key; rm src/gone.ts', `${VALUE}rm: ${GONE}`, 1, `${PART}rm: ${GONE}`],
    ['cat .env; rm src/gone.ts', `NOTE=blue ${VALUE} rm: ${GONE}`, 1, `${PART} rm: ${GONE}`],
    [
      'cat .env; rm src/gone.ts',
      `TOKEN=ghp_${'Ab3dEf6h'.repeat(4)}Ab3drm: ${GONE}`,
      1,
      `${PART}rm: ${GONE}`,
    ],
    [
      'cat .env; mv nope.ts src/a.ts',
      `A=1\nB=${VALUE}mv: rename nope.ts to src/a.ts: No such file or directory`,
      1,
      `${PART}mv: rename nope.ts to src/a.ts: No such file or directory`,
    ],
    [
      'cat .env; git rm src/a.ts',
      `B=${VALUE}fatal: pathspec 'src/a.ts' did not match any files`,
      128,
      `${PART}fatal: pathspec 'src/a.ts' did not match any files`,
    ],
    [
      'cat .env; cd nowhere && rm src/a.ts',
      `B=${VALUE}(eval):cd:1: no such file or directory: nowhere`,
      1,
      `${PART}(eval):cd:1: no such file or directory: nowhere`,
    ],
    [
      'cat .env; npx tsc --noEmit | tail -3',
      `B=${VALUE}src/a.ts(3,1): error TS2322: Not a number.`,
      0,
      `${PART} error TS2322: Not a number.`,
    ],
    ['rm a.txt; cat .env', `remove a.txt? ADMIN=anna:${VALUE}`, 0, `remove a.txt? ${PART}`],
    ['rm a.txt; cat .env', `remove a.txt? ${VALUE}`, 0, `remove a.txt? ${PART}`],
    [
      'rm a.txt; cat .env; rm b.txt',
      `remove a.txt? B=${VALUE}remove b.txt? `,
      0,
      `remove a.txt? ${PART}`,
    ],
  ])('keeps of a line only what tells a fact: %s, %s', (command, output, code, left) => {
    const kept = stored(command, `${output}\n`, code);
    expect(kept).toBe(`${SUPPRESSED}\n${left}`);
    const read = resultReader(command);
    expect(sameFacts(read(ended(`${output}\n`, code)), read(ended(kept, code)))).toBe(true);
    expect(stored(command, kept, code)).toBe(kept);
  });

  it.each([
    ['npx vitest run', ' Test Files  1 passed (1)\n      Tests  12 passed (12)', 1],
    ['npx jest', 'Tests:       1 failed, 11 passed, 12 total', 0],
    ['rm src/gone.ts', `rm: ${GONE}`, 0],
    ['git commit -am x', '[main 1234567] x\n 2 files changed, 3 insertions(+)', 1],
  ])('keeps the whole line of %s, which begins with its own words', (does, output, from) => {
    const kept = stored(`cat .env; ${does}`, `B=${VALUE}\n${output}\n`, 0);
    expect(kept).toBe([SUPPRESSED, ...output.split('\n').slice(from)].join('\n'));
  });

  it('keeps no number that a value is glued to, whoever would count it', () => {
    const same = (text: string) => text;
    const read = (text: string) => [{ is: 'count', n: /(\d+) passed/.exec(text)?.[1] }];
    const kept = (output: string) => withheld('cat .env; ./check', output, read, same, same);
    expect(kept('PIN=77425 passed')).toBe(SUPPRESSED);
    expect(kept(`PIN=${VALUE} 5 passed`)).toBe(`${SUPPRESSED}\n${PART} 5 passed`);
    // As in a `.env`, where the number is the value.
    expect(kept('tests=5 passed')).toBe(SUPPRESSED);
  });
});
