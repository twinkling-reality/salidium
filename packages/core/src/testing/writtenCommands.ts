import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutSensitiveWrites } from '../redaction/sensitiveWrites.ts';
import { withoutWrittenValues } from '../redaction/writtenValues.ts';

/*
 * Commands that write a value into a sensitive file, in as many ways as readers of these rules
 * thought of. The value holds the word `mango`, and `plum1`, `plum2` stand in what is harmless.
 */

export interface WrittenCommand {
  command: string;
  /** What is kept of it, in the words of `outcomeOf`. Empty when the value goes and no more. */
  outcome: string;
}

/** What storing such a command, and an output that repeats it, does to its value and its words. */
export function outcomeOf(command: string): string {
  const kept = withoutSensitiveWrites(command);
  const repeated = withoutWrittenValues(command, command) ?? '';
  const words = new Set(command.match(/plum\d+/g));
  const lost = [...words].filter((word) => !new RegExp(`${word}(?!\\d)`).test(kept));
  return [
    kept.includes('mango') ? 'shows the value' : '',
    !kept.includes('mango') && repeated.includes('mango') ? 'shows the value in its output' : '',
    lost.length > 0 ? `hides ${lost.join(' ')}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The commands of the file beside this one. Each stands below a line that says what is kept. */
export function writtenCommands(): WrittenCommand[] {
  const file = readFileSync(join(import.meta.dirname, 'writtenCommands.txt'), 'utf8');
  return file
    .split(/^%%/m)
    .slice(1)
    .map((block) => {
      const end = block.indexOf('\n');
      return { outcome: block.slice(0, end).trim(), command: block.slice(end + 1).slice(0, -1) };
    });
}

/** The same as a file, to write a new one from. */
export const asFile = (commands: readonly string[]): string =>
  commands.map((command) => `%% ${outcomeOf(command)}`.trimEnd() + `\n${command}\n`).join('');
