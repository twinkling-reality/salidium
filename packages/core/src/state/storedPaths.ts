import { StoredNames } from '../redaction/storedNames.ts';
import type { Activity, RunState } from './runState.ts';

/** Notes the folders and files that a step names, and when. */
export function noteNames(
  names: StoredNames,
  { input, writes, startedAt, result, endedAt = startedAt }: Activity,
): void {
  const note = (all: ReadonlyArray<{ path: string; movedFrom?: string }>, at: string) => {
    for (const { path, movedFrom } of all) {
      names.add(path, at);
      if (movedFrom) names.add(movedFrom, at);
    }
  };
  if ('path' in input && input.path) names.add(input.path, startedAt);
  note(writes?.files ?? [], startedAt);
  if (result?.kind === 'fileChanges') note(result.changes, endedAt);
}

/** The folders and files that a session has stored, as its steps and its files name them. */
export function storedNames(state: Pick<RunState, 'activities' | 'files'>): StoredNames {
  const names = new StoredNames();
  for (const a of Object.values(state.activities)) noteNames(names, a);
  for (const { path, firstChangedAt } of Object.values(state.files))
    names.add(path, firstChangedAt);
  return names;
}
