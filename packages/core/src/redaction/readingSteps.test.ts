import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { spend, withinSteps } from '../shell/readingSteps.ts';
import { givesSensitiveCommand } from './givenCommands.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED, UNTOLD } from './sensitivePaths.ts';
import { touchesSensitiveText } from './sensitiveWrites.ts';
import { withoutProgramValues } from './typedCommands.ts';

const VALUE = 'quiet-heron-7f3k';
const WRITES = `echo "ROUTE=${VALUE}" >> .env`;

const base = {
  id: 'a',
  sessionId: 'claude-code:a',
  ts: '2026-01-01T00:00:00.000Z',
  source: { provider: 'claude-code', channel: 'transcript' },
  callId: 'c',
  toolName: 'Bash',
};

/** What is stored of a command, and of what it printed. */
function stored(command: string, outputExcerpt = `ROUTE=${VALUE}`): [string, string] {
  const redactor = createRedactor();
  const input = { kind: 'command', command };
  const called = { ...base, kind: 'tool.called', title: 'Run: x', input };
  const { event } = redactEvent(called as unknown as CanonicalEvent, redactor);
  const kept = (event as unknown as { input: { command: string } }).input.command;
  const exit = { observation: 'explicit', code: 0 };
  const result = { kind: 'command', exit, outputExcerpt, outputChars: 20, truncated: false };
  const ended = { ...base, kind: 'tool.completed', isError: false, result };
  const done = redactEvent(ended as unknown as CanonicalEvent, redactor, {
    commandForCall: () => kept,
    originalForCall: () => command,
  });
  return [kept, (done.event as unknown as { result: typeof result }).result.outputExcerpt];
}

const python = (body: string) => `python3 - <<'E'\n${body}\nopen('.env','w').write('${VALUE}')\nE`;

/** Each takes far more steps for twice its length. */
const HOLDS: Array<[name: string, command: string]> = [
  ['groups in one another', `${'{ '.repeat(12_000)}${WRITES}; ${'}; '.repeat(12_000)}`],
  ['groups and no sensitive file', `${'{ '.repeat(12_000)}echo a > b; ${'}; '.repeat(12_000)}`],
  ['shells for one file', `${WRITES}\n${'bash -c "npm test && ls" >> .env\n'.repeat(900)}`],
  ['one key word after the other', `${'! '.repeat(12_000)}npm test`],
  ['a long pipe', `${WRITES}\n${'cat a 2>b|'.repeat(5000)}tee .env`],
];

/** The longest that people and agents write. */
const LONG: Array<[name: string, command: string]> = [
  [
    'a file of 400,000 letters',
    `cat > a.ts <<'E'\n${"export const plum = '1';\n".repeat(16_000)}E\n${WRITES}\nnpm test`,
  ],
  [
    'a script that changes 100 places',
    python(
      [
        "s = open('a.ts').read()",
        ...Array.from({ length: 100 }, (_, i) => `s = s.replace('old ${i} plum', 'new ${i}')`),
        "open('a.ts', 'w').write(s)",
      ].join('\n'),
    ),
  ],
  [
    'a set-up of 600 steps',
    Array.from({ length: 200 }, (_, i) =>
      i % 5
        ? `mkdir -p src/plum${i}\nif [ ! -f a${i}.ts ]; then cp a.ts src/plum${i}/a.ts; fi`
        : `${WRITES}\nnpx vitest run src/plum${i} | tail -5`,
    ).join('\n'),
  ],
];

describe('a command that takes too many steps to read', () => {
  it.each(HOLDS)('is stored without its text and its output: %s', (_name, command) => {
    expect(stored(command)).toEqual([SUPPRESSED, SUPPRESSED]);
  });

  it.each(LONG)('is none of the longest ordinary ones: %s', (_name, command) => {
    const [kept, output] = stored(command, 'Tests  12 passed (12)');
    expect(kept).not.toContain(VALUE);
    expect(kept.match(/plum/g)?.length).toBe(command.match(/plum/g)?.length);
    expect(output).toBe('Tests  12 passed (12)');
  });

  it('counts as one that touches a sensitive file, wherever it stands', () => {
    const pipe = `${'cat a 2>b|'.repeat(5000)}cat`;
    expect(touchesSensitiveText('cat a 2>b|cat')).toBe(false);
    expect(touchesSensitiveText(pipe)).toBe(true);
    expect(givesSensitiveCommand({ command: pipe })).toBe(true);
    const typed = (text: string, output: string) =>
      `<bash-input>${text}</bash-input><bash-stdout>${output}</bash-stdout><bash-stderr></bash-stderr>`;
    expect(withoutProgramValues(typed(pipe, VALUE))).not.toContain(VALUE);
    expect(withoutProgramValues(typed(pipe, VALUE))).toContain(
      typed(SUPPRESSED, SUPPRESSED).slice(0, 90),
    );
    const ended = (text: string) => `<summary>Background command "${text}" completed</summary>`;
    expect(withoutProgramValues(ended(pipe))).toBe(ended(SUPPRESSED));
    // Five texts that each take all their steps.
  }, 60_000);

  it('loses its output where that takes too many steps to judge', () => {
    const files = Array.from({ length: 90 }, (_, i) => `src/a${i}.ts`);
    const gone = files.map((file) => `rm: ${file}: No such file or directory`);
    const removes = ['cat .env', ...files.map((file) => `rm ${file}`)];
    const printed = [`ROUTE=${VALUE}`, ...gone].join('\n');
    expect(stored(removes.join('\n'), printed)[1]).toBe(UNTOLD);
    // A command with half as many keeps what tells how each step ended.
    const half = stored(
      removes.slice(0, 46).join('\n'),
      printed.split('\n').slice(0, 46).join('\n'),
    );
    expect(half[1].split('\n')).toEqual([SUPPRESSED, ...gone.slice(0, 45)]);

    const open = Array.from({ length: 1400 }, (_, i) => `cat <<E${i} > .env\nA=x`).join('\n');
    expect(stored(open, 'x')[1]).toBe(UNTOLD);
  }, 30_000);

  it('shares its steps with all texts of the same call', () => {
    const one = `${'cat a 2>b|'.repeat(500)}cat`;
    expect(touchesSensitiveText(one)).toBe(false);
    expect(touchesSensitiveText(Array.from({ length: 30 }, (_, i) => `${one} ${i}`))).toBe(true);
  }, 60_000);

  it('is none that hands on nothing in its long pipe', () => {
    const one = `${'cat a>b|'.repeat(1000)}cat`;
    expect(touchesSensitiveText(Array.from({ length: 30 }, (_, i) => `${one} ${i}`))).toBe(false);
  }, 60_000);
});

describe('the steps of a command', () => {
  it('count together for all that is read within, and anew for the next', () => {
    const half = () => withinSteps(0, () => spend(15_000_000));
    expect(half).not.toThrow();
    expect(half).not.toThrow();
    expect(() =>
      withinSteps(0, () => {
        half();
        half();
      }),
    ).toThrow();
    expect(half).not.toThrow();
  });

  it('are all taken once they are', () => {
    const read = () => {
      expect(() => spend(30_000_000)).toThrow();
      expect(() => withinSteps(0, () => spend(1))).toThrow();
    };
    expect(() => withinSteps(0, read)).toThrow('too long to read');
  });

  it('are not counted where nobody bounds them', () => {
    expect(() => spend(1e12)).not.toThrow();
  });
});
