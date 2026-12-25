import type { CanonicalEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { madeUpCommand } from '../testing/madeUpCommands.ts';
import { resultReader, sameFacts } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED, UNTOLD } from './sensitivePaths.ts';
import { USUAL_WORDS } from './withheldOutput.ts';

type Ended = Parameters<ReturnType<typeof resultReader>>[0];
type Exit = Extract<ToolResult, { kind: 'command' }>['exit'];

const PART = '[contents suppressed]';
const GLUED = ['N=quietheron', 'quiet-herons ', '482-913-774 ', 'quietheron7packages/'];

const ended = (outputExcerpt: string, exit: Exit) =>
  ({
    id: 'a',
    sessionId: 'claude-code:a',
    provider: 'claude-code',
    ts: '2026-01-01T00:00:00.000Z',
    source: { channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'c',
    toolName: 'Bash',
    isError: false,
    result: {
      kind: 'command',
      exit,
      outputExcerpt,
      outputChars: outputExcerpt.length,
      truncated: false,
    },
  }) as unknown as Ended;

function stored(command: string, output: string, code: number) {
  const { event } = redactEvent(
    ended(output, { observation: 'explicit', code }) as CanonicalEvent,
    createRedactor(),
    { commandForCall: () => command, inputForCall: () => ({ kind: 'command', command }) },
  );
  const { result } = event as unknown as { result: { outputExcerpt: string; exit: Exit } };
  return { output: result.outputExcerpt, exit: result.exit };
}

const wordsOf = (text: string) => text.split(/[^\p{L}\p{N}_]+/u).filter((word) => word !== '');

describe('what stays of an output that is withheld', () => {
  it('is only words of the command, words that programs print, and short numbers', () => {
    const seeds = Array.from({ length: Number(process.env.COMMANDS ?? 500) }, (_, i) => i);
    const wrong: unknown[] = [];
    let left = 0;
    for (const seed of seeds) {
      const { command, output: printed, code } = madeUpCommand(9_000_000 + seed);
      // The file ends without a line end in front of some of the lines.
      const output = printed
        .split('\n')
        .map((line, i) => ((seed + i) % 3 === 0 ? `${GLUED[seed % GLUED.length]}${line}` : line))
        .join('\n');
      const kept = stored(command, output, code).output;
      if (!kept.startsWith(`${SUPPRESSED}\n`)) continue;
      left += 1;
      const said = new Set(wordsOf(command));
      const others = wordsOf(kept.replace(/\[contents suppressed(?:: [^\]]*)?\]/g, ' ')).filter(
        (word) =>
          !said.has(word) &&
          !USUAL_WORDS.has(word.toLowerCase()) &&
          !/^(?:\d{1,5}|\d{1,4}(?:ms|s|m|h)|TS\d{4,5})$/.test(word),
      );
      if (others.length > 0) wrong.push({ seed, command, output, kept, others });
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(left).toBeGreaterThan(seeds.length / 20);
  }, 60_000);

  it.each<[message: string, program: string, code: number, before?: string]>([
    ['zsh:1: command not found: pytest', 'pytest', 127],
    ['(eval):1: command not found: pytest', 'pytest', 127],
    ['bash: pytest: command not found', 'pytest', 127],
    ['/usr/bin/python3: No module named pytest', 'python3 -m pytest', 1],
    ['✖ 1 problem (1 error, 0 warnings)', 'npx eslint .; true', 0, PART],
  ])('keeps no word that %s is glued to', (message, program, code, before = '') => {
    const command = `cat .env; ${program}`;
    const kept = stored(command, `LICENCE=quiet-heron-7f3kz${message}\n`, code).output;
    // A rule that looks at how a line begins needs the message alone.
    expect(kept).toBe(`${SUPPRESSED}\n${before}${message}`);
    const read = resultReader(command);
    const exit = { observation: 'explicit', code } as const;
    const was = ended(`LICENCE=quiet-heron-7f3kz${message}\n`, exit);
    expect(sameFacts(read(was), read(ended(kept, exit)))).toBe(true);
    expect(stored(command, kept, code).output).toBe(kept);
  });

  it('nor the name of a package that stands in front of a line', () => {
    const output = 'quietheron7packages/api test:  Tests  4 passed (4)\n';
    expect(stored('tail -1 .env; pnpm -r test', output, 0).output).not.toContain('quiet');
  });

  it.each([
    ['482-913-774  10.0.0.5', `${PART} rm: gone.ts: No such file or directory`],
    ['48291377', `${PART} rm: gone.ts: No such file or directory`],
    ['K=482', `${PART} rm: gone.ts: No such file or directory`],
  ])('nor the digits of %s', (digits, left) => {
    const output = `${digits} rm: gone.ts: No such file or directory\n`;
    const kept = stored('cut -d= -f2 .env | tr "\\n" " "; rm gone.ts', output, 1).output;
    expect(kept).toBe(`${SUPPRESSED}\n${left}`);
  });

  it.each([
    '=========== 1 failed, 2 passed in 0.31s ===========',
    'src/a.ts(3,1): error TS2322: Not a number.',
    'zsh:12: command not found: pytest',
    'FAILED (failures=1)',
  ])('and also the numbers as programs print them: %s', (line) => {
    const command = 'cat .env; npx tsc src/a.ts; python3 -m unittest; pytest';
    const before = line.startsWith('FAILED') ? 'Ran 3 tests in 0.01s\n\n' : '';
    const kept = stored(command, `A=quiet-heron\n${before}${line}\n`, 1).output;
    if (kept !== SUPPRESSED) expect(kept).not.toContain('quiet');
    expect(kept).toContain(line.split(' ').at(-1));
  });

  it('is nothing when only a hidden word tells the result, and then the check has none', () => {
    const command = 'cat .env; make test';
    const output = "A=quiet-heron\nmake: *** No rule to make target `quiet-heron'.  Stop.\n";
    const { output: kept, exit } = stored(command, output, 2);
    expect({ kept, exit }).toEqual({ kept: UNTOLD, exit: { observation: 'unknown' } });
    const [check] = resultReader(command)(ended(kept, exit));
    expect(check).toMatchObject({ is: 'result', outcome: 'unknown' });
    // Where only the numbers are lost, the exit code says the same as before.
    const failed = 'Ran 3 tests in 0.1s\n\nFAILED (failures=1, quiet-heron=7)';
    expect(stored('cat .env; python3 -m unittest', failed, 1)).toEqual({
      output: SUPPRESSED,
      exit: { observation: 'explicit', code: 1 },
    });
  });
});

it('gives a check no pass by its exit code when its output takes too many steps to judge', () => {
  const files = Array.from({ length: 90 }, (_, i) => `src/a${i}.ts`);
  const command = ['cat .env', ...files.map((file) => `rm ${file}`), 'npm test'].join('\n');
  const gone = files.map((file) => `rm: ${file}: No such file or directory`).join('\n');
  const output = `A=quiet-heron\n${gone}\nno test ran\n`;
  expect(stored(command, output, 0)).toEqual({
    output: UNTOLD,
    exit: { observation: 'unknown' },
  });
  expect(stored(command, output, 1)).toEqual({
    output: UNTOLD,
    exit: { observation: 'explicit', code: 1 },
  });
}, 30_000);

describe('an output without which nobody can tell how its command went', () => {
  const command = 'cat .env; rm src/a.ts; mv src/b.ts src/c.ts; make test';
  const refused = 'rm: src/a.ts: Permission denied\nmv: rename src/b.ts to src/c.ts: No such file';
  const output = `A=quiet-heron\n${refused}\nmake: *** No rule to make target \`quiet-heron'.  Stop.\n`;
  const did = (event: Ended) =>
    resultReader(command)(event).flatMap(({ is, did }) => (is === 'change' ? [did] : []));

  it('says of no file that it was removed or moved', () => {
    const { output: kept, exit } = stored(command, output, 2);
    expect(kept).toBe(UNTOLD);
    expect(did(ended(kept, exit))).toEqual(['open', 'open']);
    // Also where the exit code of the last step stays, or when it was never known.
    expect(did(ended(UNTOLD, { observation: 'explicit', code: 1 }))).not.toContain('yes');
    expect(did(ended(SUPPRESSED, { observation: 'unknown' }))).not.toContain('yes');
    expect(stored(command, kept, 0).output).toBe(UNTOLD);
  });

  it('is told apart from one of a command that went to the background', () => {
    const redacted = (printed: string, exit: Exit) =>
      redactEvent(ended(printed, exit) as CanonicalEvent, createRedactor(), {
        commandForCall: () => 'cat .env; make test',
      }).event;
    const unknown = { observation: 'unknown' } as const;
    expect(redacted('A=quiet-heron\n', unknown)).toMatchObject({
      result: { outputExcerpt: SUPPRESSED, exit: unknown },
    });
    expect(redacted(output, { observation: 'explicit', code: 2 })).toMatchObject({
      result: { outputExcerpt: UNTOLD, exit: unknown },
    });
  });

  it('has no exit code either when the call failed', () => {
    const failed = {
      ...ended('', { observation: 'unknown' }),
      kind: 'tool.failed',
      errorExcerpt: "Exit code 2\nA=quiet-heron\nmake: *** No rule to make target `quiet-heron'.",
      cause: 'error',
      exit: { observation: 'explicit', code: 2 },
    } as unknown as CanonicalEvent;
    const { event } = redactEvent(failed, createRedactor(), {
      commandForCall: () => 'cat .env; make test',
    });
    expect(event).toMatchObject({ errorExcerpt: UNTOLD, exit: { observation: 'unknown' } });
  });

  it.each([
    [
      'rm src/a.ts; ./gradlew test',
      'rm: src/a.ts: Permission denied\n> Task :app:test NO-SOURCE\n\nBUILD SUCCESSFUL in 1s',
      0,
    ],
    [
      'mv src/a.ts src/b.ts && git commit -am "Tidy" && git push',
      "[main 1a2b3c4] Tidy\nerror: failed to push some refs to 'github.com:quiet/heron.git'",
      1,
    ],
  ])('is no longer that of %s, which prints names', (steps, printed, code) => {
    const command = `cat .env; ${steps}`;
    const given = `A=quiet-heron\n${printed}\n`;
    const { output, exit } = stored(command, given, code);
    expect(output).not.toMatch(/quiet|app|1a2b/);
    expect(exit).toEqual({ observation: 'explicit', code });
    const read = resultReader(command);
    expect(sameFacts(read(ended(given, exit)), read(ended(output, exit)))).toBe(true);
  });
});

it.each([
  [
    'cut -d= -f2 .env | tr "\\n" " "; rm gone.ts',
    'x test:48213 rm: gone.ts: No such file or directory',
  ],
  ['mv a.ts $(cat .env)', 'mv: rename a.ts to test:48213: Permission denied'],
  ['source .env; npm test', '.env:3: command not found: test:48213\n Tests  1 failed (1)'],
  ['cat .env; npx tsc', 'src/a.ts(3,1): error TS2322: TS48213 4821h test(48213,3377) is not.'],
])('hides a login that looks like a place in a file: %s', (command, output) => {
  const kept = stored(command, `${output}\n`, 1).output;
  expect(kept).not.toMatch(/48213|4821h/);
  expect(kept).toMatch(/gone\.ts|a\.ts|1 failed|TS2322/);
});

it('reads a word without an end in no time', () => {
  const output = `A=${'qa:'.repeat(60_000)}zsh:1: command not found: pytest\n`;
  const from = process.cpuUsage().user;
  expect(stored('cat .env; pytest', output, 127).output).toContain('command not found: pytest');
  expect((process.cpuUsage().user - from) / 1e6).toBeLessThan(5);
}, 60_000);

describe('the word that a shell quotes from a sensitive file', () => {
  const line = '.env: line 3: quiet-herons: command not found';
  const hidden = `.env: line 3: ${PART} command not found`;
  const event = (rest: object) =>
    ({
      id: 'a',
      sessionId: 'codex:a',
      provider: 'codex',
      ts: '2026-01-01T00:00:00.000Z',
      source: { channel: 'transcript' },
      callId: 'c',
      toolName: 'exec',
      ...rest,
    }) as unknown as CanonicalEvent;

  it('is hidden too in the step around the command, and where the command is not known', () => {
    const redact = (rest: object) => redactEvent(event(rest), createRedactor()).event;
    const around = { kind: 'tool.completed', isError: false };
    expect(redact({ ...around, result: { kind: 'generic', excerpt: line } })).toMatchObject({
      result: { excerpt: hidden },
    });
    expect(redact({ kind: 'tool.failed', errorExcerpt: line, cause: 'error' })).toMatchObject({
      errorExcerpt: hidden,
    });
    // A code cell can print the whole result of its command.
    const cell = (output: string) => JSON.stringify({ exit_code: 1, output: `${output}\nTests 1` });
    expect(redact({ ...around, result: { kind: 'generic', excerpt: cell(line) } })).toMatchObject({
      result: { excerpt: cell(hidden) },
    });
  });
});
