import { createRedactor, KnownValues, redactEvent } from '@salidium/core';
import type { CanonicalEvent, ToolInput } from '@salidium/protocol';

/**
 * What the daemon stores of what the parser read. It reads each result by the command that was
 * stored and by the one that ran, so an output that has to go is still in the parser's own event.
 */
export function asStored(events: readonly CanonicalEvent[]): CanonicalEvent[] {
  const redactor = createRedactor(0, new KnownValues());
  const inputs = new Map<string, ToolInput>();
  const ran = new Map<string, string>();
  const commandOf = (input: ToolInput | undefined) =>
    input?.kind === 'command' ? input.command : undefined;
  return events.map((event) => {
    if (event.kind === 'tool.called') ran.set(event.callId, commandOf(event.input) ?? '');
    const kept = redactEvent(event, redactor, {
      commandForCall: (id) => commandOf(inputs.get(id)),
      inputForCall: (id) => inputs.get(id),
      originalForCall: (id) => ran.get(id) || undefined,
    }).event;
    if (kept.kind === 'tool.called') inputs.set(kept.callId, kept.input);
    return kept;
  });
}
