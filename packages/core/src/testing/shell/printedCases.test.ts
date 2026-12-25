import { describe, expect, it } from 'vitest';
import { holdToCeilings } from '../ceilings.ts';
import { type Cases, MADE, type PrintedCase, RUN, verdictsOn } from './printedCases.ts';
import { ONE_OF_THEM, saidOf, THIS_OR_A_STEP } from './shellTruth.ts';

/*
 * `printedCeilings.json` names each command of which Salidium says something false, and has for each
 * group how often it does not know what the record shows. A repair lowers it:
 *
 *   LOWER=1 npx vitest run packages/core/src/testing/shell/printedCases.test.ts
 */

const TABLES: ReadonlyArray<[string, Cases]> = [
  ['made', MADE],
  ['run', RUN],
];
const LIST = TABLES.flatMap(([table, groups]) =>
  Object.entries(groups).flatMap(([group, cases]) =>
    cases.map((one) => ({ ...one, group: `${table}, ${group}` })),
  ),
);

describe('what is wrong with a word about a check', () => {
  const wrong = (
    truth: PrintedCase['truth'],
    end: number,
    ...said: Array<[text: string, outcome: string]>
  ) =>
    verdictsOn(
      { truth, end },
      said.map(([text, outcome]) => ({ text, outcome })),
    );

  it('takes "the command failed" for untrue when it ended with 0', () => {
    expect(wrong('pass', 0, ['npm test', THIS_OR_A_STEP])).toEqual(['wrong failure']);
    expect(wrong('pass', 1, ['npm test', THIS_OR_A_STEP])).toEqual(['not known']);
    expect(wrong('pass', 1, ['npm test', ONE_OF_THEM])).toEqual(['wrong failure']);
  });
});

describe('what Salidium says about commands whose truth is known', () => {
  it('says nothing false that is new, and is not unsure more often than it was', () => {
    const counts = new Map<string, number>();
    const shown = new Map<string, string[]>();
    for (const one of LIST) {
      const said = saidOf(one.command, one);
      for (const verdict of verdictsOn(one, said)) {
        const name = `${one.group}: ${verdict}${verdict === 'not known' ? '' : ` of ${one.command}`}`;
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const rows = said.map(({ text, outcome }) => `${text}: ${outcome}`).join(', ');
        shown.set(name, [...(shown.get(name) ?? []), `${one.command} [${rows || 'nothing'}]`]);
      }
    }
    const { above, below } = holdToCeilings(
      new URL('./printedCeilings.json', import.meta.url),
      counts,
    );
    const news = above.map((name) => [name, counts.get(name), ...(shown.get(name) ?? [])]);
    expect(news, 'new or more often, with what is said of these commands').toEqual([]);
    expect(below, 'less often: write that down with LOWER=1').toEqual([]);
  });

  it('holds each record once, with nothing of a real person in it', () => {
    const texts = LIST.map(({ command, output, end, agent }) =>
      JSON.stringify([command, output, end, agent]),
    );
    expect(texts.filter((text, index) => texts.indexOf(text) < index)).toEqual([]);
    expect(texts.filter((text) => /\/(?:Users|home|private)\//.test(text))).toEqual([]);
    // A name that is not in the command would never be found in a row.
    for (const { command, truth } of LIST)
      if (typeof truth !== 'string')
        for (const name of Object.keys(truth)) expect(command).toContain(name);
  });
});
