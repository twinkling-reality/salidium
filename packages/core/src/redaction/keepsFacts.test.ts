import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { madeUpCommand } from '../testing/madeUpCommands.ts';
import { factsOfCommand, resultReader, sameFacts } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

const base = {
  id: 'a',
  sessionId: 'claude-code:a',
  provider: 'claude-code',
  ts: '2026-01-01T00:00:00.000Z',
  source: { channel: 'transcript' },
  callId: 'c',
  toolName: 'Bash',
} as const;

const called = (command: string) =>
  ({
    ...base,
    kind: 'tool.called',
    title: `Run: ${command.split('\n')[0]?.slice(0, 120)}`,
    input: { kind: 'command', command },
  }) as unknown as Extract<CanonicalEvent, { kind: 'tool.called' }>;

type Ended = Parameters<ReturnType<typeof resultReader>>[0];

const completed = (output: string, code?: number) =>
  ({
    ...base,
    kind: 'tool.completed',
    isError: false,
    result: {
      kind: 'command',
      exit: code === undefined ? { observation: 'unknown' } : { observation: 'explicit', code },
      outputExcerpt: output,
      outputChars: output.length,
      truncated: false,
    },
  }) as unknown as Ended;

const failed = (output: string, code: number) =>
  ({
    ...base,
    kind: 'tool.failed',
    errorExcerpt: `Exit code ${code}\n${output}`,
    cause: 'error',
    exit: { observation: 'explicit', code },
  }) as unknown as Ended;

/** A command and its result as they are stored. */
function stored(command: string, ended: Ended, redactor = createRedactor()) {
  const call = redactEvent(called(command), redactor).event as ReturnType<typeof called>;
  const input = call.input as { command: string };
  const result = redactEvent(ended, redactor, {
    commandForCall: () => input.command,
    inputForCall: () => call.input,
    originalForCall: () => command,
  }).event as Ended;
  return { call, command: input.command, result };
}

const seeds = Array.from({ length: Number(process.env.COMMANDS ?? 700) }, (_, i) => i);
const SEED = Number(process.env.SEED ?? 1) * 1_000_000;

describe('what redaction takes out of made-up commands', () => {
  it('never changes which files and checks they have, nor how these ended', () => {
    const wrong: unknown[] = [];
    let changed = 0;
    for (const seed of seeds) {
      const { command, output, code } = madeUpCommand(SEED + seed);
      for (const ended of [completed(output, code), completed(output), failed(output, code || 1)]) {
        const after = stored(command, ended);
        if (JSON.stringify(after.result) !== JSON.stringify(ended)) changed += 1;
        if (
          !sameFacts(factsOfCommand(command), factsOfCommand(after.command)) ||
          !sameFacts(resultReader(command)(ended), resultReader(after.command)(after.result))
        )
          wrong.push({ seed: SEED + seed, command, output, after });
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(changed).toBeGreaterThan(seeds.length / 2);
  }, 60_000);

  it('leaves none of their secrets, and is the same when it is done again', () => {
    const wrong: unknown[] = [];
    for (const seed of seeds) {
      const { command, output, code, secrets } = madeUpCommand(SEED + seed);
      for (const ended of [completed(output, code), failed(output, code || 1)]) {
        const once = stored(command, ended);
        const text = JSON.stringify(once);
        const again = stored(once.command, once.result);
        if (
          secrets.some((secret) => text.includes(secret)) ||
          JSON.stringify([again.command, again.result]) !==
            JSON.stringify([once.command, once.result])
        )
          wrong.push({ seed: SEED + seed, command, once: once.result, again: again.result });
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  }, 60_000);

  it('nor where the command says them again', () => {
    const wrong: unknown[] = [];
    let said = 0;
    for (const seed of seeds) {
      const { command, output, code, secrets } = madeUpCommand(SEED + seed);
      // One of letters alone could be the name of anything, and is hidden behind its own name only.
      const again = secrets.filter((one) => command.includes(one) && !/^[A-Za-z-]+$/.test(one));
      const told = `${output}\n${again.map((one) => `Now it is ${one}.`).join('\n')}\n`;
      said += again.length;
      const after = stored(command, completed(told, code));
      if (
        again.some((one) => JSON.stringify(after.result).includes(one)) ||
        !sameFacts(
          resultReader(command)(completed(told, code)),
          resultReader(after.command)(after.result),
        )
      )
        wrong.push({ seed: SEED + seed, command, told, after });
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(said).toBeGreaterThan(seeds.length / 2);
  }, 60_000);
});
