import { createRedactor, type KnownValues, type RunState, redactEvent } from '@salidium/core';
import type { CanonicalEvent, StoredEvent, ToolInput } from '@salidium/protocol';
import { rememberHidden } from './hiddenBefore.ts';
import { WithheldSteps } from './withheldSteps.ts';

/** What a session has stored already of the entries that are read. */
interface Stored {
  state(): RunState | undefined;
  event(id: string): StoredEvent | undefined;
}

/** No session has so many secrets, so a number above it is one that no entry was stored with. */
const NOT_STORED = 2e9;

/**
 * Reads entries as they are read before they are stored, only for what is hidden in them. The
 * numbers of the placeholders are given when the entries are stored, in the order in which they are.
 * After a start a file is read again whose entries the session has stored, and a value in those keeps
 * the number that it has there, also one that only another file shows to be a secret.
 */
export function teacherOf(
  known: KnownValues,
  stored: Stored,
): (events: readonly CanonicalEvent[]) => void {
  const inputs = new Map<string, ToolInput>();
  const withheld = new WithheldSteps();
  const redactor = createRedactor(NOT_STORED, known);
  const inputForCall = (id: string) => inputs.get(id);
  const commandForCall = (id: string) => {
    const input = inputs.get(id);
    return input?.kind === 'command' ? input.command : undefined;
  };
  return (events) => {
    const state = stored.state();
    for (const event of events) {
      if (event.kind === 'tool.called') inputs.set(event.callId, event.input);
      const { event: hiding } = redactEvent(event, redactor, {
        inputForCall,
        commandForCall,
        isWithheld: (id) =>
          'toolName' in event && withheld.has(id, event.toolName, inputForCall(id)),
      });
      withheld.read(hiding);
      if (!state) continue;
      rememberHidden(state, event, redactor);
      redactor.numberAs(hiding, () => stored.event(event.id));
    }
    // Between two parts of a long file others are stored, which have numbers of their own.
    for (const [secret, number] of known.numbers)
      if (number > NOT_STORED) known.numbers.delete(secret);
  };
}
