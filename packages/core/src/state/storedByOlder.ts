import type { StoredEventOf } from '@salidium/protocol';
import { wholePath } from '../shell/nativePath.ts';
import type { RunState } from './runState.ts';

/*
 * An event stays in the store as it was written. What version 0.9.0 and those before it stored of a
 * Codex session, and what says something else than Codex meant, is put right here when it is read.
 */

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
