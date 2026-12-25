import { makeEventId, type StoredEvent, type StoredEventOf } from '@salidium/protocol';
import { plainText } from '../claims/markdown.ts';
import { type ChangeLog, clip } from './changeLog.ts';
import type { RunState, SubagentState, Way } from './runState.ts';
import { stopWaiting } from './waiting.ts';

/*
 * A subagent that is sent on after its report ends once more, and a hook and the record each tell
 * both ends. Nothing that both of them know tells the second end from the first. A hook remembers
 * nothing, the record leaves out the ends that the main agent waited for, and either can be missing
 * for a while, so a count of ends would make two of one or one of two. A digest of the report would
 * let whoever has the store try out what was cut out of it, and it changes with the rules of
 * redaction. So each way tells an end under an id of its own, and the state sees here by the words
 * of the report that both tell the same one.
 */

/** The ends that are kept, because the other way can still tell them. */
const KEPT = 8;
/** So much of a report tells it from the others of the same subagent. */
const BEGINNING = 200;

export const wayOf = (e: StoredEvent): Way => (e.source.channel === 'hook' ? 'hook' : 'record');

/** A report without what differs in its two accounts: white space, and how a secret is numbered. */
const wordsOf = (report = '') =>
  report
    .replace(/\[([A-Z_]+)#\d+\]/g, '[$1]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);

/** Of a stopped subagent only one may have the words, and the record can put a warning before them. */
function isSame(a: string, b: string): boolean {
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  if (long.endsWith(short)) return true;
  return short.length >= BEGINNING && long.includes(short.slice(0, BEGINNING));
}

export function onSubagentEnded(
  state: RunState,
  lane: SubagentState,
  e: StoredEventOf<'subagent.ended'>,
  log: ChangeLog,
): void {
  const { ends = [], endedAt } = lane;
  const by = wayOf(e);
  const words = wordsOf(e.lastMessage);
  const report = (text: string) => {
    lane.lastMessage = clip(plainText(text), 600);
    lane.eventId = e.id;
  };
  const told = ends.find((end) => !end.by.includes(by) && isSame(end.words, words));
  if (told) {
    told.by = [...told.by, by];
    const lacksWords = !lane.lastMessage || (!told.words && told.at === endedAt);
    if (e.lastMessage && lacksWords) report(e.lastMessage);
    return;
  }
  // Its call can have come back before, or its turn was stopped. By that nobody told an end.
  const isOver = ends.some(({ at }) => at === endedAt);
  if (isOver && !words) return;
  // Version 0.9.0 gave the end of a hook the id of the record's, which the store then left out.
  const isBoth = e.id === makeEventId(state.sessionId, 'subagent', lane.id, 'end');
  const ways: Way[] = by === 'hook' && isBoth ? ['hook', 'record'] : [by];
  lane.ends = [...ends, { at: e.ts, words, by: ways }].slice(-KEPT);

  const isOld = e.ts < (lane.sentOnAt ?? '') || e.ts < (endedAt ?? '');
  if (e.lastMessage && (!isOld || !lane.lastMessage)) report(e.lastMessage);
  if (isOld) return;
  lane.endedAt = e.ts;
  stopWaiting(state, (wait) => wait.agentId === lane.id);
  if (!isOver) log.add('how', `Subagent finished: ${lane.description ?? lane.id}`, 'observed');
}
