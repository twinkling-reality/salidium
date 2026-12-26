import { createRedactor, type KnownValues, redactEvent } from '@salidium/core';
import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { WithheldSteps } from './withheldSteps.ts';

/**
 * Reads entries as they are read before they are stored, only for what is hidden in them. The
 * numbers of the placeholders are given when the entries are stored, in the order in which they are.
 */
export function teacherOf(known: KnownValues): (events: readonly CanonicalEvent[]) => void {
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
    known.numbers.clear();
    for (const [secret, number] of numbers) known.numbers.set(secret, number);
  };
}
