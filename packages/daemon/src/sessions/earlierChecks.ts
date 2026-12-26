import { ownEntry, type Redactor, type RunState } from '@salidium/core';
import type { CanonicalEvent, StoredEventOf } from '@salidium/protocol';

type Places = NonNullable<StoredEventOf<'tool.called'>['hiddenNow']>;

/**
 * Finds the checks that were stored before a value in their command was known. Only here it is
 * certain where it stands: in the store one command shows it and the next one has a placeholder,
 * which can stand for another value too.
 */
export class EarlierChecks {
  private readonly state: RunState;
  private readonly redactor: Redactor;
  /** The commands of the checks so far, each with a call of it. */
  private readonly calls = new Map<string, string>();
  /** All of them. Most values stand in none, and one text says so fast. */
  private commands = '';
  private read = 0;
  private learned = 0;

  constructor(state: RunState, redactor: Redactor) {
    this.state = state;
    this.redactor = redactor;
  }

  /** What they show and is hidden by now. The next call tells it. */
  hiddenNow(event: CanonicalEvent | undefined): { hiddenNow?: Places } {
    if (event?.kind !== 'tool.called') return {};
    const places = this.showing().flatMap((callId) => {
      const { command, folder } = this.commandOf(callId);
      const { text, findings } = this.redactor.redactCommand(command, folder);
      return findings.map(({ from, to, start, end }) => {
        return { callId, from, to, as: text.slice(start, end) };
      });
    });
    return places.length > 0 ? { hiddenNow: places } : {};
  }

  /** The calls whose commands show a value: a new one, or a check that ended since it was learned. */
  private showing(): string[] {
    const { known } = this.redactor;
    const { verifications } = this.state;
    if (!known) return [];
    const found = new Set<string>();
    for (const { callId } of verifications.slice(this.read)) {
      const { command } = this.commandOf(callId);
      if (!this.calls.has(command)) this.commands += `${command}\n`;
      this.calls.set(command, callId);
      if (known.placesIn(command).length > 0) found.add(callId);
    }
    this.read = verifications.length;
    for (const value of known.newest(known.learned - this.learned)) {
      if (!this.commands.includes(value)) continue;
      for (const [command, callId] of this.calls) if (command.includes(value)) found.add(callId);
    }
    this.learned = known.learned;
    return [...found];
  }

  private commandOf(callId: string): { command: string; folder: string } {
    const { activities, cwd } = this.state;
    const input = ownEntry(activities, callId)?.input;
    if (input?.kind !== 'command') return { command: '', folder: cwd };
    return { command: input.command, folder: input.cwd ?? cwd };
  }
}
