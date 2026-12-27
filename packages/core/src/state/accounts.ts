import type { StoredEventOf } from '@salidium/protocol';
import { unnumbered } from './changeLog.ts';
import { joinedWords, LONGEST, type Values, withoutValues } from './hiddenWords.ts';
import { AT_ONCE, type Way, waysOf } from './ways.ts';

/*
 * An answer is told more than once: by the hook and by the record, and by the record again with each
 * block of its last message. One that was cut at its limit comes in pieces, cut in the middle of a
 * word, so that half of a password can stand at the end of one. Only the whole hides it. All that
 * shows an answer asks here which accounts are of one. The record alone says where one begins, so it
 * tells which answers there are, and what a hook told is laid over them.
 */

/** What one way told at the end of a turn. */
export interface Account {
  /** The entry that told it, and its number. */
  id: string;
  seq: number;
  at: string;
  text: string;
  by: Way[];
  /** When the agent began the last message of it, where the record tells that. */
  begun?: string | undefined;
  /** The messages that make it up, when it was cut at its limit and went on. */
  parts?: { ids: readonly string[]; last?: string | undefined } | undefined;
  /** Codex ends a turn in its record once, after all of its work. */
  isLast?: true | undefined;
}

/** One answer, and the accounts of it. */
export interface Answer extends Account {
  of: readonly Account[];
}

/** The newest message of the agent, with all of its blocks so far. Of a long one only both ends. */
export interface Message {
  id?: string | undefined;
  /** When its first block was written, and the entry and the time of its newest one. */
  begun: string;
  entry: string;
  at: string;
  text: string;
}

/** The recorder cuts the middle out of a longer text, so no more of a message is compared. */
const [WHOLE, BEGIN, END] = [8_000, 6_000, 2_000];
const bothEnds = (text: string): string =>
  text.length > WHOLE ? text.slice(0, BEGIN) + text.slice(-END) : text;

/** The newest message after one more entry. The record writes down each block of it as its own. */
export function messageAfter(
  before: Message | undefined,
  {
    id: entry,
    messageId: id,
    ts: at,
    text,
  }: { id: string; messageId?: string | undefined; ts: string; text: string },
): Message {
  if (id === undefined || before?.id !== id) return { id, begun: at, entry, at, text };
  return { ...before, entry, at, text: bothEnds(`${before.text}\n\n${text}`) };
}

/** The recorder writes so in the place of what it cut out, and how much that was. */
export const HOLE = /\n?… \[(\d+) chars omitted by Salidium\] …\n?/;

/** So much of a text is compared. Of a longer one the recorder can have cut out the middle. */
const ENOUGH = 1_000;
const inOneLine = (text: string): string => text.replace(HOLE, ' … ').replace(/\s+/g, ' ').trim();
const beginOf = (text: string): string =>
  unnumbered(inOneLine(text.slice(0, ENOUGH))).slice(0, ENOUGH / 2);

/** The account at the end of a turn. `newest`: what the agent said last in that turn. */
export function accountOf(e: StoredEventOf<'turn.ended'>, newest?: Message): Account {
  const { id, seq, ts: at, lastMessage: text = '', parts: ids } = e;
  const by = waysOf(e, 'turn', e.turnId ?? '', 'end');
  const isLast = e.source.channel === 'rollout' || undefined;
  // An end that only a newer version can read is stored behind what the agent said later.
  const isIts = ids
    ? newest?.entry === ids.at(-1)
    : by.includes('record') && newest && beginOf(newest.text) === beginOf(text);
  const { begun, text: last } = (isIts && newest) || {};
  return { id, seq, at, text, by, isLast, begun, parts: ids && { ids, last } };
}

/**
 * The two halves of the word in which an answer was cut between two of its pieces. Each can be half
 * of a password, which is hidden only where both stand together. Empty when it was cut between words.
 */
export function cutWord(before: string, after: string): [end: string, begin: string] {
  const [, end = ''] = /(?:^|\s)(\S+)$/.exec(before.slice(-LONGEST - 1)) ?? [];
  const [begin = ''] = /^\S+/.exec(after.slice(0, LONGEST + 1)) ?? [];
  const isWord = end && begin && end.length + begin.length <= LONGEST;
  return isWord ? [end, begin] : ['', ''];
}

/** What a hook can know of an account: of one in pieces only the last of them. */
const knownOf = ({ text, parts }: Pick<Account, 'text' | 'parts'>): string => parts?.last ?? text;

/** A placeholder without its number. */
const HIDDEN = /\[[A-Z_]+\]/g;

/** How two accounts are alike, the least first. */
const LIKE = { no: 0, begins: 1, hidden: 2 } as const;

/**
 * How two accounts of other words are of one answer: a value that only one of them hides (`values`)
 * is all that is different, or one stops earlier, because the record writes a long message down
 * block by block. `isNear`: both were told at one moment. Only then can a hidden value be the same
 * as an open one, or as one with another number. The end of an address hides it under another name.
 */
export function likeness(
  a: Pick<Account, 'text' | 'parts'>,
  b: Pick<Account, 'text' | 'parts'>,
  isNear: boolean,
): { like: number; values?: Values | undefined } {
  const [x, y] = [inOneLine(knownOf(a)), inOneLine(knownOf(b))];
  const values = joinedWords(x, y, true)?.values;
  const same = (text: string) =>
    isNear ? unnumbered(withoutValues(text, values ?? [])).replace(HIDDEN, '[SECRET]') : text;
  const [p, q] = [same(x), same(y)];
  if (p === q) return { like: LIKE.hidden, values };
  const isPart =
    p.startsWith(q.slice(0, ENOUGH)) ||
    q.startsWith(p.slice(0, ENOUGH)) ||
    // Where nobody knows the last words of one in pieces, a hook told its end.
    ([a, b].some(({ parts }) => parts && parts.last === undefined) &&
      (p.endsWith(q.slice(-ENOUGH)) || q.endsWith(p.slice(-ENOUGH))));
  return isPart ? { like: LIKE.begins, values } : { like: LIKE.no };
}

/** Whether the first of two such accounts tells more than the other. A longer number is not more. */
const tellsMore = (a: Account, b: Account): boolean => {
  const more = (a.parts?.ids.length ?? 0) - (b.parts?.ids.length ?? 0);
  return (more || unnumbered(a.text).length - unnumbered(b.text).length) > 0;
};

const isRecorded = ({ by }: Account): boolean => by.includes('record');

/**
 * Whether the record tells an answer again, with the next block of its last message. What the agent
 * began to say after an end is another answer, whatever its words are.
 */
function isAgain(one: Account, now: Account): boolean {
  if (one.parts && now.parts && one.parts.ids[0] === now.parts.ids[0]) return true;
  const [first, second] = now.at < one.at ? [now, one] : [one, now];
  if (second.begun !== undefined) return second.begun <= first.at;
  // Where nothing tells the beginning, the words have to do.
  return likeness(one, now, false).like !== LIKE.no;
}

/** Adds an account to those of a turn, and gives back the one that has its words now. */
export function addAccount(accounts: Account[], now: Account): Account {
  // The record tells an answer again before it tells many others.
  const near = isRecorded(now) ? accounts.slice(-2 * AT_ONCE) : [];
  const before = near.find((one) => isRecorded(one) && isAgain(one, now));
  if (!before) {
    accounts.push(now);
    return now;
  }
  if (tellsMore(before, now)) return before;
  // The same words are told once more, and else it was over only with the last block.
  const isSame = !tellsMore(now, before) && unnumbered(before.text) === unnumbered(now.text);
  const { id, seq, at } = isSame ? before : now;
  Object.assign(before, now, { id, seq, at: isSame && now.at < at ? now.at : at });
  return before;
}

/** Hides values in some accounts. */
export function hideInAccounts(accounts: readonly Account[], values: Values): void {
  for (const one of accounts) {
    one.text = withoutValues(one.text, values);
    if (one.parts?.last !== undefined)
      one.parts = { ...one.parts, last: withoutValues(one.parts.last, values) };
  }
}

const byAt = (a: Account, b: Account): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

/**
 * The answers of a turn in their order, of all that was told at its ends. What only one account
 * hides is hidden in all of them, and comes back as `hidden`. `isOneOf`: whether two times can be of
 * one thing, because they are near and the agent began nothing in between.
 */
export function answersIn(
  accounts: readonly Account[],
  isOneOf: (a: string, b: string) => boolean,
): { answers: Answer[]; hidden: Values } {
  const sorted = accounts.toSorted(byAt);
  const records = sorted.filter(isRecorded);
  const left = new Set(sorted.filter((one) => !isRecorded(one)));
  const hooksOf = new Map<Account, Account[]>();
  const hidden: Array<Values[number]> = [];
  const away = (a: Account, b: Account) => Math.abs(Date.parse(a.at) - Date.parse(b.at));
  const isUntold = (record: Account) => !hooksOf.has(record) && !record.by.includes('hook');
  // No hook tells of an answer before the agent began to say it.
  const isAfter = (hook: Account, { begun }: Account) => begun === undefined || begun <= hook.at;
  const pair = (record: Account, hook: Account, values: Values = []) => {
    hooksOf.set(record, [...(hooksOf.get(record) ?? []), hook]);
    left.delete(hook);
    if (values.length === 0) return;
    hidden.push(...values);
    hideInAccounts(accounts, values);
  };
  type Test = (record: Account, hook: Account) => boolean;
  const isNear: Test = (record, hook) => isUntold(record) && isOneOf(record.at, hook.at);
  // Where two hooks are installed, both tell of the same answer. Behind another one it is the next.
  const isSecond: Test = (record, hook) =>
    (record.begun ?? record.at) <= hook.at &&
    !sorted.some(
      (one) => one.at > record.at && one.at < hook.at && !hooksOf.get(record)?.includes(one),
    );
  const pairSame = (canBeIts: Test) => {
    if (left.size === 0) return;
    const known = Map.groupBy(records, (record) => inOneLine(knownOf(record)));
    for (const hook of left) {
      const same = known.get(inOneLine(hook.text)) ?? [];
      const record = same.findLast((one) => isAfter(hook, one) && canBeIts(one, hook));
      if (record) pair(record, hook);
    }
  };
  const pairLike = (some: readonly Account[], least: number) => {
    let before = 0;
    const all = [...left].flatMap((hook) => {
      while ((some[before]?.at ?? hook.at) < hook.at) before += 1;
      const from = Math.max(0, before - AT_ONCE);
      return some
        .slice(from, from + 2 * AT_ONCE)
        .map((record) => ({ record, hook, away: away(record, hook) }));
    });
    for (const { record, hook } of all.sort((a, b) => a.away - b.away)) {
      if (!left.has(hook) || !isAfter(hook, record)) continue;
      const { like, values = [] } = likeness(record, hook, isOneOf(record.at, hook.at));
      if (like < least) continue;
      // A second one that hides it under another number can be of the next answer.
      const isOpen = withoutValues(hook.text, values) !== hook.text;
      if (isUntold(record) || (isOpen && isSecond(record, hook))) pair(record, hook, values);
    }
  };
  // The same words come first, or a hook would take the end of an answer that only looks like its
  // own. The second of two, and one that came late, find their answer after the others.
  pairSame(isNear);
  pairLike(records.filter(isUntold), LIKE.hidden);
  pairSame(isSecond);
  pairLike(records, LIKE.hidden);
  pairLike(records.filter(isUntold), LIKE.begins);
  const answers = records
    .map((record) => asOne(record, hooksOf.get(record) ?? []))
    .concat([...left].map((hook) => ({ ...hook, of: [hook] })))
    .sort(byAt);
  // What only a hook tells before the last end of Codex was no answer: the agent was sent back.
  const last = answers.find(({ isLast }) => isLast);
  return {
    answers: last ? answers.filter((one) => one === last || one.at >= last.at) : answers,
    hidden,
  };
}

/** One answer of all its accounts. The words are those of the record, unless a hook tells more. */
function asOne(record: Account, hooks: readonly Account[]): Answer {
  const [hook] = hooks;
  if (!hook) return { ...record, of: [record] };
  const by = [...new Set([...record.by, ...hook.by])];
  const both = { ...record, by, of: [record, ...hooks] };
  if (tellsMore(hook, record)) return { ...both, id: hook.id, at: hook.at, text: hook.text };
  // One that came in blocks is over with the last of them. A hook tells the same a little later.
  // Where nobody knows when it began, the hook can have told the same words of an earlier one.
  const isOver = record.begun !== undefined && hook.at < record.at;
  return isOver && !tellsMore(record, hook) ? { ...both, at: hook.at } : both;
}

/**
 * Whether the hook of Codex can have told this message as the end at that time. Its record ends a
 * turn once, so when a hook sent the agent back, only the message says it again. It belongs to the
 * first end behind it.
 */
export const isEndOf = (
  said: string,
  end: string,
  ends: ReadonlyArray<string | undefined> = [],
): boolean => said <= end && !ends.some((at) => at !== undefined && at >= said && at < end);
