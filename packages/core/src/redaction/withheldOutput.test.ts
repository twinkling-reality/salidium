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

describe('a withheld output', () => {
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
    expect(kept('tests=5 passed')).toBe(`${SUPPRESSED}\ntests=5 passed`);
  });
});
