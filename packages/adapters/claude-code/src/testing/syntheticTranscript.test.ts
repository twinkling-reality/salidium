import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { imported } from './recording.ts';
import { type NotEnded, syntheticLines } from './syntheticTranscript.ts';

/*
 * What a test makes up has to look like what the real program writes. Here the forms of the builder
 * are held against recorded lines, field by field, without what is of one session only.
 */
type Line = Record<string, unknown> & { message: { content: Array<Record<string, unknown>> } };
const recorded = (name: string): Line[] =>
  readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

describe('a call that did not end by itself', () => {
  const formOf = (line: Line, words: RegExp) => {
    const { uuid, parentUuid, timestamp, cwd, sessionId, promptId, ...form } = line;
    const block = line.message.content[0];
    const own = (text: unknown) => String(text).replace(words, '...');
    return {
      ...{ ...form, toolUseResult: own(form.toolUseResult) },
      message: { role: 'user', content: [{ ...block, content: own(block?.content) }] },
    };
  };
  it.each<[string, NotEnded, RegExp?]>([
    ['2.1.346-stopped-while-it-ran', 'stopped'],
    ['2.1.300-stopped-while-it-ran', 'stopped'],
    ['2.1.346-refused', 'refused'],
    ['2.1.300-refused', 'refused'],
    ['2.1.346-one-refused-one-not-begun', 'not begun'],
    ['2.1.346-refused-with-words', 'refused with words', /(?<=the user said:\n).*/],
    ['2.1.346-nobody-there-to-allow-it', 'nobody there to allow it'],
    ['2.1.346-blocked-by-a-hook', 'blocked by a hook', /(?<=hook error: \[).*/s],
    ['2.1.346-cut-by-the-end-of-the-program', 'cut by the end of the program', /(?<=ended ).*/],
  ])('is written as in %s', (name, how, words = /(?!)/) => {
    const line = recorded(name).findLast(({ toolDenialKind }) => toolDenialKind);
    if (!line) throw new Error(`no such call in ${name}`);
    const id = String(line.message.content[0]?.tool_use_id);
    const made = syntheticLines({ version: name.slice(0, 7) }).notEnded(id, how);
    expect(formOf(JSON.parse(made), words)).toEqual(formOf(line, words));
  });
});

it.each(['2.1.300', '2.1.346'])('can make a copy that goes on, and a helper (%s)', (version) => {
  const { asked, said, copied, called, launched, reported } = syntheticLines({ version });
  const before = [asked('One'), said('First.'), asked('Two'), said('Second.')];
  const { page, events } = imported([
    ...[...copied(before), asked('Three'), called('c1', 'Agent', { description: 'Count' })],
    ...[launched('c1', 'a1'), said('It counts.'), reported('a1', 'Four.', 'c1'), said('Done.')],
  ]);
  const requests = page.turns.map(({ asked, answer, later }) =>
    [asked, answer, ...later].map((one) => one?.text),
  );
  expect(requests).toEqual([
    ['One', 'First.'],
    ['Two', 'Second.'],
    ['Three', 'It counts.', 'Done.'],
  ]);
  const ends = events.flatMap((event) => (event.kind === 'subagent.ended' ? [event] : []));
  expect(ends).toMatchObject([{ subagentId: 'a1', lastMessage: 'Four.' }]);
});
