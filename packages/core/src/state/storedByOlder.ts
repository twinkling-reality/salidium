import type { StoredEventOf } from '@salidium/protocol';
import { wholePath } from '../shell/nativePath.ts';
import { ownEntry } from './keyedRecord.ts';
import type { RunState, SubagentState } from './runState.ts';

/*
 * An event stays in the store as it was written. What version 0.9.0 and those before it stored, and
 * what says something else than the program meant, is put right here when it is read.
 */

/** Whether a helper ended with these words in any of its rounds. */
const ended = ({ rounds }: SubagentState, words: string) =>
  rounds.some(({ end }) => end?.words === words);

/**
 * They stored each command that the person typed in Claude Code as a request, with the marks of its
 * line. It is one only where the agent was asked about it, and else a step of the request before.
 */
export function wasTyped(state: RunState, e: StoredEventOf<'tool.called'>, command: string): void {
  const turn = state.turns.find((t) => t.startedAt === e.ts && t.prompt.startsWith('<bash-input>'));
  if (!turn) return;
  if (turn.id === e.turnId) turn.prompt = `! ${command}`;
  else if (!turn.lastMessage && !turn.activityIds.length) {
    state.turns = state.turns.filter((t) => t !== turn);
    for (const [index, t] of state.turns.entries()) t.index = index;
    state.counters.turns = state.turns.length;
  }
}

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
    const end = state.turns.find(({ id }) => id === e.turnId)?.endedAt;
    const neverRan = result.outputExcerpt !== '' && (!end || e.ts < end);
    if (!neverRan)
      return { ...e, isError: false, result: { ...result, exit: { observation: 'unknown' } } };
  }
  return e;
}
