import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

describe('what Claude Code itself writes into a record', () => {
  it.each(WAYS)('is not said by the agent, and no model wrote it (%s)', (way) => {
    const { events, said } = replay('2.1.346-cut-by-the-end-of-the-program', way);
    expect(said).not.toContain('No response requested.');
    const models = events.flatMap((e) => (e.kind === 'session.updated' ? (e.model ?? []) : []));
    expect(new Set(models)).toEqual(new Set(['claude-sonnet-5-5']));
  });

  it.each(WAYS)('says why a request ended with an error (%s)', (way) => {
    const { page, state } = replay('2.1.346-ended-with-an-error', way);
    const error = 'API Error: 400 messages: the made-up error of the test';
    expect(state.turns).toMatchObject([{ outcome: 'failed', error }]);
    expect(page.turns[0]?.end).toMatchObject({ error });
  });

  it.each(WAYS)('names a picture once (%s)', (way) => {
    const asked = replay('2.1.346-pictures', way).page.turns.map((turn) => turn.asked?.text);
    expect(asked).toEqual(['[Image #1]What is on this picture?', '[Image #2]']);
  });

  it('names a picture that has no mark in the words', () => {
    const line = JSON.parse(syntheticLines().asked('What is this?'));
    line.message.content = [{ type: 'text', text: 'What is this?' }, { type: 'image' }];
    expect(imported([JSON.stringify(line)]).page.turns[0]?.asked?.text).toBe(
      'What is this?\n[image]',
    );
  });
});
