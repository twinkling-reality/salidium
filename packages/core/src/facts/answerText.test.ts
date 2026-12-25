import { describe, expect, it } from 'vitest';
import {
  beginning,
  blocks,
  change,
  contents,
  countWords,
  cut,
  lastTitle,
  near,
  opening,
  pairs,
  parts,
  pieces,
  plain,
  questions,
  replaced,
  sentences,
  textBlocks,
  textParts,
} from './answerText.ts';

describe('the reader of an answer', () => {
  it('finds headings, lists, tables, quotes and code, in the order they were written', () => {
    const answer = [
      '## What changed',
      '',
      'The table starts at midnight now.',
      'It was one hour late.',
      '',
      '1. `tide.js` reads the zone',
      '   from the station',
      '   - and falls back to UTC',
      '',
      '| Test | Result |',
      '|---|:-:|',
      '| `a \\| b` | passed |',
      '---',
      '> Keep the old name?',
      '> Yes.',
      '```bash',
      'npm test',
      '',
      '# not a heading',
      '```',
      '**Not** pushed.',
    ].join('\n');
    expect(textBlocks(answer)).toEqual([
      { kind: 'heading', text: 'What changed' },
      { kind: 'text', text: 'The table starts at midnight now.\nIt was one hour late.' },
      { kind: 'item', mark: '1.', depth: 0, text: '`tide.js` reads the zone\nfrom the station' },
      { kind: 'item', mark: '-', depth: 1, text: 'and falls back to UTC' },
      { kind: 'table', head: ['Test', 'Result'], rows: [['`a | b`', 'passed']] },
      { kind: 'rule' },
      { kind: 'quote', text: 'Keep the old name?\nYes.' },
      { kind: 'code', text: 'npm test\n\n# not a heading' },
      { kind: 'text', text: '**Not** pushed.' },
    ]);
  });

  it('leaves out no word, also where a mark has no end', () => {
    const answer = [
      'Costs 3 * 4 ** 2 and `open',
      '',
      '| one row alone',
      '#hashtag',
      '  ```ts',
      '  const a = 1;',
      '    b();',
    ].join('\n');
    expect(textBlocks(answer)).toEqual([
      { kind: 'text', text: 'Costs 3 * 4 ** 2 and `open' },
      { kind: 'table', rows: [['one row alone']] },
      { kind: 'text', text: '#hashtag' },
      { kind: 'code', text: 'const a = 1;\n  b();' },
    ]);
    expect(textParts('Costs 3 * 4 ** 2 and `open')).toEqual([
      { kind: 'plain', text: 'Costs 3 * 4 ** 2 and `open' },
    ]);
  });

  it('takes code between three marks on one line for a part of the sentence', () => {
    expect(textBlocks('```npm test``` ran.\nThen the build.')).toEqual([
      { kind: 'text', text: '```npm test``` ran.\nThen the build.' },
    ]);
    expect(textParts('```npm test``` ran.')).toEqual([
      { kind: 'code', text: 'npm test' },
      { kind: 'plain', text: ' ran.' },
    ]);
  });

  it('knows on which side of a block of code the middle of an answer was left out', () => {
    const note = '… [2583 chars omitted by Salidium] …';
    const kinds = (...lines: string[]) =>
      textBlocks(lines.join('\n')).map((block) => [block.kind, 'text' in block && block.text]);
    const open = ['heading', 'Still open'];
    // The block ended in what was left out.
    expect(kinds('```', 'a();', note, 'words', '## Still open', '```', 'b();', '```')).toEqual([
      ['code', 'a();'],
      ['text', `${note}\nwords`],
      open,
      ['code', 'b();'],
    ]);
    // It began there.
    expect(kinds('words', note, 'a();', '```', '## Still open')).toEqual([
      ['text', 'words'],
      ['text', note],
      ['code', 'a();'],
      open,
    ]);
    // One block holds it.
    expect(kinds('```', 'a();', note, 'b();', '```', '## Still open')).toEqual([
      ['code', `a();\n${note}\nb();`],
      open,
    ]);
    // None is near.
    expect(kinds('words', note, '## Still open')).toEqual([
      ['text', 'words'],
      ['text', note],
      open,
    ]);
  });

  it('splits a row at a bar inside code only when the head has room for it', () => {
    const rows = (row: string) =>
      textBlocks(`| Command | Result | Note |\n|---|---|---|\n${row}`).flatMap((block) =>
        block.kind === 'table' ? block.rows : [],
      );
    expect(rows('| `ps aux | grep node` | 2 | both stopped |')).toEqual([
      ['`ps aux | grep node`', '2', 'both stopped'],
    ]);
    expect(rows('| `a | b` | 2 |')).toEqual([['`a', 'b`', '2']]);
    expect(rows('| a | b | c | d |')).toEqual([['a', 'b', 'c', 'd']]);
  });

  it('takes stars inside a word, a sum or a path for no mark', () => {
    for (const text of [
      'The limit is 2**10 = 1024 and not 2**20.',
      'It reads src/**/*.ts and tests/**/*.ts now.',
      'f(**kw) and g(**kw)',
    ])
      expect(textParts(text)).toEqual([{ kind: 'plain', text }]);
    // Chinese and Japanese have no space between words.
    expect(textParts('这是**粗体**字').map((part) => part.kind)).toEqual([
      'plain',
      'bold',
      'plain',
    ]);
    expect(textParts('(**not** done), **2**!').filter((part) => part.kind === 'bold')).toEqual([
      { kind: 'bold', text: 'not' },
      { kind: 'bold', text: '2' },
    ]);
  });

  it('keeps an empty line of a quote empty', () => {
    expect(textBlocks('> Shall I push?\n>\n> Or wait?')).toEqual([
      { kind: 'quote', text: 'Shall I push?\n\nOr wait?' },
    ]);
  });

  it('reads a heading without its closing marks, and a very long one at once', () => {
    expect(textBlocks('## Checks ##')).toEqual([{ kind: 'heading', text: 'Checks' }]);
    expect(textBlocks('# In C#')).toEqual([{ kind: 'heading', text: 'In C#' }]);
    const started = performance.now();
    expect(textBlocks(`# a${' '.repeat(20_000)}x`)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('finds code, bold words and links inside a passage', () => {
    expect(textParts('See `a ** b`, **`tide.js`** and [the docs](https://example.com/a).')).toEqual(
      [
        { kind: 'plain', text: 'See ' },
        { kind: 'code', text: 'a ** b' },
        { kind: 'plain', text: ', ' },
        { kind: 'bold', text: '`tide.js`' },
        { kind: 'plain', text: ' and ' },
        { kind: 'link', text: 'the docs', to: 'https://example.com/a' },
        { kind: 'plain', text: '.' },
      ],
    );
  });
});

const kinds = (text: string) => blocks({ text }).map((block) => block.kind);
const asked = (text: string) => questions(blocks({ text }));

describe('quoted words on the page', () => {
  it('keeps addresses, paths and names whole, and takes only the marks away', () => {
    expect(pieces('See https://a.example/x_(1), or (http://localhost:5173/admin).')).toEqual([
      { kind: 'text', text: 'See ' },
      {
        kind: 'link',
        text: 'https://a.example/x_(1)',
        to: 'https://a.example/x_(1)',
        href: 'https://a.example/x_(1)',
      },
      { kind: 'text', text: ', or (' },
      {
        kind: 'link',
        text: 'http://localhost:5173/admin',
        to: 'http://localhost:5173/admin',
        href: 'http://localhost:5173/admin',
      },
      { kind: 'text', text: ').' },
    ]);
    expect(plain('*Not measured:* **all `a_b`** and ~~old~~ [x](https://a.example)')).toBe(
      'Not measured: all a_b and old x',
    );
    for (const text of [
      'src/*.ts and lib/*.js',
      'my_long_name',
      '2 * 3 * 4',
      'handlers[name](event)',
    ])
      expect(plain(text), text).toBe(text);
  });

  it('gives a link to a file no address of the web', () => {
    expect(pieces('[`a.ts`](src/a.ts:12)')).toEqual([
      { kind: 'link', text: 'a.ts', to: 'src/a.ts:12' },
    ]);
  });

  it('shows a mark that turns the direction of writing', () => {
    const turn = String.fromCharCode(0x202e);
    expect(plain(`a${turn}b`)).toBe('a[U+202E]b');
    expect(blocks({ text: `a${turn}b` })).toEqual([{ kind: 'text', text: 'a[U+202E]b' }]);
  });

  it('shortens only the folder of the project and the home folder', () => {
    const here = { cwd: '/private/tmp/shop', home: '/Users/sam', project: 'shop' };
    const text = 'In /private/tmp/shop/src/a.ts, /tmp/shop/b.ts, /tmp/shop and /tmp/shop-2/c.ts';
    expect(near(text, here)).toBe('In src/a.ts, b.ts, …/shop and /tmp/shop-2/c.ts');
    expect(near('/Users/sam/x, /Users/samuel/x, /var/log/x', here)).toBe(
      '~/x, /Users/samuel/x, /var/log/x',
    );
  });
});

describe('sentences', () => {
  it('ends them at a mark before a new beginning, in every language', () => {
    expect(sentences('Use v1.2 e.g. Node. Then `a. B` runs. **One. Two.** Three')).toEqual([
      'Use v1.2 e.g. Node.',
      'Then `a. B` runs.',
      '**One. Two.**',
      'Three',
    ]);
    expect(sentences('直しました。大阪の値も直しますか？はい')).toEqual([
      '直しました。',
      '大阪の値も直しますか？',
      'はい',
    ]);
  });

  it('begins with a sentence, and with more when that is only a word or two', () => {
    expect(opening('Go on.\nThe tests may wait. Then stop.')).toBe('Go on. The tests may wait.');
    expect(opening('Fix the date in the mail. Then commit.')).toBe('Fix the date in the mail.');
    expect(countWords('大阪の値も直しますか')).toBeGreaterThan(3);
    expect(cut('one two three four five', 12)).toBe('one two…');
    expect(cut('one two three', 12)).toBe('one two three');
  });

  it('keeps the beginning of a request only when it is a long one', () => {
    const sentence = 'Each of these ten words counts as one word here. ';
    expect(beginning(sentence.repeat(16).trim())).toBeUndefined();
    expect(beginning(sentence.repeat(17).trim())).toBe(sentence.repeat(7).trim());
  });

  it('quotes every question of an answer, in every language, and none out of a quotation', () => {
    expect(
      asked('Shall I go on? It asks "Delete this order?" first. See https://a.b/c?d. Run `x?`.'),
    ).toEqual(['Shall I go on?']);
    expect(asked('Fertig.\n\n- **Soll ich** weitermachen?\n- Nein.')).toEqual([
      'Soll ich weitermachen?',
    ]);
    expect(asked('直しました。大阪の値も一緒に修正しましょうか？')).toEqual([
      '大阪の値も一緒に修正しましょうか？',
    ]);
    expect(asked('> Was it asked?\n\n```\nwhy?\n```')).toEqual([]);
  });
});

describe('the form of an answer', () => {
  it('takes a bold line and a short line over a list for a title, and keeps its colon', () => {
    expect(blocks({ text: '**Both files are changed:**\n\nText' })[0]).toEqual({
      kind: 'heading',
      text: 'Both files are changed:',
    });
    expect(blocks({ text: 'Open points:\n\n- one' })[0]).toEqual({
      kind: 'heading',
      text: 'Open points:',
    });
    expect(kinds('It is done. Two things:\n- one')).toEqual(['text', 'item']);
    expect(kinds('A line\nand another\n\n- one')).toEqual(['text', 'item']);
  });

  it('knows a box to tick off and a column of numbers', () => {
    expect(blocks({ text: '- [ ] one\n- [x] two' })).toMatchObject([
      { text: 'one', done: false },
      { text: 'two', done: true },
    ]);
    expect(blocks({ text: '| a | b |\n|---|---|\n| x | 1,204 |\n| y | 3 % |' })).toMatchObject([
      { right: [false, true] },
    ]);
  });

  it('says at which place words are missing, also inside code', () => {
    const text = 'The key had expired.\n\nNone refuses it now.';
    expect(blocks({ text, gap: { at: 20, n: 90 } })).toEqual([
      { kind: 'text', text: 'The key had expired.' },
      { kind: 'gap' },
      { kind: 'text', text: 'None refuses it now.' },
    ]);
    const code = '```\na\nb\n```';
    expect(blocks({ text: code, gap: { at: 5, n: 90 } })).toEqual([
      { kind: 'code', text: 'a' },
      { kind: 'gap' },
      { kind: 'code', text: 'b' },
    ]);
    expect(blocks({ text: 'Only the beginning', gap: { at: 18, n: 0 } }).at(-1)).toEqual({
      kind: 'gap',
    });
  });

  const answer = [
    'Every price is in cents now.',
    '**What changed**',
    '- `price.ts` counts in cents.\n  - Also in tests.\n- The snapshots are new.',
    '**How I checked it.** I ran all tests.',
    'Shall I change the export too?',
    '## Still open',
    '- The rounding of half cents.',
  ].join('\n\n');

  it('leads through the parts by their own titles, and by a question where one has none', () => {
    const all = parts(blocks({ text: answer }));
    expect(all.map((part) => part.points)).toEqual([0, 2, 0, 0, 1]);
    expect(contents(all)).toEqual([
      { part: 1, text: 'What changed', points: 2 },
      { part: 2, text: 'How I checked it', points: 0 },
      { part: 3, text: 'Shall I change the export too?', points: 0 },
      { part: 4, text: 'Still open', points: 1 },
    ]);
    expect(lastTitle(all)).toEqual({ text: 'Still open', points: 1 });
  });

  it('names no title where there is none, and none of an answer with fewer than three parts', () => {
    const plainParts = parts(blocks({ text: 'One.\n\nTwo.' }));
    expect(contents(plainParts)).toEqual([]);
    expect(lastTitle(plainParts)).toBeUndefined();
    expect(lastTitle(parts(blocks({ text: 'One.\n\n**Open**\n\n- a' })))).toBeUndefined();
  });

  it('takes the title before a short last sentence, and not before a long one', () => {
    const over = (last: string) =>
      lastTitle(parts(blocks({ text: `Done.\n\n**Open**\n\n- a\n- b\n\n${last}` })));
    expect(over('Tell me what you think.')).toEqual({ text: 'Open', points: 2 });
    expect(over('word '.repeat(41))).toBeUndefined();
  });
});

describe('changed lines beside an answer', () => {
  it('pairs an old line with the new one in its place, only where as many came as went', () => {
    const lines = [' a', '-x = 1', '-y = 2', '+x = 3', '+y = 4', ' b', '-gone', ' c', '+new'];
    expect(replaced(lines).map(({ at, to }) => [at, to])).toEqual([
      [1, 3],
      [2, 4],
    ]);
    expect(change('limit = 1.50', 'limit = 2.50')).toEqual({
      from: 8,
      end: 3,
      words: [
        { old: '1.50', now: '2.50' },
        { old: '1', now: '2' },
      ],
    });
  });

  it('finds the lines that a passage names with their old and their new word', () => {
    const at = '2026-12-24T10:00:00.000Z';
    const lines = ['-  round(half_up)', '+  round(half_even)'];
    const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines };
    const file = { path: 'a.py', at, kind: 'code' as const, added: 1, removed: 1, changes: 1 };
    const found = pairs('It was half_up and is half_even now.', [{ ...file, hunks: [hunk] }]);
    expect(found?.hits).toHaveLength(1);
    expect(pairs('It was half_up before.', [{ ...file, hunks: [hunk] }, file])).toBeUndefined();
  });
});
