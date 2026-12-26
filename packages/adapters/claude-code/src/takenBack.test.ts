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
    const { asked, said, lastPrompt } = syntheticLines();
    const lines = ['One', 'Two', 'Three', 'Two again', 'Two once more', 'Four'].flatMap((words) => [
      JSON.parse(asked(words)),
      JSON.parse(said('Done.')),
    ]);
    const { page, say } = imported(
      lines.flatMap((line) => {
        const isAgain = /^Two /.test(line.message.content);
        return isAgain
          ? [JSON.stringify({ ...line, parentUuid: lines[1].uuid }), lastPrompt(true)]
          : [JSON.stringify(line)];
      }),
    );
    const back = page.turns.filter((turn) => say.ended(page, turn));
    expect(back.map((turn) => turn.asked?.text)).toEqual(['Two', 'Three', 'Two again']);
    // None of them changed anything.
    expect(back[0] && say.ended(page, back[0])).toBe('You took this request back.');
  });

  /**
   * The lines `[words of the person or of the agent, the line from which it goes on]`, from 0 on.
   * `went back`: the mark of the program stands behind the request.
   */
  type Said = [
    person: string | undefined,
    agent: string | undefined,
    from: number,
    how?: 'went back' | 'last prompt',
  ];
  const record = (...said: Said[]) => {
    const b = syntheticLines();
    const lines: Array<Record<string, unknown>> = [];
    for (const [person, agent, from] of said) {
      const line = JSON.parse(person ? b.asked(person) : b.said(agent ?? ''));
      // The lines of the agent do not name their request.
      const { promptId: _, ...own } = line;
      lines.push({ ...(person ? line : own), parentUuid: lines[from]?.uuid ?? null });
    }
    const { page, say } = imported(
      lines.flatMap((line, at) => [
        JSON.stringify(line),
        ...(said[at]?.[3] ? [b.lastPrompt(said[at]?.[3] === 'went back')] : []),
      ]),
    );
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
    const shared = [[...one], [...onesAnswer]] as Said[];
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
    const asked = [...shared, ['Two', undefined, 1], [undefined, 'Two is done.', 2]] as Said[];
    const other = [
      ['Three', undefined, 1, 'went back'],
      [undefined, 'Three is done.', 4],
    ] as Said[];
    expect(record(...asked, ...other)[1]).toEqual(['Two', 'Two is done.', 'taken back']);
    expect(record(...asked, ...other, ['Four', undefined, 3])).toEqual([
      ['One', 'Done.'],
      ['Two', 'Two is done.'],
      ['Three', 'Three is done.'],
      ['Four', undefined],
    ]);
    // Now both stand there again, and nobody knows which of them the next one takes back.
    const next = record(
      ...asked,
      ...other,
      ['Four', undefined, 3],
      ['Five', undefined, 1, 'went back'],
    );
    expect(next.flat()).not.toContain('taken back');
  });

  it('is none because another one goes on from the same line', () => {
    const shared = [
      ['One', undefined, -1],
      [undefined, 'Done.', 0],
      ['Two', undefined, 1],
    ] as Said[];
    const other = (from: number) => [
      ['Three', undefined, 1],
      [undefined, 'Three is done.', from],
    ];
    // The second terminal was opened before, and asks while the first one works, or after it answered.
    for (const said of [
      [...shared, ...other(3)],
      [...shared, [undefined, 'Two is done.', 2], ...other(4)],
    ]) {
      expect(record(...(said as Said[])).flat()).not.toContain('taken back');
      // This line stands there at many other times too.
      const last = said.map((one, at) => [...one.slice(0, 3), ...(at > 2 ? ['last prompt'] : [])]);
      expect(record(...(last as Said[])).flat()).not.toContain('taken back');
    }
  });

  it('is not told where two others go on from the same line, as nobody knows whose they are', () => {
    const said: Said[] = [
      ['One', undefined, -1],
      [undefined, 'Done.', 0],
      ['Two', undefined, 1],
      ['Three', undefined, 1],
      ['Four', undefined, 1, 'went back'],
    ];
    expect(record(...said).flat()).not.toContain('taken back');
    // The same one step behind the one that would be taken back.
    const behind: Said[] = [
      ...said.slice(0, 3),
      [undefined, 'Two is done.', 2],
      ['Three', undefined, 3],
      ['Four', undefined, 3],
      ['Five', undefined, 1, 'went back'],
    ];
    expect(record(...behind).flat()).not.toContain('taken back');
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
        ] as Said[]),
        ...([
          ['Two', undefined, 1],
          [undefined, 'Two is done.', 2],
        ] as Said[]),
        ...([
          ['Three', undefined, -1, 'went back'],
          [undefined, 'Three is done.', 4],
        ] as Said[]),
        ...([
          ['Four', undefined, 5],
          [undefined, 'Four is done.', 6],
        ] as Said[]),
        ['Five', undefined, 1, 'went back'],
      ).at(-2),
    ).toEqual(['Four', 'Four is done.']);
  });

  it('can be a typed command, and a typed command takes others back', () => {
    const { asked, said, typed, lastPrompt } = syntheticLines();
    const lines = [
      ...[asked('One'), said('Done.'), asked('Two'), said('Done.')],
      ...[...typed('npm test'), said('It is green.'), asked('Three'), said('Done.')],
    ].map((line) => JSON.parse(line));
    for (const at of [4, 7]) lines[at].parentUuid = lines[1].uuid;
    const { page, say } = imported(
      lines.flatMap((line, at) => [
        JSON.stringify(line),
        ...(at === 4 || at === 7 ? [lastPrompt(true)] : []),
      ]),
    );
    const back = page.turns.filter((turn) => say.ended(page, turn)?.startsWith('You took'));
    expect(back.map((turn) => turn.asked?.text)).toEqual(['Two', '! npm test']);
  });

  it('can be the first one, whose line follows no other', () => {
    const { asked, said, lastPrompt } = syntheticLines();
    const lines = [asked('One'), said('Done.'), asked('One again')].map((line) => JSON.parse(line));
    lines[2].parentUuid = null;
    const { page, say } = imported([
      ...lines.map((line) => JSON.stringify(line)),
      lastPrompt(true),
    ]);
    expect(page.turns.map((turn) => say.ended(page, turn))).toEqual([
      'You took this request back.',
      expect.anything(),
    ]);
  });
});
