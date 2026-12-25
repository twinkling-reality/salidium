import type { DatabaseSync } from 'node:sqlite';
import { basename, createRedactor } from '@salidium/core';
import type { Found } from '@salidium/protocol';
import { PageTables, type StoredWords } from '../storage/pageTables.ts';
import {
  bare,
  cleanCut,
  cutAt,
  isOnlyAPart,
  letterAt,
  onOneLine,
  piecesOf,
  shownAnswer,
  withHidden,
} from './sessionWords.ts';

/** So many sessions one answer looks into, besides comparing the names of all. */
const MOST_SESSIONS = 250;
const MOST_HITS = 50;
/** So many are looked into before other work has its turn, as the hooks of an agent that is at work. */
const AT_ONCE = 5;
/** Of so many the names are compared before that. */
const NAMES_AT_ONCE = 500;
/** A longer text is looked for by its beginning, and the answer names no more than that. */
const MOST_TYPED = 200;
/** About so many letters of a text are shown before a hit, and from its beginning on. */
const BEFORE = 40;
const AFTER = 100;
/** So many letters of a text are compared at once when a hit is looked up in it. */
const STRETCH = 1_000;

/** A session as the search knows it before it reads its words. */
export interface SearchedSession {
  id: string;
  /** The id that its own program knows it by. */
  providerSessionId: string;
  title: string | null;
  /** The main folder of a worktree, the top of its repository, and the folder in which it runs. */
  mainRoot: string | null;
  repoRoot: string | null;
  cwd: string | null;
  /** When it held something new for the last time, or an empty text. The list stands in this order. */
  at: string;
  /** The number of its last entry, and -1 before the first one. */
  latestSeq: number;
}

/** What the search asks for. */
export interface SearchedStore {
  /** All sessions of the person, the newest first. */
  sessions(): SearchedSession[];
  /** The ids of those whose words are kept. */
  withWords(): ReadonlySet<string>;
  /** The kept words of some sessions. One that has none is not among them. */
  words(ids: readonly string[]): Array<StoredWords & { id: string }>;
  /** Whether the record of a session could not be read. Then its words will never come. */
  isUnreadable(id: string): boolean;
}

/*
 * Proposed for the store, which reads names only with the whole summaries, and words of one session
 * at a time. The first statement is for sqliteStore.ts, the other two are for pageTables.ts.
 */
export const ALL_SESSIONS = `
SELECT id, provider_session_id AS providerSessionId, title,
       json_extract(summary_json, '$.worktree.mainRoot') AS mainRoot, repo_root AS repoRoot, cwd,
       activity_at AS at, latest_seq AS latestSeq
  FROM sessions
 WHERE internal = 0
 ORDER BY activity_at DESC, id DESC`;
export const SESSIONS_WITH_WORDS = 'SELECT session_id AS id FROM session_words';
export const WORDS_OF_SESSIONS = `
SELECT session_id AS id, seq, words FROM session_words
 WHERE session_id IN (SELECT value FROM json_each(?))`;

export function storeToSearch(
  db: DatabaseSync,
  isUnreadable: SearchedStore['isUnreadable'] = () => false,
): SearchedStore {
  const pages = new PageTables(db);
  // A store can lack the table, see `PageTables`. Then names are found.
  const kept = (sql: string, ...values: string[]): unknown[] =>
    pages.has('session_words') ? db.prepare(sql).all(...values) : [];
  return {
    sessions: () => db.prepare(ALL_SESSIONS).all() as unknown as SearchedSession[],
    withWords: () =>
      new Set((kept(SESSIONS_WITH_WORDS) as Array<{ id: string }>).map(({ id }) => id)),
    words: (ids) =>
      kept(WORDS_OF_SESSIONS, JSON.stringify(ids)) as Array<StoredWords & { id: string }>,
    isUnreadable,
  };
}

/**
 * The accents of Latin, Greek and Cyrillic letters, the points of Hebrew, the vowel signs of Arabic
 * with its hamza and the line that makes a word longer, and signs that nobody sees.
 */
const UNTYPED =
  /[\u0300-\u036f\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u0640\u064b-\u065f\u0670\p{Default_Ignorable_Code_Point}]/gu;
/**
 * Hyphens, dashes and quotation marks as they are printed. A keyboard has one sign for each kind, and
 * some people type an accent for the apostrophe, as in "it´s".
 */
const PRINTED =
  /[\u05be\u2010-\u2015\u2212]|([\u00b4\u05f3\u2018-\u201b])|([\u05f4\u201c-\u201f])/g;
/** Letters of which no accent can be taken off. */
const OWN = { ł: 'l', ø: 'o', đ: 'd', ð: 'd', ħ: 'h', ŧ: 't', þ: 'th', æ: 'ae', œ: 'oe' } as const;
const OWN_LETTERS = new RegExp(`[${Object.keys(OWN).join('')}]`, 'g');

/**
 * A text as it is compared. A person types "uber" and means "Über": the keyboard may lack the letter,
 * and a session too many is passed over while one that is missing is given up. So capitals, accents
 * and the form of a letter do not count: "strasse" finds "Straße" and "lodz" finds "Łódź". Nor do the
 * signs that people leave out when they write Hebrew or Arabic: "احمد" finds "أَحْمَد".
 *
 * The marks of other scripts make another letter: か does not find が, and 사 does not find 산.
 */
const fold = (text: string): string =>
  /[\u0080-\uffff]/.test(text)
    ? text
        .replace(PRINTED, (_, single, double) => (single ? "'" : double ? '"' : '-'))
        // First small and then capital: only so ß, its capital letter and ss become the same.
        .toLowerCase()
        .normalize('NFKD')
        .replace(UNTYPED, '')
        .replace(OWN_LETTERS, (letter) => OWN[letter as keyof typeof OWN])
        .toUpperCase()
        // Whole letters again, or 사 would be the beginning of 산.
        .normalize('NFC')
    : text.toUpperCase();

/**
 * The page and a terminal write a folder in short: ~/dev, …/shop, ./src. The whole path is recorded.
 * The page also puts … where it left out what stands before.
 */
const SHORT = /^(?:…\/?|[~.]\/)(?=.)/;

/** A word that was typed, as it is compared. */
interface Typed {
  /** As it is looked for, without the signs of the sentence around it. */
  word: string;
  /** With them, as it stands where the whole phrase is. */
  whole: string;
}

const wordsIn = (typed: string): Typed[] =>
  typed.split(' ').flatMap((one) => {
    const word = fold(bare(one).replace(SHORT, '')).trim();
    return word ? { word, whole: fold(one.replace(SHORT, '')).trim() } : [];
  });

/**
 * The words that were typed. All of them have to stand in a session, in any order and in any part, as
 * a project and something about it. Each is looked for also inside a longer one, and may be a single
 * letter: in Chinese that is often a whole word.
 *
 * A text can be copied from where an agent wrote it, with marks that the page does not show and that
 * are not kept. Then its words without them count as well.
 */
function waysToRead(line: string): Typed[][] {
  const read = (text: string) => wordsIn(text.slice(0, letterAt(text, MOST_TYPED).index));
  // A mark that is opened in the first letters can be closed behind them.
  const shown = shownAnswer(withHidden(line.slice(0, 2 * MOST_TYPED)));
  const without = onOneLine(shown.join(' '));
  const ways = without === line ? [read(line)] : [read(line), read(without).filter(isWord)];
  return ways.filter((words) => words.length > 0);
}
/** Some marks stand alone, in front of a line or between two cells of a table. */
const isWord = ({ whole }: Typed): boolean => !/^[-*+|>#☐☑]+$/.test(whole);

interface Place {
  in: Found['hits'][number]['in'];
  text: string;
}

/**
 * A session with its title as the rules for secrets of today leave it. An older Salidium, which knew
 * fewer of them, can have stored it, and the cleaning of the history comes to it only by and by.
 */
const withCleanTitle = (session: SearchedSession): SearchedSession => ({
  ...session,
  title: session.title && cleanCut(session.title, (title) => createRedactor().redact(title).text),
});

/** The names of a session. `whole`: its id with the program in front was typed, at least its beginning. */
function* namesOf(session: SearchedSession, whole: boolean): Generator<Place> {
  if (session.title) yield { in: 'name', text: onOneLine(session.title) };
  for (const folder of [session.mainRoot, session.repoRoot, session.cwd])
    if (folder) yield { in: 'project', text: onOneLine(folder) };
  // The program alone is no name: it begins the id of each of its sessions.
  yield { in: 'id', text: whole ? session.id : session.providerSessionId };
}

const shownOf = ({ title, mainRoot, repoRoot, cwd, at }: SearchedSession) => ({
  ...(title ? { title } : {}),
  project: basename(mainRoot ?? repoRoot ?? cwd ?? ''),
  ...(at ? { last: at } : {}),
});

/**
 * Where most of the words stand close together, at best all in one phrase, and the text around them.
 * Of places that hold the same number the first one counts.
 */
function bestOf(places: Iterable<Place>, typed: readonly Typed[]): Place | undefined {
  const phrase = typed.map(({ whole }) => whole).join(' ');
  const words = typed.map(({ word }) => word);
  // Looked at in stretches of twice this length, so that each word is whole in one of them.
  const step = Math.max(AFTER / 2, ...words.map((word) => word.length));
  let best: { place: Place; at: number; length: number } | undefined;
  let most = 0;
  for (const place of places) {
    const folded = fold(place.text);
    const whole = folded.indexOf(phrase);
    if (whole >= 0) {
      best = { place, at: whole, length: phrase.length };
      break;
    }
    for (let from = 0; from < folded.length && most < words.length; from += step) {
      const near = folded.slice(from, from + 2 * step);
      const here = words.filter((word) => near.includes(word));
      if (here.length <= most) continue;
      most = here.length;
      const first = here.reduce((a, b) => (near.indexOf(b) < near.indexOf(a) ? b : a));
      best = { place, at: from + near.indexOf(first), length: first.length };
    }
  }
  return best && { ...best.place, text: around(best.place.text, best.at, best.length) };
}

/** The letter of a text that became this sign of the compared text, which can be longer or shorter. */
function letterOf(text: string, sign: number): { index: number; end: number } {
  // First the stretch that holds it, so that a long text is not compared anew at each step.
  let [begin, left] = [0, sign];
  for (let end = begin; ; begin = end) {
    end = letterAt(text, begin + STRETCH).index;
    const { length } = fold(text.slice(begin, end));
    if (end >= text.length || length > left) break;
    left -= length;
  }
  let [from, to] = [begin, Math.min(begin + STRETCH, text.length) - 1];
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    // Half of a pair would count as a sign, also where the whole pair is one that nobody sees.
    const before = text.slice(begin, middle + 1).replace(/[\ud800-\udbff]$/, '');
    if (fold(before).length > left) to = middle;
    else from = middle + 1;
  }
  return letterAt(text, from);
}

/** The text around a hit, which is always inside as a whole. It begins and ends between two words. */
function around(text: string, at: number, length: number): string {
  const start = letterOf(text, at).index;
  const { end } = letterOf(text, at + length - 1);
  const from = start > BEFORE ? cutAt(text, start - BEFORE) : 0;
  const to = Math.max(end, cutAt(text, start + AFTER));
  return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
}

/**
 * The place of a session in the list, as `next` names it. The sign between comes before each sign of a
 * time, so the places have the order of the list, also where two sessions have the same time.
 */
const placeOf = ({ at, id }: SearchedSession): string => `${at}!${id}`;
/** The place before the newest one. */
const BEFORE_ALL = '~';

/** Lets other work have its turn. True when nobody wants the search any more after that. */
async function isStoppedMeanwhile(signal: AbortSignal | undefined): Promise<boolean> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return signal?.aborted ?? false;
}

/**
 * Looks for what was typed in all sessions. The first answer compares the names of all of them, which
 * works also before any words are kept. Each answer then looks into the words of the next 250.
 *
 * Each session counts in one answer only, so `of`, `more` and `part` of all answers add up. `waiting`
 * is the number for all sessions in each of them. Undefined: the search was stopped.
 */
export async function findSessions(
  store: SearchedStore,
  typed: string,
  { after, signal }: { after?: string; signal?: AbortSignal } = {},
): Promise<Found | undefined> {
  if (signal?.aborted) return undefined;
  const line = onOneLine(typed);
  const word = line.slice(0, letterAt(line, MOST_TYPED).index);
  const ways = waysToRead(line);
  const found: Found = { word, of: 0, hits: [], part: 0, waiting: 0 };
  if (ways.length === 0) return found;
  const count = (session: SearchedSession, place: () => Place | undefined): void => {
    const best = found.hits.length < MOST_HITS ? place() : undefined;
    if (best) found.hits.push({ id: session.id, ...best, ...shownOf(withCleanTitle(session)) });
    else found.more = (found.more ?? 0) + 1;
  };
  const ids = ways.flat().filter(({ word }) => /:./.test(word));
  const namesIn = (session: SearchedSession): Generator<Place> =>
    namesOf(
      session,
      ids.some(({ word }) => fold(session.id).startsWith(word)),
    );
  /** What the names of a session do not hold, for each way. */
  const missingIn = (session: SearchedSession): Typed[][] => {
    const names = fold(Array.from(namesIn(session), ({ text }) => text).join('\n'));
    return ways.map((words) => words.filter(({ word }) => !names.includes(word)));
  };

  const withWords = store.withWords();
  const isWaiting = ({ id, latestSeq }: SearchedSession): boolean =>
    latestSeq >= 0 && !withWords.has(id) && !store.isUnreadable(id);
  /** What is not found by its names, with the words that these do not hold, for each way. */
  const rest: Array<{ session: SearchedSession; missing: Typed[][] }> = [];
  for (const [i, one] of store.sessions().entries()) {
    if (i % NAMES_AT_ONCE === 0 && (await isStoppedMeanwhile(signal))) return undefined;
    let [session, missing] = [one, missingIn(one)];
    // Only now, because the rules take their time and few of all sessions hold a word in their names.
    if (missing.some((words, way) => words.length < (ways[way]?.length ?? 0))) {
      session = withCleanTitle(one);
      missing = missingIn(session);
    }
    const named = ways[missing.findIndex((words) => words.length === 0)];
    if (named) {
      if (after) continue;
      found.of += 1;
      count(session, () => bestOf(namesIn(session), named));
    } else if (isWaiting(session)) {
      found.waiting += 1;
    } else if (placeOf(session) < (after || BEFORE_ALL)) {
      rest.push({ session, missing });
    }
  }

  // Names alone can fill an answer. Then the words begin in the next one, or their newest hits would
  // only be counted while older ones are listed.
  const now = found.hits.length < MOST_HITS ? rest.slice(0, MOST_SESSIONS) : [];
  for (let i = 0; i < now.length; i += AT_ONCE) {
    if (await isStoppedMeanwhile(signal)) return undefined;
    const some = now.slice(i, i + AT_ONCE);
    const read = store.words(some.map(({ session }) => session.id));
    const kept = new Map(read.map((one) => [one.id, one] as const));
    for (const { session, missing } of some) {
      const { words: text = '', seq = -1 } = kept.get(session.id) ?? {};
      const folded = fold(text);
      const held = missing.find((words) => words.every(({ word }) => folded.includes(word)));
      found.of += 1;
      if (held) count(session, () => bestOf(piecesOf(text), held));
      // Entries that came after its words were made are not searched yet either.
      else if (isOnlyAPart(text) || seq < session.latestSeq) found.part += 1;
    }
  }
  if (await isStoppedMeanwhile(signal)) return undefined;
  const last = now.at(-1)?.session;
  if (now.length < rest.length) found.next = last ? placeOf(last) : BEFORE_ALL;
  return found;
}
