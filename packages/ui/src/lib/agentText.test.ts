import { describe, expect, it } from 'vitest';
import { textBlocks, textParts } from './agentText.ts';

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
