import { describe, expect, it } from 'vitest';
import { fits, joinedWords, valuesIn, withoutValues } from './hiddenWords.ts';

const KEY = 'mango-Wq8821k';

/** The words of two accounts as one, whichever comes first. */
const joined = (a: string, b: string, goesOn = false) => {
  const [text, turned] = [joinedWords(a, b, goesOn)?.text, joinedWords(b, a, goesOn)?.text];
  expect(turned).toBe(text);
  return text;
};

describe('two accounts of the same words, of which one hides a value', () => {
  it.each([
    [`Use ${KEY} here`, 'Use [SECRET#1] here'],
    [`Use ${KEY}`, 'Use [SECRET#1]'],
    [`${KEY} is wrong`, '[SECRET#4] is wrong'],
    [KEY, '[SECRET#4]'],
    [`Use ${KEY} or heron-Zt5530p.`, 'Use [SECRET#1] or [SECRET#2].'],
    [`Use ${KEY}\n\nand ${KEY}`, 'Use [SECRET#1]\nand [SECRET#1]'],
    [`Use ${KEY} for [PASSWORD#7]`, 'Use [SECRET#2] for [PASSWORD#1]'],
    ['Call https://anna:[URL_PASSWORD#3]@db.shop.test now', 'Call [SECRET#1] now'],
    ['The phrase is "corner x7Kd2Lm9 shop" now', 'The phrase is "[SECRET#1]" now'],
  ])('are one, and the one that hides is told: %j', (open, hiding) => {
    expect(joined(open, hiding)).toBe(hiding);
  });

  it('are one where both hide it under other numbers', () => {
    const [a, b] = ['Use [PASSWORD#7] here', 'Use [SECRET#1] here'];
    expect(joinedWords(a, b)?.text).toBe(a);
  });

  it('are one also where only the record marks a picture', () => {
    expect(joined(`Look ${KEY}`, 'Look [SECRET#1] [image]')).toBe('Look [SECRET#1] [image]');
  });

  it.each([
    ['another word before it', `Take ${KEY} here`, 'Use [SECRET#1] here'],
    ['another word behind it', `Use ${KEY} there`, 'Use [SECRET#1] here'],
    ['more behind it', `Use ${KEY} here now`, 'Use [SECRET#1] here'],
    ['nothing in its place', 'Use here', 'Use [SECRET#1] here'],
    ['a line break in its place', 'Use mango\nWq8821k here', 'Use [SECRET#1] here'],
    ['only ordinary words in its place', 'Use the staging one instead', 'Use [SECRET#1]'],
    ['one ordinary word in its place', 'Use production', 'Use [SECRET#1]'],
    ['another secret behind it', 'Use the old one, not [KEY#2]', 'Use [SECRET#1]'],
    ['more than a secret can be in its place', `Use ${'9mango-'.repeat(200)}`, 'Use [SECRET#1]'],
    ['nothing hidden in both', 'Use a', 'Use b'],
  ])('are two with %s', (_, a, b) => {
    expect(joined(a, b)).toBeUndefined();
  });

  it('say which value stands behind which placeholder', () => {
    const hiding = 'Use [KEY#2] or [KEY#7] or [SECRET#1].';
    const values = valuesIn(hiding, `Use ${KEY} or [KEY#1] or heron-Zt5530p.`);
    expect(values).toEqual([
      [KEY, '[KEY#2]'],
      ['heron-Zt5530p', '[SECRET#1]'],
    ]);
    expect(withoutValues(`${KEY}, ${KEY} and heron-Zt5530p`, values ?? [])).toBe(
      '[KEY#2], [KEY#2] and [SECRET#1]',
    );
  });
});

describe('a text that goes on where another account of it stops', () => {
  it('is told whole, without the value also in the part that only one of them has', () => {
    expect(joined(`It is ${KEY}. I set ${KEY} twice.`, 'It is [SECRET#1].', true)).toBe(
      'It is [SECRET#1]. I set [SECRET#1] twice.',
    );
    expect(joined(`It is ${KEY}.`, 'It is [SECRET#1]. Done.', true)).toBe(
      'It is [SECRET#1]. Done.',
    );
    expect(joined(`The key:\n\n  ${KEY}\n\nDone.`, 'The key: [SECRET#1]', true)).toBe(
      'The key:\n\n  [SECRET#1]\n\nDone.',
    );
  });

  it('is the same one where the other stops before the last value or within the words behind it', () => {
    const hiding = 'It is [SECRET#1]. I set [SECRET#1] twice.';
    for (const open of [`It is ${KEY}`, `It is ${KEY}. I s`, `It is ${KEY}. I set `])
      expect(joined(open, hiding, true), open).toBe(hiding);
  });

  it('is another one where it goes on with other words', () => {
    expect(joined(`It is ${KEY}. Done.`, 'It is [SECRET#1]. Wait.', true)).toBeUndefined();
  });

  it('is another one where nothing may follow', () => {
    expect(joined(`It is ${KEY} now. Done.`, 'It is [SECRET#1] now.')).toBeUndefined();
  });
});

describe('the time that it takes to compare two long texts', () => {
  const spent = (n: number, texts: (n: number) => [string, string]) => {
    const [a, b] = texts(n);
    const from = process.cpuUsage();
    for (let i = 0; i < 20; i++) for (const goesOn of [false, true]) joinedWords(a, b, goesOn);
    const { user, system } = process.cpuUsage(from);
    return user + system;
  };

  it.each<[string, (n: number) => [string, string]]>([
    ['many values', (n) => [`a ${KEY} `.repeat(n), `${'a [SECRET#1] '.repeat(n)}b`]],
    // A placeholder in each line, which could stand for the word of any other one.
    ['lines that are all alike', (n) => [`${KEY}\n`.repeat(n), `${'[SECRET#1]\n'.repeat(n)}b`]],
    ['one word without an end', (n) => [`a${KEY}`.repeat(n), `${'a[SECRET#1]'.repeat(n)}b`]],
    ['parts that begin alike', (n) => [`${KEY} a `.repeat(n), `${'[SECRET#1] a b '.repeat(n)}`]],
  ])('grows with their length for %s', (_, texts) => {
    spent(100, texts);
    expect(spent(800, texts)).toBeLessThan(spent(100, texts) * 8 * 4);
  });
});

describe('the lines of a change of which only one account hides a value', () => {
  it.each([
    ["key = '[SECRET#1]'", `key = '${KEY}'`],
    ['a [SECRET#1] b [SECRET#2]', 'a one b two words'],
    ['[PRIVATE_KEY#1]\nend', 'a key\nof some lines\nend'],
  ])('fit where the rest is the same: %s', (hiding, open) => {
    expect(fits(hiding, open)).toBe(true);
  });

  it.each([
    ['nothing is hidden', 'nothing is hidden'],
    ["key = '[SECRET#1]'", `name = '${KEY}'`],
    ["key = '[SECRET#1]'", `key = '${KEY}';`],
    ['a [SECRET#1] b [SECRET#2] c', 'a one c'],
  ])('do not fit in another change, or where nothing is hidden: %s', (hiding, open) => {
    expect(fits(hiding, open)).toBe(false);
  });
});
