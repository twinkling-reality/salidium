import type { ToolInput } from '@salidium/protocol';
import { touchesSensitiveText } from './sensitiveWrites.ts';

/** The arguments under which the tools of other servers are given a command or a script. */
const GIVES_A_COMMAND = /^(?:cmd|commands?|command_?line|args|argv|input|scripts?|code)$/i;
const GIVES_A_SCRIPT = /^(?:scripts?|code)$/i;
/** The same in arguments that were cut, as far as the text of the last one goes. */
const COMMAND_IN_CUT =
  /"(cmd|commands?|command_?line|args|argv|input|scripts?|code)"\s*:\s*(?:\[\s*)?((?:"(?:[^"\\]|\\.)*"\s*,\s*)*"(?:[^"\\]|\\.)*)/gi;
/** Also what a backslash stands before, or a text would be looked for from each quote in a text. */
const TEXTS = /\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g;

/** What an argument of this name can run: its text, and each text of a script. */
function commandsOf(text: string, key: string): string[] {
  if (!GIVES_A_SCRIPT.test(key)) return [text];
  // In what language it is written is not known, so each of its texts is asked alone.
  const texts = [...text.matchAll(TEXTS)].filter(([one]) => !one.startsWith('\\'));
  return [text, ...texts.map(([one]) => one.slice(1, -1))];
}

function commandsIn(args: unknown, key = '', found: string[] = []): string[] {
  if (typeof args === 'string') {
    if (GIVES_A_COMMAND.test(key)) for (const one of commandsOf(args, key)) found.push(one);
  } else if (Array.isArray(args)) for (const item of args) commandsIn(item, key, found);
  else if (args !== null && typeof args === 'object')
    for (const [name, value] of Object.entries(args)) commandsIn(value, name, found);
  return found;
}

/**
 * Whether a tool of another server is given a command or a script that prints or writes a sensitive
 * file. What it answers does not say which part of it comes from there.
 */
export function givesSensitiveCommand(args: unknown): boolean {
  try {
    return touchesSensitiveText(commandsIn(args));
  } catch {
    // Too long or nested too deep to be read.
    return true;
  }
}

/** The value of a JSON string, also of one whose end is missing. */
function stringOf(text: string): string {
  const [written = ''] = text.replace(/^"|"$/g, '').split('\n');
  for (let end = written.length; end >= written.length - 6 && end >= 0; end--) {
    try {
      return JSON.parse(`"${written.slice(0, end)}"`) as string;
    } catch {
      // It was cut within an escape.
    }
  }
  return written;
}

/** As above for a stored call, whose arguments can be cut. */
export function runsOnSensitiveFile(input: ToolInput & { kind: 'mcp' }): boolean {
  const args = input.argsExcerpt;
  if (!args) return false;
  let whole: unknown;
  try {
    whole = JSON.parse(args);
  } catch {
    return touchesSensitiveText(
      [...args.matchAll(COMMAND_IN_CUT)].flatMap(([, key = '', given = '']) =>
        [...given.matchAll(/"(?:[^"\\]|\\.)*"?/g)].flatMap(([one]) =>
          commandsOf(stringOf(one), key),
        ),
      ),
    );
  }
  return givesSensitiveCommand(whole);
}
