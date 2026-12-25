import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { resultReader, sameFacts } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';

const base = {
  sessionId: 'claude-code:s',
  provider: 'claude-code',
  ts: '2026-12-25T00:00:00.000Z',
  tsSource: 'provider',
  source: { provider: 'claude-code', channel: 'transcript' },
  callId: 'c1',
  toolName: 'Bash',
} as const;

type Ended = Parameters<ReturnType<typeof resultReader>>[0];

const ended = (output: string, code = 0) =>
  ({
    ...base,
    id: 'r',
    ...(code
      ? {
          kind: 'tool.failed',
          errorExcerpt: `Exit code ${code}\n${output}`,
          cause: 'error',
          exit: { observation: 'explicit', code },
        }
      : {
          kind: 'tool.completed',
          isError: false,
          result: {
            kind: 'command',
            exit: { observation: 'explicit', code },
            outputExcerpt: output,
            outputChars: output.length,
            truncated: false,
          },
        }),
  }) as unknown as Ended;

/** The command and its result as they are stored one after the other. */
function stored(command: string, result: Ended) {
  const redactor = createRedactor();
  const called = { ...base, id: 'c', kind: 'tool.called', title: 'Run: it' } as const;
  const input = { kind: 'command', command } as const;
  const call = redactEvent({ ...called, input } as CanonicalEvent, redactor).event;
  const kept = call.kind === 'tool.called' && call.input.kind === 'command' ? call.input : input;
  const { event } = redactEvent(result, redactor, {
    commandForCall: () => kept.command,
    inputForCall: () => kept,
    originalForCall: () => command,
  });
  return { command: kept.command, result: event as Ended };
}

const said = (command: string, output: string, code = 0) => {
  const { result } = stored(command, ended(output, code));
  if (result.kind === 'tool.failed') return result.errorExcerpt.replace(/^Exit code \d+\n/, '');
  return result.result.kind === 'command' ? result.result.outputExcerpt : '';
};

const python = `python3 - <<'PY'\ntext = "ROUTE=mango12345"\nopen(".env","a").write(text)\nprint("added", text)\nPY`;

describe('what a command wrote into a sensitive file goes from its own output', () => {
  it.each([
    ['a script that says what it added', python, 'added ROUTE=mango12345\n'],
    [
      'an echo with the variable',
      'ROUTE="mango12345"; echo "ROUTE=$ROUTE" >> .env; echo "Set it to $ROUTE."',
      'Set it to mango12345.\n',
    ],
    [
      'a line of a script that node could not run',
      `node -e "require('fs').writeFileSync('.env', 'ROUTE=mango12345'"`,
      `[eval]:1\nrequire('fs').writeFileSync('.env', 'ROUTE=mango12345'\n                            ^^\nSyntaxError: missing ) after argument list\n`,
      1,
    ],
    [
      'a value with spaces',
      'P="four mango trees here"; echo "PHRASE=$P" > .env; echo "PHRASE=$P" | tr -d x',
      'PHRASE=four mango trees here\n',
    ],
    [
      'an ordinary word behind the name of its setting',
      'S=mango; printf "STAGE=%s\\n" "$S" | sed s/x/y/ > .env; node -p "\'STAGE: \' + process.argv[1]" $S',
      'STAGE: mango\n',
    ],
    [
      'an ordinary word that is a password',
      'echo "DB_PASSWORD=mangotree" >> .env && ./bin/show-settings',
      'connected with mangotree\n',
    ],
    [
      'a part of an address',
      'echo "DB=postgres://app:mango12345@db:5432/app" >> .env && npm run migrate',
      'user app, password mango12345\nconnecting to postgres://app:mango12345@db:5432/app\n',
    ],
  ])('%s', (_name, command, output, code = 0) => {
    const text = said(command, output, code);
    expect(text).not.toContain('mango');
    expect(text).toContain(SUPPRESSED);
    expect(text).toContain((output.split('\n')[0] ?? '').split(/[ =:]/)[0]);
  });

  it.each([
    [
      'echo "NODE_ENV=production" >> .env && npx vite build',
      'vite v7.1.2 building for production...\n✓ built in 1.20s\n',
    ],
    [
      'echo "PORT=3000" > .env && npm run dev',
      '> dev\n> vite\n\nLocal: http://localhost:3000/\nready in 210 ms\n',
    ],
    [
      'echo "DATABASE_URL=postgres://localhost:5432/shop" >> .env.test && npm run migrate',
      'Applied 3 migrations to postgres://localhost:5432/shop\n',
    ],
    [
      'echo "MODEL=claude-haiku-4-5-20251001" >> .env && node ask.mjs',
      'asking claude-haiku-4-5-20251001 for an answer\n',
    ],
    [
      'printf "API_KEY=\\n" >> .env.example && git add .env.example && git status --short',
      'A  .env.example\n',
    ],
    ['cp .env.example .env && npm ci', 'added 412 packages in 9s\n'],
    ['echo "ROUTE=mango12345" >> notes.md; cat notes.md', 'ROUTE=mango12345\n'],
  ])('%s keeps an output that says nothing of it', (command, output) => {
    expect(said(command, output)).toBe(output);
  });

  it('also where it stands in the name of a check, and the check keeps its result', () => {
    const command =
      'echo "SUITE=src/mango12345.test.ts" >> .env && npx vitest run src/mango12345.test.ts';
    const output =
      ' ✓ src/mango12345.test.ts (3 tests) 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
    expect(said(command, output)).toBe(output);
  });

  it('and the counts of a check stay where a value is one of them', () => {
    const command = `echo "PIN=48213377" >> .env && npx vitest run`;
    const output = ' Test Files  1 passed (1)\n      Tests  48213377 passed (48213377)\n';
    const { command: kept, result } = stored(command, ended(output));
    expect(sameFacts(resultReader(command)(ended(output)), resultReader(kept)(result))).toBe(true);
  });
});
