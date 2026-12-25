import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { basename, createRedactor } from '@salidium/core';
import type { Found } from '@salidium/protocol';
import { PageTables, type StoredWords } from '../storage/pageTables.ts';
import {
  bare,
  cleanCut,
  cutAt,
  homeOf,
  isOnlyAPart,
  letterAt,
  onOneLine,
  piecesOf,
  shortHome,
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
/** An id is not looked for by less. Two of its letters, as "db" and "12", stand in every tenth one. */
const SHORTEST_OF_ID = 4;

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
  /** All sessions of the person, the newest first, or those of them that have one of these ids. */
  sessions(ids?: readonly string[]): SearchedSession[];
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
 WHERE internal = 0 AND (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))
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
    sessions: (ids) =>
      db
        .prepare(ALL_SESSIONS)
        .all(ids ? JSON.stringify(ids) : null) as unknown as SearchedSession[],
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
 * The page and a terminal write a folder in short: ~/dev, …/shop, ./src. What is kept can hold more of
 * the path. The page also puts … where it left out what stands before.
 */
const SHORT = /^(?:…\/?|[~.]\/)(?=.)/;
const LEFT_OUT = /^…\/?(?=.)/;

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
    return word ? { word, whole: fold(one.replace(LEFT_OUT, '')).trim() } : [];
  });

/**
 * The words that were typed. All of them have to stand in a session, in any order and in any part, as
 * a project and something about it. Each is looked for also inside a longer one, and may be a single
 * letter: in Chinese that is often a whole word.
 *
 * A text can be copied from where an agent wrote it, with marks that the page does not show and that
 * are not kept. Then its words without them count as well. So do those with one of these home folders
 * in short, as it is kept of the sessions that ran below it.
 */
function waysToRead(line: string, homes: readonly string[] = []): Typed[][] {
  const read = (text: string): Typed[][] => {
    const typed = text.slice(0, letterAt(text, MOST_TYPED).index);
    const short = homes.reduce(shortHome, typed);
    return (short === typed ? [typed] : [short, typed]).map(wordsIn);
  };
  // A mark that is opened in the first letters can be closed behind them.
  const shown = shownAnswer(withHidden(line.slice(0, 2 * MOST_TYPED)));
  const without = onOneLine(shown.join(' '));
  const ways = read(line);
  if (without !== line) ways.push(...read(without).map((words) => words.filter(isWord)));
  return ways.filter((words) => words.length > 0);
}
/** Some marks stand alone, in front of a line or between two cells of a table. */
const isWord = ({ whole }: Typed): boolean => !/^[-*+|>#☐☑]+$/.test(whole);

interface Place {
  in: Found['hits'][number]['in'];
  text: string;
}

const homeOfSession = ({ cwd, repoRoot, mainRoot }: SearchedSession): string | undefined =>
  homeOf(cwd, repoRoot, mainRoot);

/**
 * A title as the rules for secrets of today leave it. An older Salidium, which knew fewer of them, can
 * have stored it, and the cleaning of the history comes to it only by and by.
 */
const cleanTitle = (title: string): string =>
  cleanCut(title, (text) => createRedactor().redact(text).text);

/** The names in which a typed word can stand. */
function* namesOf(session: SearchedSession, ways: Typed[][]): Generator<Place> {
  const { id, providerSessionId, title, mainRoot, repoRoot, cwd } = session;
  const typed = ways.flat();
  const home = homeOfSession(session);
  const name = fold(onOneLine(shortHome(title ?? '', home)));
  // Only a title that holds one is cleaned, because the rules take their time.
  if (title && typed.some(({ word }) => name.includes(word)))
    yield { in: 'name', text: onOneLine(shortHome(cleanTitle(title), home)) };
  // The home folder itself is a project with a name, as any other.
  for (const folder of [mainRoot, repoRoot, cwd])
    if (folder)
      yield {
        in: 'project',
        text: onOneLine(folder === home ? basename(folder) : shortHome(folder, home)),
      };
  // With the program in front only when more than that was typed: it begins the id of each of its
  // sessions.
  const isWhole = typed.some(({ word }) => /:./.test(word) && fold(id).startsWith(word));
  const own = fold(providerSessionId);
  if (isWhole) yield { in: 'id', text: id };
  else if (typed.some(({ word }) => word.length >= SHORTEST_OF_ID && own.includes(word)))
    yield { in: 'id', text: providerSessionId };
}

/** A session beside what was typed. */
interface Compared {
  session: SearchedSession;
  /** The words that its names do not hold, for each way to read what was typed. */
  missing: Typed[][];
  /** The way of which they hold every word. */
  named: Typed[] | undefined;
}

function compare(session: SearchedSession, ways: Typed[][]): Compared {
  const names = Array.from(namesOf(session, ways), ({ text }) => fold(text));
  const isMissing = ({ word }: Typed) => !names.some((name) => name.includes(word));
  const missing = ways.map((words) => words.filter(isMissing));
  return { session, missing, named: ways[missing.findIndex((words) => words.length === 0)] };
}

const hasSameNames = (one: SearchedSession, other: SearchedSession): boolean =>
  (['title', 'mainRoot', 'repoRoot', 'cwd'] as const).every((name) => one[name] === other[name]);

const shownOf = ({ title, mainRoot, repoRoot, cwd, at }: SearchedSession) => ({
  ...(title ? { title: cleanTitle(title) } : {}),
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

/** Lets other work have its turn. True when nobody wants the search any more after that. */
async function isStoppedMeanwhile(signal: AbortSignal | undefined): Promise<boolean> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return signal?.aborted ?? false;
}

/** What the kept words of a session hold. */
interface Looked {
  /** All words that its names do not hold. */
  isFound: boolean;
  /** Where they stand and in which words that was found, for as many as can be shown. */
  hit?: { place: Place; words: string } | undefined;
  isPart: boolean;
  seq: number;
}

/** Looks into the words of these sessions, and finds the place for so many of them. */
async function lookInto(
  store: SearchedStore,
  sessions: readonly Compared[],
  places: number,
  signal: AbortSignal | undefined,
): Promise<Map<string, Looked> | undefined> {
  const looked = new Map<string, Looked>();
  let found = 0;
  for (let i = 0; i < sessions.length; i += AT_ONCE) {
    if (await isStoppedMeanwhile(signal)) return undefined;
    const some = sessions.slice(i, i + AT_ONCE);
    const kept = new Map(
      store.words(some.map(({ session }) => session.id)).map((one) => [one.id, one] as const),
    );
    for (const { session, missing } of some) {
      const own = kept.get(session.id);
      if (!own) continue;
      const { words, seq } = own;
      const folded = fold(words);
      const held = missing.find((way) => way.every(({ word }) => folded.includes(word)));
      const place = held && found < places ? bestOf(piecesOf(words), held) : undefined;
      if (place) found += 1;
      looked.set(session.id, {
        isFound: held !== undefined,
        hit: place && { place, words },
        isPart: isOnlyAPart(words),
        seq,
      });
    }
  }
  return looked;
}

/**
 * The place of a session in the list. The sign between comes before each sign of a time, so the places
 * have the order of the list, also where two sessions have the same time.
 */
const placeOf = ({ at, id }: SearchedSession): string => `${at}!${id}`;
/** The place before the newest one. */
const BEFORE_ALL = '~';

/**
 * The sessions that a search is done with, by the `next` of each answer. A place in the list would not
 * do: before the next question a session can move to the front, get its words or another name.
 */
const remembered = new Map<string, ReadonlySet<string>>();
/** Of so many answers. The one that is asked for is nearly always among the newest. */
const MOST_REMEMBERED = 20;

function remember(done: ReadonlySet<string>, place: string): string {
  const next = `${randomUUID()}!${place}`;
  remembered.set(next, done);
  const [oldest = ''] = remembered.keys();
  if (remembered.size > MOST_REMEMBERED) remembered.delete(oldest);
  return next;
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
  const found: Found = { word, of: 0, hits: [], part: 0, waiting: 0 };
  if (waysToRead(line).length === 0) return found;

  /** Whether its words can still come. One of which they never will is searched only by its names. */
  const waits = ({ id, latestSeq }: SearchedSession) => latestSeq >= 0 && !store.isUnreadable(id);
  const known = remembered.get(after ?? '');
  const done = new Set(known);
  let place = after ? after.slice(after.indexOf('!') + 1) : BEFORE_ALL;
  const [named, rest]: [Compared[], Compared[]] = [[], []];
  const withWords = store.withWords();
  const sessions = store.sessions();
  const homes = new Set(sessions.flatMap((session) => homeOfSession(session) ?? []));
  const ways = waysToRead(line, [...homes]);
  for (const [i, session] of sessions.entries()) {
    if (i % NAMES_AT_ONCE === 0 && (await isStoppedMeanwhile(signal))) return undefined;
    if (done.has(session.id)) continue;
    const one = compare(session, ways);
    if (!one.named && !withWords.has(session.id) && waits(session)) found.waiting += 1;
    // What is not remembered, as after a restart, is told by the place, unless a session has moved.
    else if (after && !known && (one.named || placeOf(session) >= place)) done.add(session.id);
    else (one.named ? named : rest).push(one);
  }

  // Names alone can fill an answer. Then the words begin in the next one, or their newest hits would
  // only be counted while older ones are listed.
  const now = named.length < MOST_HITS ? rest.slice(0, MOST_SESSIONS) : [];
  const looked = await lookInto(store, now, MOST_HITS - named.length, signal);
  if (!looked || (await isStoppedMeanwhile(signal))) return undefined;

  // Meanwhile a session can have been deleted, and the cleaning can have taken a word out of its title
  // or its texts. So what goes out is read once more, and nothing else has its turn before it is out.
  const seen = [...named, ...now];
  const present = new Map(
    store.sessions(seen.map(({ session }) => session.id)).map((one) => [one.id, one] as const),
  );
  const shown = [...looked].flatMap(([id, { hit }]) => (hit ? id : []));
  const kept = new Map(store.words(shown).map(({ id, words }) => [id, words] as const));
  const count = (session: SearchedSession, placeIn: () => Place | undefined): void => {
    const best = found.hits.length < MOST_HITS ? placeIn() : undefined;
    if (best) found.hits.push({ id: session.id, ...best, ...shownOf(session) });
    else found.more = (found.more ?? 0) + 1;
  };
  let goesOn = now.length < rest.length;
  for (const one of seen) {
    const session = present.get(one.session.id);
    if (!session) continue;
    const own = looked.get(session.id);
    const isRenamed = !hasSameNames(session, one.session);
    const names = isRenamed ? compare(session, ways).named : one.named;
    if (!names && (isRenamed || (own?.hit && own.hit.words !== kept.get(session.id)))) {
      // The next answer looks into it again.
      goesOn = true;
    } else if (!names && !own && waits(session)) {
      found.waiting += 1;
    } else {
      done.add(session.id);
      found.of += 1;
      if (names) count(session, () => bestOf(namesOf(session, ways), names));
      else if (own?.isFound) count(session, () => own.hit?.place);
      // Entries that came after its words were made are not searched yet either.
      else if (own?.isPart || (own?.seq ?? -1) < session.latestSeq) found.part += 1;
    }
  }
  const last = now.at(-1);
  if (last && placeOf(last.session) < place) place = placeOf(last.session);
  if (goesOn) found.next = remember(done, place);
  return found;
}
