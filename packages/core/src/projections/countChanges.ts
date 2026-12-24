import { ownEntry } from '../state/keyedRecord.ts';
import type { RunState } from '../state/runState.ts';
import { judgeSession } from '../verification/judgeSession.ts';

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
