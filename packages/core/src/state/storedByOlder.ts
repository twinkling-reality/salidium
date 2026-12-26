import { makeEventId, type StoredEventOf } from '@salidium/protocol';
import { wholePath } from '../shell/nativePath.ts';
import { joinedWords } from './hiddenWords.ts';
import { ownEntry } from './keyedRecord.ts';
import type { Asked, RunState, SubagentState, Turn } from './runState.ts';
import { turnById } from './turns.ts';

/*
 * An event stays in the store as it was written. What version 0.9.0 and those before it stored, and
 * what says something else than the program meant, is put right here when it is read.
 */

/**
 * The turn that has the work of a request already. All that a forked session of Claude Code copied
 * has one prompt id, and they took that for one turn and lost all but its first request. When their
 * store gets them back, their work stays where it is. The event of each has that id in its own.
 */
export function holderOf(state: RunState, e: StoredEventOf<'turn.started'>): Turn | undefined {
  const [first = '', record] = e.id.split(':start:');
  if (!record) return undefined;
  const id = first.slice(makeEventId(e.sessionId, 'turn', '').length);
  // Any other request names its own turn, which is a new one here.
  const turn = id === e.turnId ? undefined : turnById(state, id);
  if (!turn) return undefined;
  const { startedAt, added = [], activityIds, endedAt = '', otherEnds = [] } = turn;
  // A hook can have told a later request of the same turn, which has the work after that.
  const next = [startedAt, ...added.map(({ at }) => at)].filter((at) => at > e.ts).sort()[0];
  const isIts = (at: string) => at > e.ts && (next === undefined || at < next);
  const hasWorked = activityIds.some((callId) => {
    const a = ownEntry(state.activities, callId);
    return a !== undefined && !a.agentId && !a.byPerson && isIts(a.startedAt);
  });
  return hasWorked || [endedAt, ...otherEnds].some(isIts) ? turn : undefined;
}

/** The turn of another request in which this one stands. */
export const addedIn = (state: RunState, turnId: string): Turn | undefined =>
  state.turns.find(({ added }) => added?.some((one) => one.turnId === turnId));

/**
 * The same request again, when the rest of its work comes under its own turn: they had stored only
 * the beginning of it. So it is told once, and with its answer.
 */
export function givenBack(state: RunState, turnId: string): Asked | undefined {
  const turn = addedIn(state, turnId);
  const asked = turn?.added?.find((one) => one.turnId === turnId);
  if (turn) turn.added = turn.added?.filter((one) => one !== asked);
  return asked;
}

/**
 * They stored each command that the person typed in Claude Code as a request, with the marks of its
 * line. It is one only where the agent was asked about it, and else a step of the request before.
 * Where they put the work of the agent behind it under that request, it stays one, and has the step.
 */
export function wasTyped(state: RunState, e: StoredEventOf<'tool.called'>): Turn | undefined {
  if (!e.byPerson || e.input.kind !== 'command') return undefined;
  // They stand in the order of their starts, and it is mostly the last.
  const before = state.turns.findLastIndex((t) => t.startedAt < e.ts);
  const turn = state.turns
    .slice(before + 1)
    .find((t) => t.startedAt === e.ts && t.prompt.startsWith('<bash-input>'));
  if (!turn) return undefined;
  if (turn.id === e.turnId || turn.lastMessage || turn.activityIds.length) {
    turn.prompt = `! ${e.input.command}`;
    return turn;
  }
  state.turns = state.turns.filter((t) => t !== turn);
  for (const [index, t] of state.turns.entries()) t.index = index;
  state.counters.turns = state.turns.length;
  return undefined;
}

/** Whether a helper ended with these words in any of its rounds. */
const ended = ({ rounds }: SubagentState, words: string) =>
  rounds.some(({ end }) => end?.words === words || joinedWords(end?.words ?? '', words, true));

/**
 * Version 0.9.0 did not read the start of a helper in the newest form, and stored its end under its
 * path (`/root/label`). All of its ends are told again under its thread. The start in the record
 * names both. Where a hook had told the start before, it has the same id and is not stored again,
 * and then both are known by the words of the report.
 */
export function joinHelpers(
  state: RunState,
  { source, subagentId }: StoredEventOf<'subagent.started' | 'subagent.ended'>,
): void {
  if (source.provider !== 'codex') return;
  const all = Object.values(state.subagents);
  const paths = all.filter(({ id, toolCalls }) => id.startsWith('/') && toolCalls === 0);
  if (paths.length === 0) return;
  const named = ownEntry(state.subagents, subagentId)?.description ?? '';
  if (paths.some(({ id }) => id === named && id !== subagentId)) delete state.subagents[named];
  for (const { id, rounds } of paths) {
    const words = rounds.at(-1)?.end?.words;
    if (!words) continue;
    const [same, threads] = [paths, all.filter((one) => !one.id.startsWith('/'))].map((ones) =>
      ones.filter((one) => ended(one, words)),
    );
    // Of two that report the same, one can still be on its way.
    if (!same || !threads || threads.length < same.length) continue;
    delete state.subagents[id];
    const [thread] = threads;
    if (thread && threads.length === 1) thread.description ??= id;
  }
}

export function asCodexMeant(
  e: StoredEventOf<'tool.completed'>,
  state: RunState,
): StoredEventOf<'tool.completed'> {
  const { source, result } = e;
  if (source.provider !== 'codex') return e;
  if (result.kind === 'fileChanges') {
    // The record of the same patch has whole paths, and each file has to be there once.
    const changes = result.changes.map((one) => ({ ...one, path: wholePath(one.path, state.cwd) }));
    return { ...e, result: { ...result, changes } };
  }
  if (result.kind === 'command' && result.exit.code === -1) {
    // Codex writes it where it knows no code: for what it ended itself when it was closed, which is
    // told after the request, and for what never ran, which is told at once and with the reason.
    const end = turnById(state, e.turnId)?.endedAt;
    const neverRan = result.outputExcerpt !== '' && (!end || e.ts < end);
    if (!neverRan)
      return { ...e, isError: false, result: { ...result, exit: { observation: 'unknown' } } };
  }
  return e;
}
