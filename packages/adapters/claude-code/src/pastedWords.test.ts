import { describe, expect, it } from 'vitest';
import { promptIn } from './prompts.ts';
import { replay, WAYS } from './testing/recording.ts';
import { pasted as paste } from './testing/syntheticTranscript.ts';

describe('words that the person pasted', () => {
  it.each(WAYS)('stand in the request and in the name of the session as they are (%s)', (way) => {
    const { page, row } = replay('2.1.346-pasted-and-cut', way);
    expect(page.turns[0]?.asked?.text.split('\n')).toEqual([
      'Please keep every line of this list in mind. 1. The label of item 1 has to be short.',
      '2. The label of item 2 has to be short.',
      '...',
      '499. The label of item 499 has to be short.',
      'LAST LINE of a long request.',
    ]);
    expect(JSON.stringify([page, row])).not.toContain('pasted_content');
  });

  it('keep their place among those that were typed', () => {
    const request = `Look at this:\n${paste('0d73', 'one\ntwo')}and at this:${paste('a1', 'three')}Why?`;
    expect(promptIn(request)).toBe('Look at this:\n\none\ntwo\nand at this:\nthree\nWhy?');
    const command = `<command-name>/ship</command-name><command-args>${paste('a1', 'now')}</command-args>`;
    expect(promptIn(command)).toBe('/ship now');
  });

  it('do not grow together with a word that stands right beside the mark', () => {
    const mark = (end = '') => `<${end}pasted_content id="77aa">`;
    expect(promptIn(`Use this key${mark()}one${mark('/')}and go on.`)).toBe(
      'Use this key\none\nand go on.',
    );
    expect(promptIn(`Is this (${mark()}\none\n${mark('/')}) right?`)).toBe(
      'Is this (\none\n) right?',
    );
  });

  it('may name such marks themselves', () => {
    const quoted = 'a </pasted_content> and <pasted_content id="b2">x</pasted_content id="b2">';
    expect(promptIn(paste('a1', quoted))).toBe(quoted);
    for (const words of ['What is <pasted_content id="a1"> for?', '</pasted_content id="a1">'])
      expect(promptIn(words)).toBe(words);
  });
});
