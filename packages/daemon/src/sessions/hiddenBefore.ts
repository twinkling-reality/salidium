import { ownEntry, type Redactor, type RunState, valuesIn } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';

/**
 * Gives the values of a call that is read again the placeholders that they have in the store. After
 * a start nobody remembers those, and one file or one check would get a second name.
 */
export function rememberHidden(state: RunState, event: CanonicalEvent, redactor: Redactor): void {
  if (event.kind !== 'tool.called' && event.kind !== 'tool.completed') return;
  const call = ownEntry(state.activities, event.callId);
  if (!call) return;
  const remember = (stored: string | undefined, read: string | undefined, isName: boolean) => {
    for (const [value, placeholder] of valuesIn(stored ?? '', read ?? '') ?? [])
      redactor.remember(value, placeholder, isName);
  };
  if (event.kind === 'tool.called') {
    const [stored, read] = [call.input, event.input];
    if (stored.kind === 'command' && read.kind === 'command')
      remember(stored.command, read.command, false);
    if ('path' in stored && 'path' in read) remember(stored.path, read.path, true);
  } else if (call.result?.kind === 'fileChanges' && event.result.kind === 'fileChanges')
    for (const [i, { path }] of call.result.changes.entries())
      remember(path, event.result.changes[i]?.path, true);
}
