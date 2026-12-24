import { ownEntry } from '../state/keyedRecord.ts';
import type { RunState } from '../state/runState.ts';
import { judgeSession, type SessionJudgment } from '../verification/judgeSession.ts';

/** What a session changed, without what the work left behind. */
export function countChanges(
  state: RunState,
): Pick<RunState['counters'], 'linesAdded' | 'linesRemoved'> & { files: number } {
  const { scratch } = judgeSession(state);
  let { filesChanged: files, linesAdded, linesRemoved } = state.counters;
  for (const path of scratch) {
    const file = ownEntry(state.files, path);
    files -= 1;
    linesAdded -= file?.linesAdded ?? 0;
    linesRemoved -= file?.linesRemoved ?? 0;
  }
  return { files, linesAdded, linesRemoved };
}

/** Per judgment, which is a new one whenever a file changes: this is asked after every event. */
const namedByWords = new WeakMap<SessionJudgment, boolean>();

/**
 * Whether more files may have changed than are known. What the words of a command name is never the
 * whole: measured on made-up sessions they named about a third of what the commands changed.
 */
export function filesAreAFloor(state: RunState): boolean {
  if (countChanges(state).files === 0) return false;
  if ((state.counters.unreadChanges ?? 0) > 0) return true;
  const judged = judgeSession(state);
  let named = namedByWords.get(judged);
  if (named === undefined) {
    named = Object.values(state.files).some(
      ({ inferred, shared, path }) => inferred === true && !shared && !judged.scratch.has(path),
    );
    namedByWords.set(judged, named);
  }
  return named;
}
