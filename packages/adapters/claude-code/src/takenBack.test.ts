import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

describe('a request that the person took back', () => {
  it.each(WAYS)('says so, and that nothing shows whether its changes were undone (%s)', (way) => {
    const { page, say } = replay('2.1.346-taken-back', way);
    expect(page.turns.map((turn) => say.ended(page, turn))).toEqual([
      undefined,
      'You took this request back. The record does not show whether its changes were undone.',
      undefined,
    ]);
  });

  it('takes those behind it with it, and none from before', () => {
    const { asked, said } = syntheticLines();
    const lines = ['One', 'Two', 'Three', 'Two again', 'Two once more', 'Four'].flatMap((words) => [
      JSON.parse(asked(words)),
      JSON.parse(said('Done.')),
    ]);
    const { page, say } = imported(
      lines.map((line) => {
        const isAgain = /^Two /.test(line.message.content);
        return JSON.stringify(isAgain ? { ...line, parentUuid: lines[1].uuid } : line);
      }),
    );
    const back = page.turns.filter((turn) => say.ended(page, turn));
    expect(back.map((turn) => turn.asked?.text)).toEqual(['Two', 'Three', 'Two again']);
    // None of them changed anything.
    expect(back[0] && say.ended(page, back[0])).toBe('You took this request back.');
  });

  it('can be the first one, whose line follows no other', () => {
    const { asked, said } = syntheticLines();
    const lines = [asked('One'), said('Done.'), asked('One again')].map((line) => JSON.parse(line));
    lines[2].parentUuid = null;
    const { page, say } = imported(lines.map((line) => JSON.stringify(line)));
    expect(page.turns.map((turn) => say.ended(page, turn))).toEqual([
      'You took this request back.',
      expect.anything(),
    ]);
  });
});
