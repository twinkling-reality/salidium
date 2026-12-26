import type { StoredEventOf } from '@salidium/protocol';
import { clip } from './changeLog.ts';
import { type Values, withoutValues } from './hiddenWords.ts';
import { ownEntry } from './keyedRecord.ts';
import type { OtherCheck, RunState, Verification } from './runState.ts';

/**
 * A check that ran before a value in it was known runs again with the value hidden. Both are one
 * check, or one that failed would stay failed beside its own pass. So the earlier runs are told with
 * the value hidden too.
 */
export function hideInChecks(
  state: RunState,
  places: NonNullable<StoredEventOf<'tool.called'>['hiddenNow']>,
): void {
  const valuesOf = new Map<string, Array<[string, string]>>();
  for (const { callId, from, to, as } of places) {
    const input = ownEntry(state.activities, callId)?.input;
    if (input?.kind !== 'command') continue;
    const values = valuesOf.get(input.command) ?? [];
    valuesOf.set(input.command, [...values, [input.command.slice(from, to), as]]);
  }
  const hiddenIn = new Map<string, { cwd: string; values: Values }>();
  for (const a of Object.values(state.activities)) {
    const values = a.input.kind === 'command' && valuesOf.get(a.input.command);
    if (a.input.kind !== 'command' || !values) continue;
    hiddenIn.set(a.callId, { cwd: a.input.cwd ?? state.cwd, values });
    a.input = { ...a.input, command: withoutValues(a.input.command, values) };
    a.title = clip(withoutValues(a.title, values), 200);
  }
  state.verifications = state.verifications.map((run) => {
    const { values, cwd = '' } = hiddenIn.get(run.callId) ?? {};
    return values ? hidden(run, values, cwd) : run;
  });
}

function hidden(run: Verification, values: Values, cwd: string): Verification {
  const hide = (text: string) => withoutValues(text, values);
  const told = <Run extends OtherCheck>(one: Run): Run => {
    // Only what the command says of its folder. Where it began stays open.
    const from = one.folder?.startsWith(cwd) ? cwd.length : 0;
    const folder = one.folder && one.folder.slice(0, from) + hide(one.folder.slice(from));
    return { ...one, ...(one.check && { check: hide(one.check) }), ...(folder && { folder }) };
  };
  const { command, others } = run;
  return {
    ...told(run),
    command: hide(command),
    ...(others && { others: others.map(told) }),
  };
}
