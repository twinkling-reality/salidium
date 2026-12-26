import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

describe('an answer that was cut at its limit and went on', () => {
  it.each(WAYS)('is one answer, whichever of hook and record is read first (%s)', (way) => {
    const { page, said } = replay('2.1.346-pasted-and-cut', way);
    expect(page.turns.map(({ answer, later }) => [answer?.text, later])).toEqual([
      ['This answer is cut off in the middle, and goes on here.', []],
      ['It works again.', []],
    ]);
    // Its first part is no sentence on the way.
    expect(said).toEqual(['The service was busy, I go on.']);
  });

  const answers = (lines: string[]) => imported(lines).page.turns.map(({ answer }) => answer?.text);

  it('can be cut more than once, and in a message of several blocks', () => {
    const b = syntheticLines();
    const lines = [
      b.asked('Why?'),
      b.said('One.', 'max_tokens', 'a'),
      b.said('Cut in the mid', 'max_tokens', 'a'),
      b.said('dle, and ag', 'max_tokens', 'b'),
      b.said('ain.', 'end_turn', 'c'),
      b.said('Two.', 'end_turn', 'c'),
    ];
    expect(answers(lines)).toEqual(['One.\n\nCut in the middle, and again.\n\nTwo.']);
  });

  it('is over with the last piece when it is one message in several', () => {
    const b = syntheticLines();
    const pieces = [b.said('One.', 'end_turn', 'a'), b.said('Two.', 'end_turn', 'a')];
    const { page, row } = imported([b.asked('Why?'), ...pieces]);
    expect(page.turns.map(({ answer, end }) => [answer?.text, end])).toEqual([
      ['One.\n\nTwo.', undefined],
    ]);
    expect(row.state).toBe('answered');
  });

  it('has nothing of what was said before a step, or for another request', () => {
    const b = syntheticLines();
    const lines = [
      b.asked('Look at it'),
      b.said('I look at the ta', 'max_tokens'),
      b.called('c1', 'Bash', { command: 'ls' }),
      b.result('c1', 'tax.ts', { stdout: 'tax.ts', stderr: '', interrupted: false }),
      b.said('It is there.'),
      b.asked('Why?'),
      b.said('Because the ta', 'max_tokens'),
      b.asked('Go on'),
      b.said('It works.'),
    ];
    expect(answers(lines)).toEqual(['It is there.', undefined, 'It works.']);
  });
});
