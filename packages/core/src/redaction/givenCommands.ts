import type { ToolInput } from '@salidium/protocol';
import { touchesSensitiveText } from './sensitiveWrites.ts';

/** The arguments under which the tools of other servers are given a command or a script. */
const GIVES_A_COMMAND = /^(?:cmd|commands?|command_?line|args|argv|input|scripts?|code)$/i;
const GIVES_A_SCRIPT = /^(?:scripts?|code)$/i;
/** The same in arguments that were cut, as far as the text of the last one goes. */
const COMMAND_IN_CUT =
  /"(cmd|commands?|command_?line|args|argv|input|scripts?|code)"\s*:\s*(?:\[\s*)?((?:"(?:[^"\\]|\\.)*"\s*,\s*)*"(?:[^"\\]|\\.)*)/gi;
const TEXTS = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g;

function isSensitive(text: string, key: string): boolean {
  if (touchesSensitiveText(text)) return true;
  if (!GIVES_A_SCRIPT.test(key)) return false;
  // In what language it is written is not known, so each of its texts is asked alone.
  return [...text.matchAll(TEXTS)].some(([one]) => touchesSensitiveText(one.slice(1, -1)));
}

/**
 * Whether a tool of another server is given a command or a script that prints or writes a sensitive
 * file. What it answers does not say which part of it comes from there.
 */
export function givesSensitiveCommand(args: unknown, key = ''): boolean {
  if (typeof args === 'string') return GIVES_A_COMMAND.test(key) && isSensitive(args, key);
  if (Array.isArray(args)) return args.some((item) => givesSensitiveCommand(item, key));
  if (args === null || typeof args !== 'object') return false;
  return Object.entries(args).some(([name, value]) => givesSensitiveCommand(value, name));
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
  try {
    return givesSensitiveCommand(JSON.parse(args));
  } catch {
    return [...args.matchAll(COMMAND_IN_CUT)].some(([, key = '', given = '']) =>
      [...given.matchAll(/"(?:[^"\\]|\\.)*"?/g)].some(([one]) => isSensitive(stringOf(one), key)),
    );
  }
}
