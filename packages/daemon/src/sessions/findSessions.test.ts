import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInitialState, type RunState, replayEvents } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { Found, SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredWords } from '../storage/pageTables.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { findSessions, type SearchedSession, type SearchedStore } from './findSessions.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { letterAt, sessionWords } from './sessionWords.ts';

/** What happened in a made-up session. Its words are made of a real state. */
interface Texts {
  /** The folder in which it ran. */
  cwd?: string;
  request?: string;
  answer?: string;
  file?: string;
  command?: string;
  line?: string;
  printed?: string;
}
function stateOf(texts: Texts): RunState {
  const { cwd, request = 'Begin', answer, file, command, line, printed } = texts;
  const b = new EventBuilder();
  const change = file ?? (line === undefined ? undefined : '/x.ts');
  const events = [
    b.sessionStarted(cwd),
    b.turnStarted(request),
    change ? b.edit('e', change, 1, 0, [`+${line ?? ''}`]) : [],
    command || printed ? b.command('c', command ?? 'ls', printed ?? '') : [],
    b.turnEnded(answer),
  ];
  const [provider, providerSessionId] = ['claude-code' as const, 'test'];
  const state = createInitialState({ sessionId: b.sessionId, provider, providerSessionId });
  return replayEvents(state, events.flat()).state;
}

type Made = Partial<SearchedSession> & { id: string; texts?: Texts };

const wordsBefore = new Map<string, string>();
/** The words of a session with these texts, made once. */
function wordsOf(texts: Texts): string {
  const key = JSON.stringify(texts);
  const words = wordsBefore.get(key) ?? sessionWords(stateOf(texts)).words;
  wordsBefore.set(key, words);
  return words;
}

/**
 * A store that holds these sessions, the newest first, and counts how often it is read. What a test
 * changes in the list counts from then on, and `keep` gives a session other words, or none.
 */
function storeOf(made: Made[], unreadable: string[] = []) {
  const kept = new Map<string, StoredWords & { id: string }>();
  const keep = (id: string, texts?: Texts): void => {
    if (texts) kept.set(id, { id, seq: 9, words: wordsOf(texts) });
    else kept.delete(id);
  };
  for (const { id, texts } of made) if (texts) keep(id, texts);
  const times = new Map(
    made.map(({ id }, i) => [id, new Date(Date.UTC(2026, 7, 1) - i * 1000).toISOString()]),
  );
  const reads: number[] = [];
  const store: SearchedStore = {
    sessions: (ids) =>
      made
        .filter(({ id }) => !ids || ids.includes(id))
        .map(({ texts, ...own }) => ({
          providerSessionId: own.id,
          title: null,
          mainRoot: null,
          repoRoot: null,
          cwd: null,
          at: times.get(own.id) ?? '',
          latestSeq: 9,
          ...own,
        })),
    withWords: () => new Set(kept.keys()),
    words: (ids) => {
      if (ids.length > 0) reads.push(ids.length);
      return ids.flatMap((id) => kept.get(id) ?? []);
    },
    isUnreadable: (id) => unreadable.includes(id),
  };
  return { store, reads, keep };
}

/** The same store. Whenever words were read, something happens as soon as other work has its turn. */
const meanwhile = (store: SearchedStore, happens: (read: number) => void): SearchedStore => {
  let reads = 0;
  return {
    ...store,
    words: (ids) => {
      reads += 1;
      setImmediate(happens, reads);
      return store.words(ids);
    },
  };
};

const find = async (made: Made[], typed: string): Promise<Found> => {
  const found = await findSessions(storeOf(made).store, typed);
  if (!found) throw new Error('stopped');
  return found;
};
/** The text that is shown when a session with this request is found, or undefined. */
const shown = async (request: string, typed: string): Promise<string | undefined> =>
  (await find([{ id: '#', texts: { request } }], typed)).hits[0]?.text;

/** Follows `next` to the end. */
async function findAll(store: SearchedStore, typed: string, from?: string): Promise<Found[]> {
  const answers: Found[] = [];
  for (let after = from; answers.length < 100; ) {
    const found = await findSessions(store, typed, { after });
    if (!found) throw new Error('stopped');
    answers.push(found);
    after = found.next;
    if (after === undefined) return answers;
  }
  throw new Error('no end');
}
const sum = (answers: Found[], of: (found: Found) => number | undefined): number =>
  answers.reduce((all, found) => all + (of(found) ?? 0), 0);
const idsOf = (answers: Found[]): string[] =>
  answers.flatMap(({ hits }) => hits.map((hit) => hit.id));

/** The same numbers in each run. */
const numbers = (seed: number) => (below: number) => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed % below;
};

describe('the letters of a search', () => {
  it.each([
    ['uber', 'Über den Wolken'],
    ['ÜBER', 'uber'],
    ['strasse', 'Hauptstraße 5'],
    ['Straße', 'STRASSE'],
    ['strasse', 'STRA\u1e9eE'],
    ['istanbul', 'İSTANBUL'],
    ['isparta', 'ısparta'],
    ['résumé', 're\u0301sume\u0301'],
    ['resume', 'résumé'],
    ['οδοσ', 'Οδός'],
    ['garcon', 'garçon'],
    ['lodz', 'Łódź'],
    ['smorrebrod', 'SMØRREBRØD'],
    ['duong', 'đường'],
    ['þing', 'Thing'],
    ['aether', 'Æther'],
    ['محمد', 'مُحَمَّد'],
    ['احمد', 'أَحْمَد'],
    ['سلام', 'ســـلام'],
    ['هذا', 'ه\u0670ذا'],
    ['שלום', 'שָׁלוֹם'],
    ['צה"ל', 'צה״ל'],
    ['일본', '\u110b\u1175\u11af\u1107\u1169\u11ab'],
    ['が', 'か\u3099'],
    ['日本', '今日は日本語で'],
    ['語', '今日は日本語で'],
    ['プログラム', 'フ\u309aロク\u3099ラム'],
    ['한국', '한국어'],
    ['abc123', 'ＡＢＣ１２３'],
    ["don't", 'I don’t know'],
    ['it\u00b4s', "it's"],
    ['"total"', 'the “total” is'],
    ['well-known', 'a well\u2011known one'],
    ['בית-ספר', 'בית\u05beספר'],
    ['1-3', 'lines 1\u20133'],
    ['-1', 'by \u22121'],
    ["r'n'b", 'r\u201bn\u201ab'],
    ['a"b"c', 'a\u201eb\u201fc'],
    ['password', 'pass\u200bword'],
    ['cooperate', 'co\u00adoperate'],
    ['wait...', 'wait…'],
    ['🧪', 'the 🧪 of it'],
    ['❤️', 'a ❤ for it'],
    ['art', 'restarted'],
  ])('%s finds %s', async (typed, text) => {
    expect(await shown(text, typed)).toBe(text);
  });

  it.each([
    ['が', 'か'],
    ['か', 'が'],
    ['さか', 'さが'],
    ['ハ', 'パ'],
    ['ｶ', 'ガ'],
    ['사', '산'],
    ['tokyo', '東京'],
    ['a.c', 'abc'],
    ['a_c', 'abc'],
    ['%', 'abc'],
    ['total', 'to tal'],
    ['total()', 'the total'],
  ])('%s does not find %s', async (typed, text) => {
    expect(await shown(text, typed)).toBeUndefined();
  });
});

describe('a letter with thousands of marks', () => {
  it('is compared with as many as a letter can have, wherever it stands', async () => {
    const marked = `a${'\u0301\u0323'.repeat(3_000)}`;
    const texts = { request: marked, answer: marked, printed: 'mango' };
    const names = { title: marked, mainRoot: `/${marked}`, cwd: `/${marked}`, repoRoot: marked };
    const { store } = storeOf([{ id: 'one', texts, ...names }]);
    const compared = vi.spyOn(String.prototype, 'normalize');
    const found = [await findSessions(store, 'mango'), await findSessions(store, marked)];
    const marks = compared.mock.contexts.flatMap((text) => String(text).match(/\p{M}+/gu) ?? []);
    compared.mockRestore();
    expect(found.map((one) => one?.hits.length)).toEqual([1, 1]);
    expect(Math.max(...marks.map(({ length }) => length))).toBe(30);
  });
});

describe('what was typed', () => {
  const session: Made = {
    id: 'one',
    title: 'Cents and\ntotals',
    mainRoot: '/Users/me/dev/shop',
    cwd: '/Users/me/worktrees/cents',
    texts: {
      request: 'Round the\n  cents',
      command: 'pnpm vitest run src/total.test.ts',
      file: '/Users/me/dev/shop/src/total.ts',
      line: 'const [a, b] = rows.map((r) => r->x);',
      answer: 'Every sum is rounded now.',
    },
  };

  it.each([
    ['rounded', 'a word'],
    ['x', 'a letter'],
    ['now every', 'words in another order'],
    ['shop pnpm sum', 'words in the name of a project, a command and an answer'],
    ['cents rounded', 'a word that also stands in a name'],
    ['the cents', 'a phrase over the end of a line'],
    ['  the \n\t cents ', 'spaces and line ends'],
    ['/Users/me/dev/shop/src/total.ts', 'a whole path'],
    ['~/dev/shop/src/total.ts', 'a path below the home folder'],
    ['…/shop', 'the folder of a project as the page writes it'],
    ['src/total.ts', 'a path in a project'],
    ['./src/total.test.ts', 'a path from where one stands'],
    ['shop/src', 'the middle of a path'],
    ['[a, b] = rows.map((r) => r->x);', 'a piece of code'],
  ])('is found: %s (%s)', async (typed) => {
    expect((await find([session], typed)).hits).toHaveLength(1);
  });

  const said = [
    '## The *result*\n\nThe total is **rounded**.',
    'Fixed `total.ts`, then ran it (see [the guide](docs/a.md)).',
    '- [x] [cart.ts](/Users/me/dev/shop/src/cart.ts:12), too\n- pass\u200bword',
    'これは**合計**です。[手引き](docs/b.md)を参照。',
  ];
  it.each([
    ['The total is rounded.', 'as the page shows it'],
    ['The total is **rounded**.', 'as the agent wrote it'],
    ['The result The total', 'over the end of a title'],
    ['## The *result*', 'a title with its marks'],
    ['Fixed total.ts, then ran it', 'behind a name'],
    ['Fixed `total.ts`, then ran it', 'behind a name with its marks'],
    ['see the guide.', 'by the text of a link'],
    ['see docs/a.md, then', 'by the file of a link'],
    ['(see the guide (docs/a.md)).', 'by both'],
    ['[the guide](docs/a.md)', 'by both, with their marks'],
    ['src/cart.ts, too', 'a file that the page names in short'],
    ['- [x] [cart.ts](/Users/me/dev/shop/src/cart.ts:12), too', 'a point of a list with its marks'],
    ['cart.ts:12', 'the line of a file'],
    ['“The total is rounded.”', 'as a quotation'],
    ['…total is rounded. Fixed tot…', 'as the page shows a part'],
    ['これは合計です。', 'where words have no space between them'],
    ['手引きを参照。', 'the text of a link there'],
    ['docs/b.mdを参照。', 'the file of a link there'],
    ['手引き (docs/b.md)を参照', 'both there'],
    ['pass[U+200B]word', 'with a sign that nobody sees'],
  ])('is found in a request and in an answer: %s (%s)', async (typed) => {
    const made: Made[] = [
      { id: 'request', texts: { request: said.join('\n\n') } },
      { id: 'answer', texts: { answer: said.join('\n\n') } },
    ];
    expect((await find(made, typed)).hits.map((hit) => hit.id)).toEqual(['request', 'answer']);
  });

  it.each([
    ['rounded mango', 'one of the words stands nowhere'],
    ['r=>', 'the signs stand otherwise'],
    ['claude-code', 'the name of a program, which begins the id of each session'],
    ['claude-code:', 'the same with its sign'],
    ['./', 'the sign for the folder where one stands, alone'],
  ])('is not found: %s (%s)', async (typed) => {
    const own = { ...session, id: 'claude-code:77aa', providerSessionId: '77aa' };
    const { hits, of, more } = await find([own], typed);
    expect({ hits, of, more }).toEqual({ hits: [], of: 1, more: undefined });
  });

  it.each(['', ' \n ', '\u200b', '\u00a8'])(
    'is nothing, and nothing is read: %j',
    async (typed) => {
      const { store, reads } = storeOf([session]);
      const found = await findSessions(store, typed);
      expect(found).toEqual({ word: typed.trim(), of: 0, hits: [], part: 0, waiting: 0 });
      expect(reads).toEqual([]);
    },
  );

  it('is named in the answer as it was looked for: on one line, and only its beginning', async () => {
    expect((await find([session], ' the\n cents ')).word).toBe('the cents');
    const family = '👨‍👩‍👧‍👦';
    const { word, hits } = await find(
      [{ id: 'one', texts: { request: `${family.repeat(20)} and more` } }],
      `${family.repeat(20)} but not this`,
    );
    expect(word).toBe(family.repeat(18));
    expect(hits).toHaveLength(1);
  });

  it('is read without a mark that is opened in its beginning and closed behind that', async () => {
    const typed = `${'a '.repeat(90)}**rounded ${'b '.repeat(40)}end**`;
    expect((await find([{ id: 'one', texts: { answer: typed } }], typed)).hits).toHaveLength(1);
  });
});

describe('the text around a hit', () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const TRIMMED = `…${'ab '.repeat(13)}mango ${'cd '.repeat(31).trim()}…`;

  it.each([
    ['is whole when it is short', 'Round the cents', 'the', 'Round the cents'],
    [
      'begins and ends with a whole word',
      `${words} mango ${words}`,
      'mango',
      '…word54 word55 word56 word57 word58 word59 mango word0 word1 word2 word3 word4 word5 word6 ' +
        'word7 word8 word9 word10 word11 word12 word13 word14…',
    ],
    [
      'does so where words have no space between them',
      '今日は日本語でテストを書いて、全部のセッションから言葉を探せるようにしました。それから、mangoという言葉',
      'mango',
      '…日本語でテストを書いて、全部のセッションから言葉を探せるようにしました。それから、mangoという言葉',
    ],
    [
      'does so in a path',
      `/Users/me/${'folder/'.repeat(9)}src/mango.ts`,
      'mango',
      `…${'/folder'.repeat(5)}/src/mango.ts`,
    ],
    [
      'ends right behind a hit that is longer than all it would show',
      `${words} ${'mango'.repeat(30)}, end`,
      'mango'.repeat(30),
      `…word54 word55 word56 word57 word58 word59 ${'mango'.repeat(30)}…`,
    ],
    [
      'begins and ends with a whole letter in a word without end',
      `${'e\u0301'.repeat(100)}mango${'e\u0301'.repeat(80)}`,
      'mango',
      `…${'e\u0301'.repeat(20)}mango${'e\u0301'.repeat(47)}…`,
    ],
    ['is trimmed', `${'ab '.repeat(30)}mango ${'cd '.repeat(40)}`, 'mango', TRIMMED],
    ['holds the whole of a letter that was found by a part', 'a ﬃ z', 'f', 'a ﬃ z'],
  ])('%s', async (_, request, typed, text) => {
    expect(await shown(request, typed)).toBe(text);
  });

  it.each([
    ['accents', 'a', '\u0301\u0323'],
    ['signs that nobody sees', 'a', '\u200d'],
    ['signs of a flag', '\u{1f3f4}', '\u{e0061}'],
    ['emoji in a chain', '', '\u{1f468}\u200d'],
    ['halves of Korean letters', '', '\u1100'],
    ['Indian letters in a chain', '', '\u0915\u094d'],
  ])('is short also beside thousands of %s', async (_, first, more) => {
    const chain = first + more.repeat(4_000);
    const text = (await shown(`${chain} mango ${chain}`, 'mango')) ?? '';
    expect(text).toContain('mango');
    expect(text.length).toBeLessThan(40 + 50 + 64 + 100 + 64);
  });

  it('is looked up without comparing a long text again and again', async () => {
    // A text with such a letter is normalized twice in each comparison, and one without it never.
    const long = `${'wörd '.repeat(9_000)}mango`;
    const made = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, texts: { request: long } }));
    const { store } = storeOf(made);
    const compared = vi.spyOn(String.prototype, 'normalize');
    const found = await findSessions(store, 'mango');
    let letters = 0;
    for (const text of compared.mock.contexts) letters += String(text).length;
    compared.mockRestore();
    expect(found?.hits.map((hit) => hit.text.endsWith('mango'))).toEqual(made.map(() => true));
    expect(letters / (2 * 5 * long.length)).toBeLessThan(5);
  });

  it('holds a hit to its end when its letters have marks that nobody sees', async () => {
    for (let count = 34; count <= 66; count += 1) {
      const marked = '\u845b\u{e0100}'.repeat(count);
      expect(await shown(marked, marked), `${count} letters`).toBe(marked);
    }
  });

  it('keeps to these rules in any text', async () => {
    const random = numbers(1);
    // None of these is compared as another one, so what was typed has to stand in what is shown.
    const letters = ['a', 'b', 'c', 'ß', 'ﬁ', '字', 'が', 'ó', 'e\u0301', '…', '𝐃', '👍🏽', '👩‍💻'];
    const signs = [...letters, ...letters, ' ', ' ', '/'];
    let hits = 0;
    for (let round = 0; round < 400; round += 1) {
      const text = Array.from({ length: 5 + random(200) }, () => signs[random(signs.length)])
        .join('')
        .replace(/ +/g, ' ')
        .trim();
      const typed = letters[random(letters.length)] ?? '';
      const at = text.indexOf(typed);
      const found = await shown(text, typed);
      expect(found === undefined, `${typed} in ${text}`).toBe(at < 0);
      if (found === undefined) continue;
      hits += 1;
      // The sign at an end says that the text goes on there, or is one of the text itself, or both.
      const ends = [found, found.slice(1), found.slice(0, -1), found.slice(1, -1)];
      const inside = ends.find((one) => text.includes(one)) ?? '';
      const place = text.indexOf(inside);
      const before = inside.indexOf(typed);
      const says = `${JSON.stringify(typed)} in ${JSON.stringify(text)}: ${JSON.stringify(found)}`;
      expect(before, says).toBeGreaterThanOrEqual(0);
      expect([letterAt(text, place).index, before + place], says).toEqual([place, at]);
      expect(before, says).toBeGreaterThanOrEqual(Math.min(at, 39));
      expect(before, says).toBeLessThanOrEqual(40 + 50 + 1);
      expect(inside.length - before, says).toBeGreaterThanOrEqual(Math.min(text.length - at, 49));
      expect(inside.length - before, says).toBeLessThanOrEqual(100 + 1);
    }
    expect(hits).toBeGreaterThan(300);
  });
});

describe('the place that is named', () => {
  const everywhere: Made = {
    id: 'one',
    title: 'mango 1',
    mainRoot: '/mango/2',
    repoRoot: '/mango/2/b',
    cwd: '/mango/2/b/c',
    providerSessionId: 'mango-3',
    texts: {
      request: 'mango 4',
      answer: 'mango 5',
      file: '/a/mango-6.ts',
      command: 'mango 7',
      line: 'mango 8',
      printed: 'mango 9',
    },
  };

  it('is the one where a person would look for the word', async () => {
    const { texts = {} } = everywhere;
    const without = (...parts: Array<keyof Texts>): Made => ({
      id: 'one',
      texts: Object.fromEntries(
        Object.entries(texts).filter(([part]) => !parts.includes(part as never)),
      ),
    });
    const cases: Made[] = [
      everywhere,
      { ...everywhere, title: null },
      { ...everywhere, title: null, mainRoot: null },
      { ...everywhere, title: null, mainRoot: null, repoRoot: null },
      { ...everywhere, title: null, mainRoot: null, repoRoot: null, cwd: null },
      without(),
      without('request'),
      without('request', 'answer'),
      without('request', 'answer', 'file'),
      without('request', 'answer', 'file', 'command'),
      without('request', 'answer', 'file', 'command', 'line'),
    ];
    const places = await Promise.all(cases.map(async (made) => (await find([made], 'mango')).hits));
    expect(places.map(([hit]) => `${hit?.in}: ${hit?.text}`)).toEqual([
      'name: mango 1',
      'project: /mango/2',
      'project: /mango/2/b',
      'project: /mango/2/b/c',
      'id: mango-3',
      'request: mango 4',
      'answer: mango 5',
      'file: /a/mango-6.ts',
      'command: mango 7',
      'line: mango 8',
      'printed: mango 9',
    ]);
  });

  it('is the one where the words make a phrase, or else where most of them stand together', async () => {
    const texts: Texts = {
      request: `The search ${'goes on and '.repeat(20)} finds the total`,
      answer: 'It is the total of the search',
      command: 'search total',
    };
    const [phrase] = (await find([{ id: 'one', texts }], 'search total')).hits;
    expect(phrase).toMatchObject({ in: 'command', text: 'search total' });
    const [near] = (await find([{ id: 'one', texts }], 'search of total')).hits;
    expect(near).toMatchObject({ in: 'answer', text: 'It is the total of the search' });
    // As the page writes a text of which it shows only a part.
    const [part] = (await find([{ id: 'one', texts }], '…search total')).hits;
    expect(part).toMatchObject({ in: 'command' });
  });

  it('shows all words that stand together, wherever they stand in the text', async () => {
    const together = `k1 ${'y '.repeat(22)}k2`;
    const texts = { request: 'k2', answer: `${'z '.repeat(120)}${together} ${'z '.repeat(99)}` };
    const [hit] = (await find([{ id: 'one', texts }], 'k2 k1')).hits;
    expect(hit?.in).toBe('answer');
    expect(hit?.text).toContain(together);
    const long = 'mango/'.repeat(14);
    for (const word of ['mango', long])
      for (let before = 1; before < 230; before += 1) {
        const request = `${'y'.repeat(before)} ${word}`;
        const made: Made = { id: 'one', texts: { request, answer: 'apple' } };
        const { hits } = await find([made], `apple ${word}`);
        expect(hits[0]?.in, `${before} letters before ${word}`).toBe('request');
      }
  });

  it('is one for the words that the names do not hold', async () => {
    const texts = { request: 'In the shop', answer: 'A sum, rounded' };
    const made: Made = { id: 'one', title: 'Cents\nand all', mainRoot: '/dev/shop', texts };
    expect((await find([made], 'shop and all')).hits[0]).toMatchObject({ text: 'Cents and all' });
    const [hit] = (await find([made], 'shop sum')).hits;
    expect(hit).toMatchObject({ in: 'answer', text: 'A sum, rounded', project: 'shop' });
  });

  it('comes with the title, the project and the time, for a session that is not in the list', async () => {
    const at = '2026-08-01T10:00:00.000Z';
    const places = { mainRoot: '/dev/shop', repoRoot: '/trees/cents', cwd: '/trees/cents/src' };
    const texts = { request: 'mango' };
    const { hits } = await find(
      [
        { id: 'one', at, title: 'Cents', ...places, texts },
        { id: 'two', at: '', ...places, mainRoot: null, texts },
        { id: 'three', at, cwd: '/tmp/', texts },
        { id: 'four', at, texts },
      ],
      'mango',
    );
    const hit = { in: 'request', text: 'mango' };
    expect(hits).toEqual([
      { id: 'one', ...hit, title: 'Cents', project: 'shop', root: '/dev/shop', last: at },
      { id: 'two', ...hit, project: 'cents', root: '/trees/cents' },
      { id: 'three', ...hit, project: '', root: '/tmp/', last: at },
      { id: 'four', ...hit, project: '', last: at },
    ]);
  });
});

describe('the id of a session', () => {
  const made: Made[] = ['77aa', '88bb'].map((id) => ({
    id: `claude-code:${id}`,
    providerSessionId: id,
    texts: { request: 'src:12' },
  }));

  it.each([
    ['77aa', '77aa'],
    ['claude-code:77aa', 'claude-code:77aa'],
    ['Claude-Code:7', 'claude-code:77aa'],
  ])('finds it, with the program in front or without: %s', async (typed, text) => {
    const { hits } = await find(made, typed);
    expect(hits).toMatchObject([{ id: 'claude-code:77aa', in: 'id', text }]);
  });

  it('is not meant by every word with such a sign', async () => {
    expect((await find(made, 'src:12')).hits).toMatchObject([{ in: 'request' }, { in: 'request' }]);
    expect((await find(made, 'code:77')).hits).toEqual([]);
  });

  const own = '1f404cad-ad12-4b7e-9db8-52c0ffee12ad';
  const usual: Made[] = [{ id: own, title: 'A button', texts: { request: 'mango' } }];

  it.each(['1f404cad', '4b7e', 'ad12-4b7e', 'EE12AD', 'ffee12ad button'])(
    'is found by a part of it: %s',
    async (typed) => {
      expect((await find(usual, typed)).hits).toHaveLength(1);
    },
  );

  it.each(['ad', '12', 'db', '404', 'cad', 'ad a button', 'mango 12'])(
    'is not meant by so few letters, which many ids hold by chance: %s',
    async (typed) => {
      expect(await find(usual, typed)).toMatchObject({ of: 1, hits: [] });
    },
  );
});

describe('the home folder', () => {
  const HOME = '/Users/mia';
  const ran = (id: string, cwd: string, texts: Texts, title?: string): Made => ({
    id,
    cwd,
    texts: { cwd, ...texts },
    ...(title ? { title } : {}),
  });
  const file = `${HOME}/dev/shop/src/total.ts`;
  const made: Made[] = [
    ran('shop', `${HOME}/dev/shop`, {
      file,
      command: `cd ${HOME}/dev/shop && pnpm test`,
      printed: `at ${file}:3`,
    }),
    ran('notes', `${HOME}/dev/notes`, {}, `Read ${HOME}/dev/notes/a.md`),
    ran('login', '/srv/auth', { request: 'Let a user log in as mia' }),
    ran('server', `${HOME}/ops`, { request: 'Look at /home/deploy/app' }),
    ran('home', HOME, {}, `Empty ${HOME}/old`),
    ran('elsewhere', '/srv/app', { answer: `See ${file} beside ${HOME}/` }),
    { ...ran('tree', '/tmp/one', {}), mainRoot: `${HOME}/dev/till` },
    { ...ran('link', '/tmp/two', {}), repoRoot: `${HOME}/dev/till` },
  ];
  const found = async (typed: string) => (await find(made, typed)).hits.map((hit) => hit.id);

  it.each([
    ['user', ['login', 'elsewhere']],
    ['users', ['elsewhere']],
    ['mia', ['home', 'login', 'elsewhere']],
    ['deploy', ['server']],
  ])('does not find each session that ran below it: %s', async (typed, ids) => {
    expect(await found(typed)).toEqual(ids);
  });

  it.each([
    [file, ['shop', 'elsewhere']],
    ['~/dev/shop/src/total.ts', ['shop', 'elsewhere']],
    ['~/', ['shop', 'notes', 'server', 'home', 'tree', 'link']],
    [`cd ${HOME}/dev/shop && pnpm test`, ['shop']],
    [`[total.ts](${file}:3)`, ['shop']],
    [`${HOME}/dev/`, ['shop', 'notes', 'tree', 'link', 'elsewhere']],
    [`${HOME}/dev/notes/a.md`, ['notes']],
    [`${HOME}/`, ['shop', 'notes', 'server', 'home', 'tree', 'link', 'elsewhere']],
    ['/home/deploy/app', ['server']],
    [`beside ${HOME}/`, ['elsewhere']],
  ])('is no hindrance when a path is typed in full: %s', async (typed, ids) => {
    expect(await found(typed)).toEqual(ids);
  });

  it('is no hindrance for any words of a text, wherever its session ran', async () => {
    const random = numbers(5);
    const one = (of: string[]): string => of[random(of.length)] ?? '';
    const homes = [HOME, `${HOME}2`, '/home/deploy', 'C:\\Users\\mia', '/srv'];
    const ends = ['/dev/shop', '/dev/shop/src/a.ts', '/a.ts:12', '', '/'];
    const said = [
      'look',
      '(see',
      'it)',
      '"now"',
      'user',
      '&&',
      'done.',
      'mia',
      '`ls`',
      '[x](',
      '*',
    ];
    for (let round = 0; round < 150; round += 1) {
      const parts = Array.from({ length: 8 }, () =>
        random(2) ? one(said) : `${one(homes)}${one(ends)}`,
      );
      const [cwd, text] = [`${one(homes)}/dev/shop`, parts.join(' ')];
      const session = ran('one', cwd, random(2) ? { request: text } : { command: `echo ${text}` });
      const from = random(parts.length);
      const typed = parts.slice(from, from + 1 + random(4)).join(' ');
      const { hits } = await find([ran('two', `${one(homes)}/dev/x`, {}), session], typed);
      const ids = hits.map((hit) => hit.id);
      expect(ids, `${typed} in ${text}, ran in ${cwd}`).toContain('one');
    }
  });

  it('is no hindrance for a phrase', async () => {
    const texts = { ...made[0]?.texts, request: 'In dev/shop: cd && pnpm test' };
    const typed = `cd ${HOME}/dev/shop && pnpm test`;
    for (const one of [typed, typed.replace(HOME, '~')])
      expect((await find([{ id: 'one', cwd: HOME, texts }], one)).hits).toMatchObject([
        { in: 'command', text: 'cd ~/dev/shop && pnpm test' },
      ]);
  });

  it('is shown in short', async () => {
    const texts = async (typed: string) =>
      (await find(made, typed)).hits.map((hit) => `${hit.in}: ${hit.text}`);
    expect(await texts('dev/shop')).toEqual([
      'project: ~/dev/shop',
      `answer: See ${file} beside ${HOME}/`,
    ]);
    expect((await texts('total.ts'))[0]).toBe('file: ~/dev/shop/src/total.ts');
    expect(await texts('read')).toEqual(['name: Read ~/dev/notes/a.md']);
    expect(await texts('deploy')).toEqual(['request: Look at /home/deploy/app']);
    expect((await texts('mia'))[0]).toBe('project: mia');
  });
});

describe('a title that an older Salidium stored', () => {
  const KEY = `sk-ant-api03-${'aB3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5dE7f'.repeat(2)}G9hJ1kL3mN5pAA`;
  const CUT = `${'Try the key '.repeat(5)}${KEY}`.slice(0, 79).concat('…');
  const made: Made[] = [
    { id: 'whole', title: `Use ${KEY} for it`, texts: { request: 'mango' } },
    { id: 'cut', title: CUT, texts: { request: 'mango' } },
  ];

  it.each([KEY, 'aB3dE5', 'mango aB3'])('is not found by a secret in it: %s', async (typed) => {
    expect(await find(made, typed)).toMatchObject({ of: 2, hits: [] });
  });

  it('shows no secret, and no beginning of one, wherever the hit is', async () => {
    for (const typed of ['mango', 'mango for', 'key', 'use for it']) {
      const { hits } = await find(made, typed);
      expect(hits.length, typed).toBeGreaterThan(0);
      expect(JSON.stringify(hits), typed).not.toContain('aB3');
    }
    const title = 'Use sk-ant-api03-[ANTHROPIC_KEY#1] for it';
    expect((await find(made, 'use for')).hits).toMatchObject([{ in: 'name', text: title, title }]);
    expect((await find(made, 'try key')).hits).toMatchObject([
      { in: 'name', text: `${'Try the key '.repeat(5).trim()}…` },
    ]);
  });
});

describe('the numbers of an answer', () => {
  const LONG = 'word '.repeat(500);

  it('tell apart what was searched, only in part, and not yet', async () => {
    const { store } = storeOf(
      [
        { id: 'found', texts: { request: 'mango' } },
        { id: 'found in a part', texts: { request: 'mango', command: LONG } },
        { id: 'found by name, not read yet', title: 'Mango' },
        { id: 'whole', texts: { request: 'apple' } },
        { id: 'in part', texts: { command: LONG } },
        { id: 'whole, with a long result', texts: { printed: LONG } },
        { id: 'at work', latestSeq: 10, texts: { request: 'apple' } },
        { id: 'not read yet' },
        { id: 'unreadable' },
        { id: 'without an entry', latestSeq: -1 },
        { id: 'without one too', latestSeq: -1 },
      ],
      ['unreadable'],
    );
    const found = await findSessions(store, 'mango');
    expect(found?.hits.map(({ id }) => id)).toEqual([
      'found by name, not read yet',
      'found',
      'found in a part',
    ]);
    expect({ ...found, hits: 3 }).toEqual({ word: 'mango', of: 10, hits: 3, part: 3, waiting: 1 });
  });

  it('count what is found and not listed', async () => {
    const made = Array.from({ length: 70 }, (_, i) => ({
      id: `s${i}`,
      texts: { request: 'mango' },
    }));
    const found = await find(made, 'mango');
    expect(found.hits.map(({ id }) => id)).toEqual(made.slice(0, 50).map(({ id }) => id));
    expect(found).toMatchObject({ of: 70, more: 20 });
    expect(found.next).toBeUndefined();
  });

  it('look at the words only when the names have not filled the answer', async () => {
    const made: Made[] = Array.from({ length: 120 }, (_, i) =>
      i % 2 ? { id: `s${i}`, title: 'Mango' } : { id: `s${i}`, texts: { request: 'mango' } },
    );
    const { store, reads } = storeOf(made);
    const first = await findSessions(store, 'mango');
    expect(first).toMatchObject({ of: 60, more: 10 });
    expect(reads).toEqual([]);
    const second = await findSessions(store, 'mango', { after: first?.next });
    expect(second).toMatchObject({ of: 60, more: 10 });
    expect(second?.hits[0]?.id).toBe('s0');
    expect(second?.next).toBeUndefined();
  });
});

type Keep = ReturnType<typeof storeOf>['keep'];
/** What happens to one of the sessions in the list. */
type Change = (one: Made, keep: Keep, list: Made[]) => void;
const toFront: Change = (one, _, list) => {
  one.at = '2027-01-01T00:00:00.000Z';
  list.unshift(...list.splice(list.indexOf(one), 1));
};
const away: Change = (one, _, list) => list.splice(list.indexOf(one), 1);

describe('an answer that goes on', () => {
  const at = (i: number) =>
    i > 580 ? '' : new Date(Date.UTC(2026, 7, 1) - (i >> 2)).toISOString();
  /** In the order of the list only where the time is the same. */
  const id = (i: number) => `s${i > 580 ? '' : 100 + (((i >> 2) * 37) % 151)}-${999 - i}`;
  /** Of each kind some, and four at a time have the same time. */
  const made: Made[] = Array.from({ length: 620 }, (_, i) => ({
    id: id(i),
    at: at(i),
    ...(i % 11 === 0 ? { title: 'Mango' } : {}),
    ...(i % 7 === 0 ? {} : { texts: { request: i % 3 ? 'mango' : 'apple' } }),
  }));

  it('looks at each session once, and its numbers add up', async () => {
    const { store, reads } = storeOf(made);
    const answers = await findAll(store, 'mango');
    const holds = made.filter(({ title, texts }) => title || texts?.request === 'mango').length;
    const waiting = made.filter(({ title, texts }) => !title && !texts).length;
    const ids = idsOf(answers);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length + sum(answers, ({ more }) => more)).toBe(holds);
    expect(sum(answers, ({ of }) => of) + waiting).toBe(made.length);
    expect(answers.map((found) => found.waiting)).toEqual(answers.map(() => waiting));
    expect(sum(answers, ({ part }) => part)).toBe(0);
    expect(Math.max(...answers.slice(1).map(({ of }) => of))).toBe(250);
    // Those that are shown were read once more.
    const shown = answers.flatMap(({ hits }) => hits.filter((hit) => hit.in === 'request'));
    const looked = made.length - waiting - Math.ceil(620 / 11);
    expect(reads.reduce((a, b) => a + b)).toBe(looked + shown.length);
  });

  it('goes on by its place when nobody remembers the answers before, as after a restart', async () => {
    const { store } = storeOf(made);
    const answers = await findAll(store, 'mango');
    expect(answers).toHaveLength(3);
    const said = (some: Found[]) => some.map((found) => ({ ...found, next: '' }));
    for (const [i, { next }] of answers.slice(0, -1).entries()) {
      const forgotten = next?.replace(/^[^!]*/, 'before') ?? '';
      // Also behind a session that is gone.
      const less = made.filter(({ id }) => !forgotten.endsWith(`!${id}`));
      expect(less).toHaveLength(made.length - (i > 0 ? 1 : 0));
      for (const list of [made, less]) {
        const others = await findAll(storeOf(list).store, 'mango', forgotten);
        expect(said(others)).toEqual(said(answers.slice(i + 1)));
      }
    }
  });

  it('counts none twice after a restart, also when only a newer one had been left', async () => {
    const list = Array.from({ length: 10 }, (_, i) => ({
      id: `s${i}`,
      texts: { request: 'mango' },
    }));
    const { store, keep } = storeOf(list);
    let times = 0;
    const changing = meanwhile(store, () => {
      times += 1;
      keep('s0', { request: `mango ${times}` });
    });
    const first = await findSessions(changing, 'mango');
    const second = await findSessions(changing, 'mango', { after: first?.next });
    expect([first?.of, second?.of]).toEqual([9, 0]);
    const forgotten = second?.next?.replace(/^[^!]*/, 'before');
    expect(forgotten).toBeDefined();
    expect(await findSessions(store, 'mango', { after: forgotten })).toMatchObject({ of: 0 });
  });

  it('is not mixed up with another search that has come as far', async () => {
    const list: Made[] = Array.from({ length: 300 }, (_, i) => ({
      id: `s${i}`,
      texts: { request: 'pear' },
      ...(i === 290 ? { title: 'Mango' } : {}),
    }));
    const { store } = storeOf(list);
    const first = await findSessions(store, 'mango');
    const other = await findSessions(store, 'apple');
    if (!first || !other) throw new Error('stopped');
    const answers = [first, ...(await findAll(store, 'mango', first.next))];
    const others = [other, ...(await findAll(store, 'apple', other.next))];
    expect([idsOf(answers), idsOf(others)]).toEqual([['s290'], []]);
    expect([answers, others].map((some) => sum(some, ({ of }) => of))).toEqual([300, 300]);
  });

  it.each<[string, number, Texts | undefined, Change]>([
    ['moved to the front', 280, { request: 'mango' }, toFront],
    ['was found and moved to the front', 3, { request: 'mango' }, toFront],
    ['got its words', 3, undefined, ({ id }, keep) => keep(id, { request: 'mango' })],
    ['got its name', 280, { request: 'apple' }, (one) => Object.assign(one, { title: 'Mango' })],
  ])('finds a session once that %s before the next question', async (_, i, texts, change) => {
    const list: Made[] = Array.from({ length: 300 }, (_, i) => ({
      id: `s${i}`,
      texts: { request: 'apple' },
    }));
    const one: Made = { id: 'it', ...(texts ? { texts } : {}) };
    list[i] = one;
    const { store, keep } = storeOf(list);
    const first = await findSessions(store, 'mango');
    if (!first?.next) throw new Error('no next question');
    change(one, keep, list);
    const answers = [first, ...(await findAll(store, 'mango', first.next))];
    expect(idsOf(answers)).toEqual(['it']);
    expect(sum(answers, ({ of }) => of)).toBe(300);
    expect(answers.at(-1)?.waiting).toBe(0);
  });

  it('begins anew when nobody knows where', async () => {
    const { store } = storeOf(made);
    const unknown = await findSessions(store, 'apple', { after: 'somewhere' });
    const first = await findSessions(store, 'apple', { after: '' });
    expect(unknown?.hits).toEqual(first?.hits);
    expect(first?.hits).toHaveLength(50);
  });
});

describe('a session that changes while an answer is made', () => {
  it.each<[string, string, Change, [hits: number, of: number, waiting: number]]>([
    ['is deleted', 'Old secret', away, [10, 10, 0]],
    [
      'is cleaned, and its words wait to be made again',
      'Old secret',
      (one, keep) => {
        one.title = 'Old';
        keep(one.id);
      },
      [10, 10, 2],
    ],
    [
      'is cleaned, and its words are made again at once',
      'Old secret',
      (one, keep) => {
        one.title = 'Old';
        keep(one.id, { request: 'mango' });
      },
      [12, 12, 0],
    ],
    ['gets other words', 'Old', ({ id }, keep) => keep(id, { request: 'apple' }), [10, 12, 0]],
    ['loses its words', 'Old', ({ id }, keep) => keep(id), [10, 10, 2]],
  ])('comes out only as it is then: one that %s', async (_, title, change, numbers) => {
    for (const typed of ['mango', 'old secret']) {
      const list: Made[] = Array.from({ length: 12 }, (_, i) => ({
        id: `s${i}`,
        texts: { request: 'mango' },
      }));
      // One of them is read before the change, and one behind it.
      const two = [1, 9].map((i) => {
        const one: Made = { id: `s${i}`, title, texts: { request: 'mango secret' } };
        list[i] = one;
        return one;
      });
      const { store, keep } = storeOf(list);
      const changing = meanwhile(store, (read) => {
        if (read === 1) for (const one of two) change(one, keep, list);
      });
      const answers = await findAll(changing, typed);
      expect(JSON.stringify(answers.map(({ hits }) => hits)), typed).not.toContain('secret');
      if (typed === 'mango')
        expect([
          idsOf(answers).length,
          sum(answers, ({ of }) => of),
          answers.at(-1)?.waiting,
        ]).toEqual(numbers);
    }
  });

  it.each<[string, Partial<Made>, string]>([
    ['title', { title: 'Mango' }, 'name'],
    ['main folder', { mainRoot: '/dev/mango' }, 'project'],
    ['top folder', { repoRoot: '/dev/mango' }, 'project'],
    ['folder', { cwd: '/dev/mango' }, 'project'],
  ])('is found by a name that it gets meanwhile, its %s', async (_, name, part) => {
    const list: Made[] = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      texts: { request: 'apple' },
    }));
    const { store } = storeOf(list);
    const changing = meanwhile(store, () => Object.assign(list[1] ?? {}, name));
    const found = await findSessions(changing, 'mango');
    expect(found).toMatchObject({ of: 12, hits: [{ id: 's1', in: part }] });
    expect(found?.next).toBeUndefined();
  });

  it('is not found any more when it loses the name that held one of the words', async () => {
    const list: Made[] = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      title: 'Old',
      texts: { request: 'mango' },
    }));
    const { store } = storeOf(list);
    const changing = meanwhile(store, () => Object.assign(list[1] ?? {}, { title: 'New' }));
    const answers = await findAll(changing, 'old mango');
    expect(idsOf(answers)).toEqual(list.map(({ id }) => id).filter((id) => id !== 's1'));
    expect(sum(answers, ({ of }) => of)).toBe(12);
  });

  it('is told as it is, whatever happens to many of them', async () => {
    const random = numbers(3);
    for (let round = 0; round < 30; round += 1) {
      const list: Made[] = Array.from({ length: 400 }, (_, i) => ({
        id: `s${i}`,
        at: new Date(Date.UTC(2026, 7, 1) - i * 1000).toISOString(),
        title: random(40) ? 'Apple' : 'Mango',
        ...(random(8) ? { texts: { request: random(15) ? 'apple' : 'mango' } } : {}),
      }));
      const { store, keep } = storeOf(list);
      const held = list.filter((one) => one.title === 'Mango' || one.texts?.request === 'mango');
      const changed = new Set<string>();
      const happens = (): void => {
        const one = list[random(list.length)];
        if (!one || random(3)) return;
        const what = random(6);
        if (what > 0) changed.add(one.id);
        if (what === 0) toFront(one, keep, list);
        else if (what === 1) away(one, keep, list);
        else if (what === 2) one.title = random(2) ? 'Mango' : 'Pear';
        else if (what === 3) keep(one.id);
        else keep(one.id, { request: random(2) ? 'mango' : 'apple' });
      };
      const answers: Found[] = [];
      let after: string | undefined;
      do {
        const found = await findSessions(meanwhile(store, happens), 'mango', { after });
        if (!found) throw new Error('stopped');
        for (const hit of found.hits) {
          const one = list.find(({ id }) => id === hit.id);
          expect(one?.title).toBe(hit.title);
          const stands = hit.in === 'name' ? one?.title : store.words([hit.id])[0]?.words;
          expect(stands).toMatch(/mango/i);
        }
        answers.push(found);
        happens();
        after = found.next;
      } while (after !== undefined && answers.length < 100);
      expect(after).toBeUndefined();
      const ids = idsOf(answers);
      expect(new Set(ids).size).toBe(ids.length);
      expect(sum(answers, ({ more }) => more)).toBe(0);
      const unchanged = held.flatMap(({ id }) => (changed.has(id) ? [] : id));
      expect(ids).toEqual(expect.arrayContaining(unchanged));
      const told = sum(answers, ({ of }) => of) + (answers.at(-1)?.waiting ?? 0);
      expect(told).toBeGreaterThanOrEqual(list.length);
      expect(told).toBeLessThanOrEqual(400);
    }
  });
});

describe('a search that is no longer wanted', () => {
  const made = Array.from({ length: 200 }, (_, i) => ({
    id: `s${i}`,
    texts: { request: 'apple' },
  }));

  it('stops, and lets other work go first', async () => {
    const { store, reads } = storeOf(made);
    const stop = new AbortController();
    const search = findSessions(store, 'mango', { signal: stop.signal });
    let turns = 0;
    const work = (): void => {
      turns += 1;
      if (reads.length < 3) setImmediate(work);
      else stop.abort();
    };
    setImmediate(work);
    expect(await search).toBeUndefined();
    expect(turns).toBeGreaterThanOrEqual(3);
    expect(reads.length).toBeLessThanOrEqual(4);
    expect(Math.max(...reads)).toBeLessThanOrEqual(5);
  });

  it('reads nothing when it was stopped before, also when the names hold the word', async () => {
    const { store, reads } = storeOf(made.map((one) => ({ ...one, title: 'Mango' })));
    const sessions = vi.spyOn(store, 'sessions');
    expect(await findSessions(store, 'mango', { signal: AbortSignal.abort() })).toBeUndefined();
    expect(sessions).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  });

  it.each([1, 200 / 5])('gives no answer when it is stopped after %i readings', async (last) => {
    const stop = new AbortController();
    const store = meanwhile(storeOf(made).store, (read) => {
      if (read === last) stop.abort();
    });
    expect(await findSessions(store, 'apple', { signal: stop.signal })).toBeUndefined();
  });

  it('lets other work have its turn also while it compares the names of many', async () => {
    const { store } = storeOf(Array.from({ length: 3_000 }, (_, i) => ({ id: `s${i}` })));
    let [turns, isOver] = [0, false];
    const work = (): void => {
      turns += 1;
      if (!isOver) setImmediate(work);
    };
    setImmediate(work);
    expect(await findSessions(store, 'mango')).toMatchObject({ waiting: 3_000 });
    isOver = true;
    expect(turns).toBeGreaterThanOrEqual(3_000 / 500);
  });
});

describe('the store that is searched', () => {
  let dir: string;
  let store: SqliteStore;
  let registry: SessionRegistry;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'salidium-find-'));
    store = new SqliteStore(join(dir, 'test.db'));
    registry = new SessionRegistry(store);
  });
  afterEach(() => {
    registry.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const counts = { turns: 1, toolCalls: 0, filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
  function add(id: string, over: Partial<SessionSummary> = {}, texts?: Texts): void {
    const state = texts && stateOf(texts);
    store.upsertSession({
      id: `claude-code:${id}`,
      provider: 'claude-code',
      providerSessionId: id,
      cwd: '/dev/shop',
      status: 'ended',
      startedAt: '2026-08-01T00:00:00.000Z',
      latestSeq: state?.latestSeq ?? 3,
      counts: { ...counts, reviewOpen: 0, remaining: 0 },
      ...over,
    } as SessionSummary);
    if (state) store.pages.writeWords(`claude-code:${id}`, sessionWords(state));
  }
  const ids = (found: Found | undefined) => found?.hits.map((hit) => hit.id.slice(12));

  it('gives the sessions of the person, the newest first, with their places and their words', async () => {
    const [root, mainRoot] = ['/trees/cents', '/dev/mango'];
    add('old', { lastEventAt: '2026-08-02T00:00:00.000Z' }, { request: 'A mango' });
    add('new', { lastEventAt: '2026-08-04T00:00:00.000Z' }, { answer: 'Grüße 👩‍💻, mango' });
    const worktree = { root, mainRoot, name: 'cents' };
    add('tree', { cwd: `${root}/src`, repoRoot: root, worktree, latestSeq: -1 });
    add('own', { internal: true, title: 'Mango' });
    add('later');
    const searched = registry.toSearch();
    expect(searched.sessions()).toMatchObject([
      { id: 'claude-code:new', at: '2026-08-04T00:00:00.000Z', mainRoot: null },
      { id: 'claude-code:old', at: '2026-08-02T00:00:00.000Z', cwd: '/dev/shop' },
      { id: 'claude-code:tree', latestSeq: -1, mainRoot, repoRoot: root, cwd: `${root}/src` },
      { id: 'claude-code:later', latestSeq: 3, title: null },
    ]);
    const [, old] = searched.sessions();
    expect(searched.sessions(['claude-code:old', 'claude-code:own', 'nobody'])).toEqual([old]);
    expect(searched.sessions([])).toEqual([]);
    expect(searched.withWords()).toEqual(new Set(['claude-code:new', 'claude-code:old']));
    const found = await findSessions(searched, 'mango');
    expect(ids(found)).toEqual(['tree', 'new', 'old']);
    expect(found?.hits[1]?.text).toBe('Grüße 👩‍💻, mango');
    expect(found).toMatchObject({ of: 3, waiting: 1 });
    registry.setUnreadable('claude-code:later');
    expect(await findSessions(searched, 'mango')).toMatchObject({ of: 4, part: 1, waiting: 0 });
  });

  it('gives nothing more of a session that is deleted while the search goes on', async () => {
    for (let i = 0; i < 6; i += 1) add(`later${i}`, {}, { request: 'mango' });
    const early = { startedAt: '2026-07-01T00:00:00.000Z' };
    add('gone', { ...early, title: 'Private mango' }, { request: 'mango' });
    add('gone too', early, { request: 'the mango plan' });
    const searched = registry.toSearch();
    const gone = ['gone', 'gone too'].map((id) => `claude-code:${id}`);
    const changing = meanwhile(searched, (read) => {
      if (read === 1) for (const id of gone) store.forgetSession(id);
    });
    const answers = await findAll(changing, 'mango');
    // Their words are erased later, and nobody gets them until then.
    expect(gone.map((id) => store.pages.words(id)?.seq)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    expect(searched.words(gone)).toEqual([]);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ of: 6, part: 0, waiting: 0 });
    expect(new Set(ids(answers[0]))).toEqual(
      new Set(Array.from({ length: 6 }, (_, i) => `later${i}`)),
    );
  });

  it('finds nothing of a session whose words were dropped or that was deleted', async () => {
    add('cleaned', {}, { request: 'mango' });
    add('deleted', {}, { request: 'mango' });
    const searched = registry.toSearch();
    expect(ids(await findSessions(searched, 'mango'))).toEqual(['deleted', 'cleaned']);
    store.pages.dropDerived('claude-code:cleaned');
    store.forgetSession('claude-code:deleted');
    expect(await findSessions(searched, 'mango')).toMatchObject({ hits: [], of: 0, waiting: 1 });
  });

  it('finds the names in a store that has no table for words', async () => {
    add('named', { title: 'Mango' });
    add('other');
    const db = new DatabaseSync(join(dir, 'test.db'));
    db.exec('DROP TABLE session_words');
    db.close();
    const found = await findSessions(registry.toSearch(), 'mango');
    expect(ids(found)).toEqual(['named']);
    expect(found).toMatchObject({ of: 1, waiting: 1 });
  });

  it('reads along an index and sorts nothing', () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    const own = new SqliteStore(join(dir, 'test.db'));
    const searched = new SessionRegistry(own).toSearch();
    searched.withWords();
    searched.words([]);
    const read = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    own.close();
    const db = new DatabaseSync(join(dir, 'test.db'));
    const planOf = (...parts: string[]) => {
      const sql = read.find((one) => parts.every((part) => one.includes(part)));
      const rows = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(sql?.includes('?') ? ['[]'] : []));
      return rows.map((row) => String(row.detail));
    };
    const plans = [
      planOf('AS providerSessionId', 'ORDER BY activity_at'),
      planOf('AS providerSessionId', 'json_each(?)'),
      planOf('SELECT session_id AS id FROM session_words'),
      planOf('words FROM session_words', 'json_each(?)'),
    ];
    db.close();
    const [all, some, withWords, words] = plans.map((steps) => steps.join('\n'));
    expect(all).toMatch(/^SEARCH sessions USING INDEX sessions_internal_activity/);
    expect(some).toMatch(/^SEARCH sessions USING INDEX sqlite_autoindex_sessions_1/);
    expect(withWords).toMatch(/^SCAN session_words USING COVERING INDEX/);
    expect(words).toMatch(/^SEARCH session_words USING INDEX/);
    expect(plans.flat().filter((step) => /TEMP B-TREE/.test(step))).toEqual([]);
  });
});
