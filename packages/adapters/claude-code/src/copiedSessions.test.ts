import { expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/*
 * With `--fork-session` a session goes on in a copy. Its record repeats all that was asked before,
 * and each of these requests then has the id of the one that was made in the copy.
 */
const EACH = ['2.1.300', '2.1.346'].flatMap((version) =>
  WAYS.map((way) => [version, way] as const),
);

it.each(EACH)(
  'keeps the requests of a copy apart, each with its answer (%s, %s)',
  (version, way) => {
    const { turns } = replay(`${version}-copied-and-gone-on`, way).page;
    const requests = turns.map(({ asked, answer, did, added, later }) => [
      ...[asked?.text, answer?.text, did.steps],
      ...[...added, ...later].map(({ text }) => text),
    ]);
    expect(requests).toEqual([
      ['Request one: longer labels.', 'One.', 1],
      ['Request two: test it.', 'Two, resumed.', 1],
      ['Request three: only talk.', 'Three, continued.', 0],
      ['Request four: in a fork.', 'Four, in the fork.', 1],
    ]);
  },
);

it.each(['2.1.300', '2.1.346'])(
  'begins with the first of them, whichever start is read first (%s)',
  (version) => {
    const pages = WAYS.map((way) => replay(`${version}-copied-and-gone-on`, way).page);
    const [first] = pages[0]?.turns ?? [];
    for (const { from = '' } of pages) {
      expect(from).toBe(pages[0]?.from);
      expect(from <= (first?.at ?? '')).toBe(true);
    }
  },
);

it('keeps a command that the person typed apart, with its answer', () => {
  // The line behind the command names the turn, and the command itself has the id of the copy.
  const b = syntheticLines({ version: '2.1.346' });
  const lines = [b.asked('One'), b.said('First.'), ...b.typed('npm test', 'ok'), b.said('Good.')];
  lines.push(b.asked('Two'), b.said('Second.'));
  const { page } = imported([...b.copied(lines), b.asked('Three'), b.said('Third.')]);
  expect(page.turns.map(({ asked, answer }) => [asked?.text, answer?.text])).toEqual([
    ['One', 'First.'],
    ['! npm test', 'Good.'],
    ['Two', 'Second.'],
    ['Three', 'Third.'],
  ]);
});

it('leaves the requests of a session that is no copy the ids by which the hooks know them', () => {
  const b = syntheticLines({ version: '2.1.300' });
  const lines = [b.asked('One'), b.said('Done.'), b.asked('Two'), b.said('Done.')];
  // The files are kept before each request, in a line in front of it.
  const kept = (line: string) =>
    JSON.stringify({ type: 'file-history-snapshot', messageId: JSON.parse(line).uuid });
  const all = lines.flatMap((line) =>
    JSON.parse(line).type === 'user' ? [kept(line), line] : [line],
  );
  const idsOf = (from: string[]) => imported(from).state.turns.map(({ id }) => id);
  expect(idsOf(all)).toEqual(idsOf(lines));
  expect(idsOf(all)).toEqual(lines.flatMap((line) => JSON.parse(line).promptId ?? []));
  // Two terminals can ask at the same moment.
  const [three, four] = [b.asked('Three'), b.asked('Four')];
  expect(idsOf([...all, kept(three), kept(four), three, four]).slice(2)).toEqual(['p3', 'p4']);
});
