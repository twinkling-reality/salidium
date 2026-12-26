import { createRedactor, type KnownValues, type RunState, redactEvent } from '@salidium/core';
import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { rememberHidden } from './hiddenBefore.ts';
import { WithheldSteps } from './withheldSteps.ts';

/**
 * Reads entries as they are read before they are stored, only for what is hidden in them. The
 * numbers of the placeholders are given when the entries are stored, in the order in which they are.
 * After a start a file is read again whose entries the session has stored (`stateOf`), and a value
 * in the commands and paths of those keeps the number that it has there.
 */
export function teacherOf(
  known: KnownValues,
  stateOf: () => RunState | undefined = () => undefined,
): (events: readonly CanonicalEvent[]) => void {
  const inputs = new Map<string, ToolInput>();
  const withheld = new WithheldSteps();
  const redactor = createRedactor(0, known);
  const inputForCall = (id: string) => inputs.get(id);
  const commandForCall = (id: string) => {
    const input = inputs.get(id);
    return input?.kind === 'command' ? input.command : undefined;
  };
  return (events) => {
    // Between two parts of a long file others are stored, which have numbers of their own.
    const numbers = new Map(known.numbers);
    for (const event of events) {
      if (event.kind === 'tool.called') inputs.set(event.callId, event.input);
      const { event: stored } = redactEvent(event, redactor, {
        inputForCall,
        commandForCall,
        isWithheld: (id) =>
          'toolName' in event && withheld.has(id, event.toolName, inputForCall(id)),
      });
      withheld.read(stored);
    }
    const isHiding = known.numbers.size > numbers.size;
    known.numbers.clear();
    for (const [secret, number] of numbers) known.numbers.set(secret, number);
    const state = isHiding ? stateOf() : undefined;
    if (state) for (const event of events) rememberHidden(state, event, redactor);
  };
}
