import type { ToolInput } from '@salidium/protocol';
import { spend, withinSteps } from '../shell/readingSteps.ts';
import { scriptTexts } from './scriptTexts.ts';
import { folderGiven, inFolder, isCredentialDumpCommand } from './sensitivePaths.ts';
import { touchesSensitiveText } from './sensitiveWrites.ts';

/** The arguments under which the tools of other servers are given a command or a script. */
const GIVES_A_COMMAND = /^(?:cmd|commands?|command_?line|args|argv|input|scripts?|code)$/i;
const GIVES_A_SCRIPT = /^(?:scripts?|code)$/i;
const GIVES_A_PROGRAM = /^(?:cmd|command)$/i;
const GIVES_ITS_WORDS = /^(?:args|argv)$/i;
/** The same in arguments that were cut, as far as the text of the last one goes. */
const COMMAND_IN_CUT =
  /"(cmd|commands?|command_?line|args|argv|input|scripts?|code)"\s*:\s*(?:\[\s*)?((?:"(?:[^"\\]|\\.)*"\s*,\s*)*"(?:[^"\\]|\\.)*)/gi;
/** The argument that says where the command runs. */
const GIVES_A_FOLDER = /^(?:cwd|(?:work(?:ing)?_?)?dir(?:ectory)?|folder)$/i;
/** What starts a program from a script, in any language. */
const STARTS_A_PROGRAM =
  /exec|spawn|popen|subprocess|child_process|shell|system|terminal|passthru|getoutput|%x|process\.start|invoke-expression|start-process|send_?(?:keys|line|text)|\b(?:sh|bash|zsh|zx|qx|iex|run|run_?(?:cmd|command|process)\w*|call|check_\w+|commands?|cmd|processbuilder|fork)\b|\$\s*`/i;
const OPENS_A_FILE = /open|read|load|path|file|\bfs\b|\bcat\b/i;
/** `'export'`, which is the name of a button or a column as well. */
const LONE_WORD = /(["'])\w+\1/g;

/** What an argument of this name can run: its text, and each text of a script. */
function commandsOf(text: string, key: string): string[] {
  if (!GIVES_A_SCRIPT.test(key)) return isOnlyAWord(text) ? [] : [text];
  spend(text.length);
  const opensAFile = OPENS_A_FILE.test(text);
  // Read as a command, `('env')` would print the environment. Only what starts a program does that.
  const told = STARTS_A_PROGRAM.test(text)
    ? text
    : text.replace(LONE_WORD, (word) =>
        opensAFile && !isCredentialDumpCommand(word.slice(1, -1)) ? word : '""',
      );
  // In what language it is written is not known, so each of its texts is asked alone.
  return [told, ...scriptTexts(told)];
}

/** `credentials`, which would be a file only behind a program. */
const isOnlyAWord = (text: string) => /^\w+$/.test(text) && !isCredentialDumpCommand(text);

const quoted = (word: string) =>
  /^[\w./:=@~+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** A program with the list of its arguments is one command. A single word of it says nothing. */
function commandsOfList(words: readonly string[]): string[] {
  if (words.length < 2) return words.flatMap((word) => commandsOf(word, ''));
  return [words.map(quoted).join(' '), ...words.filter((word) => !/^\w+$/.test(word))];
}

const isList = (args: unknown): args is string[] =>
  Array.isArray(args) && args.length > 0 && args.every((one) => typeof one === 'string');

function commandsIn(args: unknown, key = '', found: string[] = []): string[] {
  const add = (commands: string[]) => {
    for (const one of commands) found.push(one);
  };
  if (typeof args === 'string') {
    if (GIVES_A_COMMAND.test(key)) add(commandsOf(args, key));
  } else if (isList(args) && !GIVES_A_SCRIPT.test(key) && !/^commands$/i.test(key)) {
    if (GIVES_A_COMMAND.test(key)) add(commandsOfList(args));
  } else if (Array.isArray(args)) for (const item of args) commandsIn(item, key, found);
  else if (args !== null && typeof args === 'object') {
    const entries = Object.entries(args);
    const program = entries.find(([name]) => GIVES_A_PROGRAM.test(name));
    const words = entries.find(([name]) => GIVES_ITS_WORDS.test(name));
    const isOne =
      typeof program?.[1] === 'string' && (isList(words?.[1]) || typeof words?.[1] === 'string');
    if (isOne) {
      const [first, rest] = [program[1] as string, words?.[1] as string | string[]];
      add(typeof rest === 'string' ? [`${first} ${rest}`] : commandsOfList([first, ...rest]));
    }
    for (const [name, value] of entries)
      if (!isOne || (name !== program[0] && name !== words?.[0])) commandsIn(value, name, found);
  }
  return found;
}

/** The folders that arguments name, also in the options of a command or in one of several. */
const foldersIn = (args: unknown): string[] =>
  Object.entries(Object(args)).flatMap(([key, value]) => {
    if (typeof value !== 'string') return foldersIn(value);
    return GIVES_A_FOLDER.test(key) ? folderGiven(value) : [];
  });

/**
 * Whether a tool of another server is given a command or a script that prints or writes a sensitive
 * file. What it answers does not say which part of it comes from there.
 */
export function givesSensitiveCommand(args: unknown): boolean {
  try {
    const length = JSON.stringify(args)?.length ?? 0;
    return withinSteps(length, () => {
      const commands = commandsIn(args);
      if (commands.length === 0) return false;
      const [first, ...others] = new Set(foldersIn(args));
      return [first, ...others].some((folder) =>
        inFolder(folder, () => touchesSensitiveText(commands)),
      );
    });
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
      [...args.matchAll(COMMAND_IN_CUT)].flatMap(([, key = '', given = '']) => {
        const texts = [...given.matchAll(/"(?:[^"\\]|\\.)*"?/g)].map(([one]) => stringOf(one));
        return [...commandsOfList(texts), ...texts.flatMap((text) => commandsOf(text, key))];
      }),
    );
  }
  return givesSensitiveCommand(whole);
}
