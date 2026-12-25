import { describe, expect, it } from 'vitest';
import { bytesOf, lessOf, most, room } from './size.ts';

const smile = String.fromCodePoint(0x1f600);

describe('what is left out', () => {
  it('has its number', () => {
    expect(most([1, 2, 3], 2)).toEqual({ list: [1, 2], left: 1 });
    expect(most([1, 2, 3], 5)).toEqual({ list: [1, 2, 3], left: 0 });
    expect(lessOf({ files: 3, runs: 0 })).toEqual({ less: { files: 3 } });
    expect(lessOf({ files: 0, runs: 0 })).toEqual({});
  });
});

describe('the bytes of a text', () => {
  it('are counted as they are sent', () => {
    for (const text of ['abc', 'Prüfung', '日本語', `a${smile}b`])
      expect(bytesOf(text)).toBe(new TextEncoder().encode(text).length);
  });
});

describe('room for texts', () => {
  it('goes to each text in turn, and the rest is counted', () => {
    const take = room(12);
    expect(take({ text: 'one two' })).toEqual({ text: 'one two' });
    expect(take({ text: 'three four' })).toEqual({ text: 't', left: 9 });
    expect(take({ text: 'five six' })).toEqual({ text: 'f', left: 7 });
    expect(take({ text: 'six' })).toEqual({ text: 'six' });
  });

  it('ends at a whole word when only the beginning is wanted', () => {
    expect(room(1_000)({ text: 'one two three' }, 9)).toEqual({ text: 'one two', left: 6 });
    expect(room(1_000)({ text: 'one two' }, 7)).toEqual({ text: 'one two' });
  });

  it('never cuts a sign in half, and keeps the place of a hole only when it is still there', () => {
    expect(room(8)({ text: `a${smile.repeat(4)}` }).text).toBe('a');
    const words = { text: 'one two three', gap: { at: 7, n: 90 } };
    expect(room(1_000)(words, 5)).toEqual({ text: 'one', left: 10 });
    expect(room(1_000)(words, 9)).toEqual({ text: 'one two', left: 6, gap: { at: 7, n: 90 } });
  });
});
