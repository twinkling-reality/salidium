import { readFileSync } from 'node:fs';
import { createRedactor, redactEvent } from '@salidium/core';
import { type CanonicalEvent, CanonicalEventSchema } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from './claudeCodeAdapter.ts';
import { imported } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/*
 * What two versions of Claude Code wrote of the same commands, in the record and in the hook. An end
 * with 1 that only says "nothing found" or "they differ" is told as a success, with words beside it.
 */
const ENDS = readFileSync(new URL('./testing/fixtures/ends.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const endOf = (events: readonly CanonicalEvent[]) => {
  const event = events.at(-1);
  if (event?.kind === 'tool.failed') return event.exit;
  return event?.kind === 'tool.completed' && event.result.kind === 'command'
    ? event.result.exit
    : undefined;
};

/** The command as the record of a session tells it. */
const inRecord = (command: string, result: { content: string; toolUseResult: unknown }) => {
  const b = syntheticLines();
  const call = b.called('c1', 'Bash', { command });
  return imported([b.asked('Look'), call, b.result('c1', result.content, result.toolUseResult)]);
};

describe('the end of a command that Claude Code tells as a success', () => {
  const ONE = { observation: 'inferred-success', answer: 1 };
  const NIL = { observation: 'inferred-success', answer: 0 };
  const FAILED = { observation: 'explicit', code: 1 };
  const EXPECTED: Record<string, object> = {
    'grep -rn "nothing like this" src': ONE,
    'npm test && grep -q nothing README.md': ONE,
    '[ -f nothing.txt ]': ONE,
    'git diff --quiet': ONE,
    'diff src/price.mjs src/label.mjs': ONE,
    'find nothing': ONE,
    'git diff --exit-code': NIL,
    'grep nothing README.md; echo "exit $?"': NIL,
    'npm test 2>&1 | grep -E "^. (pass|fail)"': NIL,
    'grep -q nothing README.md || npm test': NIL,
    'cmp src/price.mjs src/label.mjs': FAILED,
    '(grep nothing README.md)': FAILED,
  };

  it.each(ENDS)('is known from what stands beside it: $command', ({ command, record, hook }) => {
    const { hook: hook_event_name, ...told } = hook;
    const call = { tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command } };
    const hooked = claudeCodeAdapter.parseHookPayload(
      { session_id: 's1', cwd: '/repo/app', hook_event_name, ...call, ...told },
      { receivedAt: '2026-12-25T10:00:00.000Z', run: '1-1-aa' },
    );
    const end = EXPECTED[command];
    expect([endOf(inRecord(command, record).events), endOf(hooked)]).toEqual([end, end]);
  });

  it('is not known of a command that was stopped, goes on, or has a result of another shape', () => {
    const of = (toolUseResult: unknown) =>
      endOf(inRecord('npm test', { content: '', toolUseResult }).events);
    const plain = { stdout: '', stderr: '', interrupted: false };
    const results = [
      { ...plain, interrupted: true },
      { ...plain, backgroundTaskId: 'b1' },
      { ...plain, timedOutAfterMs: 120_000 },
      undefined,
    ];
    expect(results.map((one) => of(one)?.answer)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('is kept in the state and in what is stored, also where the output is withheld', () => {
    const result = { stdout: '', stderr: '', returnCodeInterpretation: 'No matches found' };
    const command = 'grep -q API_KEY .env';
    const { state, events } = inRecord(command, { content: '', toolUseResult: result });
    expect(state.activities.c1).toMatchObject({ exit: ONE, result: { exit: ONE } });
    const event = events.at(-1);
    if (!event) throw new Error('no event');
    const redacted = redactEvent(event, createRedactor(), { commandForCall: () => command }).event;
    const stored = CanonicalEventSchema.parse(JSON.parse(JSON.stringify(redacted)));
    expect(endOf([stored])).toEqual(ONE);
  });
});
