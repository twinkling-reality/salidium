import { describe, expect, it } from 'vitest';
import { withinSteps } from '../shell/readingSteps.ts';
import { numbers } from '../testing/madeUpCommands.ts';
import { kindsOfNames } from './kindsOfNames.ts';
import { isSensitiveShellWord, WORDS_OF_RULES } from './sensitivePaths.ts';
import { NO_CALL, ShellNames } from './shellNames.ts';

const SEED = Number(process.env.SEED ?? 1) * 1_000_000;
const ROUNDS = Number(process.env.ROUNDS ?? 300);
const oneOfEachKind = kindsOfNames(WORDS_OF_RULES);
const RULES = [...new Set(WORDS_OF_RULES.toLowerCase().match(/[a-z0-9]+/g))];
const PLAIN = ['a17', 'main', 'x', '7', '2023', 'fooBar', 'monkey', 'author', 'Tokens', 'файл'];
const SIGNS = ['.', '.', '/', '/', '-', '_', '', '', '*', '?', '{a,b}', '[ab]', ':', '~/', '../'];

function made(seed: number) {
  const next = numbers(seed);
  const below = (count: number) => Math.floor(next() * count);
  const pick = <T>(list: readonly T[]): T => list[below(list.length)] as T;
  /** What a rule looks for, a piece of it, or something that has it inside. */
  const near = () => {
    const word = pick(RULES);
    const from = below(word.length);
    const one = [word, word.slice(from), word.slice(0, from + 1), `${word}7`, `x${word}`];
    return pick([...one, `.${word}`, word.toUpperCase()]);
  };
  const some = (count: number, start: string) => {
    const names = Array.from({ length: count }, (_, i) => `${start}${i}`);
    for (let i = below(4); i > 0; i--) names[below(count)] = near();
    return names;
  };
  return { below, pick, near, some };
}

describe('names of which no rule can tell one from another', () => {
  it('are all sensitive, or none of them is', () => {
    const wrong: number[] = [];
    let left = 0;
    for (let seed = SEED; seed < SEED + ROUNDS; seed++) {
      const { below, pick, near } = made(seed);
      const value = () => (below(3) > 0 ? near() : pick(PLAIN));
      const list = () => Array.from({ length: 8 }, value);
      const [first, between, end] = [pick(SIGNS), pick(SIGNS), `${pick(SIGNS)}${value()}`];
      const names = list().flatMap((a) => list().map((b) => first + a + between + b + end));
      const kindsOf = (some: string[]) => oneOfEachKind(some).length;
      const sensitive = names.filter(isSensitiveShellWord);
      const others = names.filter((name) => !isSensitiveShellWord(name));
      if (kindsOf(sensitive) + kindsOf(others) !== kindsOf(names)) wrong.push(seed);
      left += names.length - kindsOf(names);
    }
    expect(wrong).toEqual([]);
    expect(left).toBeGreaterThan(ROUNDS);
  });

  it.each([
    ['one letter before a colon is a drive', 'c:.env', 'ab:.env'],
    ['a letter can stand for two', '.kube/con\ufb01g', '.kube/mon\ufb01g'],
    ['a pattern can end in a word', '.kube/*fig', '.kube/*log'],
    ['a pattern can begin with one', '.kube/con*', '.kube/log*'],
  ])('and not where %s', (_name, sensitive, other) => {
    expect([sensitive, other].map(isSensitiveShellWord)).toEqual([true, false]);
    expect(oneOfEachKind([other, sensitive])).toEqual([other, sensitive]);
  });

  it('so that a word is judged as each of its many names would be', () => {
    const wrong: string[] = [];
    let found = 0;
    for (let seed = SEED; seed < SEED + ROUNDS / 15; seed++) {
      const { pick, some } = made(seed);
      const values = [some(80, pick(['a', 'v', 'x.'])), some(70, pick(['b', '2', 'pkg/']))];
      const [between, end] = [pick(SIGNS), pick(['', '.log', '/.env', '.json', '/config', 'v'])];
      const names = new ShellNames(oneOfEachKind);
      for (const [i, list] of values.entries()) names.learnAll('ab'[i] ?? '', list, NO_CALL);
      const word = `\${a}${between}\${b}${end}`;
      const read = withinSteps(word.length, () => names.ofEach(word, NO_CALL));
      const all = values[0]?.flatMap((a) => values[1]?.map((b) => a + between + b + end) ?? []);
      const isSensitive = all?.some(isSensitiveShellWord) ?? false;
      if (read.some(isSensitiveShellWord) !== isSensitive) wrong.push(`${seed} ${word}`);
      if (isSensitive) found++;
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(0);
  });
});
