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

  /** The lines `[words of the person or of the agent, the line from which it goes on]`, from 0 on. */
  const record = (
    ...said: Array<[person: string | undefined, agent: string | undefined, from: number]>
  ) => {
    const b = syntheticLines();
    const lines: Array<Record<string, unknown>> = [];
    for (const [person, agent, from] of said) {
      const line = JSON.parse(person ? b.asked(person) : b.said(agent ?? ''));
      // The lines of the agent do not name their request.
      const { promptId: _, ...own } = line;
      lines.push({ ...(person ? line : own), parentUuid: lines[from]?.uuid ?? null });
    }
    const { page, say } = imported(lines.map((line) => JSON.stringify(line)));
    return page.turns.map((turn) => [
      ...[turn.asked?.text, turn.answer?.text],
      ...(say.ended(page, turn)?.startsWith('You took') ? ['taken back'] : []),
    ]);
  };

  it('is none that went on, in a session that is open in two terminals', () => {
    const [one, onesAnswer] = [
      ['One', undefined, -1],
      [undefined, 'Done.', 0],
    ] as const;
    const shared = [[...one], [...onesAnswer]] as Parameters<typeof record>;
    // The other terminal asks while the agent still works in the first one.
    expect(
      record(
        ...shared,
        ['Two', undefined, 1],
        ['Three', undefined, 1],
        [undefined, 'Two is done.', 2],
        [undefined, 'Three is done.', 3],
      ),
    ).toEqual([
      ['One', 'Done.'],
      ['Two', 'Two is done.'],
      ['Three', 'Three is done.'],
    ]);
    // It asks after that, and then the person goes on in the first one.
    const asked = [...shared, ['Two', undefined, 1], [undefined, 'Two is done.', 2]] as Parameters<
      typeof record
    >;
    const other = [
      ['Three', undefined, 1],
      [undefined, 'Three is done.', 4],
    ] as Parameters<typeof record>;
    expect(record(...asked, ...other)[1]).toEqual(['Two', 'Two is done.', 'taken back']);
    expect(record(...asked, ...other, ['Four', undefined, 3])).toEqual([
      ['One', 'Done.'],
      ['Two', 'Two is done.'],
      ['Three', 'Three is done.'],
      ['Four', undefined],
    ]);
  });

  it('is not looked for behind a line of the program that stands before its own', () => {
    const { asked, said } = syntheticLines();
    const lines = [asked('One'), said('Done.'), asked('Two'), said('Two is done.')];
    const [one, answer, two, last] = lines.map((line) => JSON.parse(line));
    const beside = { ...answer, type: 'attachment', uuid: 'a1', parentUuid: two.uuid };
    const all = [one, answer, beside, two, { ...last, parentUuid: beside.uuid }];
    const { turns } = imported(all.map((line) => JSON.stringify(line))).page;
    expect(turns.map((turn) => turn.answer?.text)).toEqual(['Done.', 'Two is done.']);
  });

  it('takes no other one back when a terminal goes on from a line that was left', () => {
    expect(
      record(
        ...([
          ['One', undefined, -1],
          [undefined, 'Done.', 0],
        ] as Parameters<typeof record>),
        ...([
          ['Two', undefined, 1],
          [undefined, 'Two is done.', 2],
        ] as Parameters<typeof record>),
        ...([
          ['Three', undefined, -1],
          [undefined, 'Three is done.', 4],
        ] as Parameters<typeof record>),
        ...([
          ['Four', undefined, 5],
          [undefined, 'Four is done.', 6],
        ] as Parameters<typeof record>),
        ['Five', undefined, 1],
      ).at(-2),
    ).toEqual(['Four', 'Four is done.']);
  });

  it('can be a typed command, and a typed command takes others back', () => {
    const { asked, said, typed } = syntheticLines();
    const lines = [
      ...[asked('One'), said('Done.'), asked('Two'), said('Done.')],
      ...[...typed('npm test'), said('It is green.'), asked('Three'), said('Done.')],
    ].map((line) => JSON.parse(line));
    for (const at of [4, 7]) lines[at].parentUuid = lines[1].uuid;
    const { page, say } = imported(lines.map((line) => JSON.stringify(line)));
    const back = page.turns.filter((turn) => say.ended(page, turn)?.startsWith('You took'));
    expect(back.map((turn) => turn.asked?.text)).toEqual(['Two', '! npm test']);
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
