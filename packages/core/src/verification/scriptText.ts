import { concludeChecks } from './concludeChecks.ts';
import { planCommand } from './planCommand.ts';

/*
 * What npm and pnpm print before a script: its name, and below it its text.
 *
 *   > shop@1.0.0 test
 *   > vitest run || true
 *
 * Without a version it is `> test`, and pnpm adds the folder: `> shop@1.0.0 test /work/shop`. The
 * text tells what the end of the command cannot: whether the script checks anything, and whether it
 * ends well although its check failed.
 */

/** The name of the script in the words of a command, and whether it is told to print no such lines. */
function scriptIn(words: string): { name: string; isSilent: boolean } | undefined {
  const [, manager, rest = ''] = /^(?:\w+=\S* )*(npm|pnpm) (.*)$/s.exec(words.trim()) ?? [];
  if (!manager) return undefined;
  const [, name] =
    /(?:^|\s)run(?:-script)?\s+(?:-\S+\s+)*([\w:.-]+)/.exec(rest) ??
    /(?:^|\s)(test|start|build|lint|typecheck|check)\b/.exec(rest) ??
    [];
  const isSilent = /(?:^|\s)(?:-s|--silent|--loglevel\S*)(?:\s|$)/.test(rest);
  return name === undefined ? undefined : { name, isSilent };
}

export interface ScriptText {
  /** The manager says which script it begins, unless it was told not to. */
  isSilent: boolean;
  /** One text for each time that the script began. A manager of several packages prints it shorter. */
  texts: string[];
  /** The lines in which it began. */
  begins: number[];
}

/** What stands in these lines of the script that the words run. */
export function scriptTextOf(words: string, lines: readonly string[]): ScriptText | undefined {
  const { name, isSilent } = scriptIn(words) ?? {};
  if (name === undefined || isSilent === undefined) return undefined;
  const sign = name.replaceAll('.', '\\.');
  const begins = new RegExp(`^> (?:\\S*@[^\\s@]* )?${sign}(?: /.*)?$`);
  const inPackage = new RegExp(`^\\S+ ${sign}\\$ (.+)$`);
  const found = lines.flatMap((line, at) => {
    if (begins.test(line)) return { at, text: /^> (.+)$/.exec(lines[at + 1] ?? '')?.[1] ?? '' };
    const text = inPackage.exec(line)?.[1];
    return text === undefined ? [] : { at, text };
  });
  return { isSilent, texts: found.map(({ text }) => text), begins: found.map(({ at }) => at) };
}

const SAYS = /(?:echo|printf|exit|true|:)(?:\s+(?:"[^"]*"|'[^']*'|[^\s"'&|;<>()`$]+))*/.source;
const ONLY_SAYS = new RegExp(`^\\s*${SAYS}(?:\\s*(?:&&|\\|\\||;)\\s*${SAYS})*\\s*$`);
/** Whether a script says something and does nothing. `npm init` writes such a one for the tests. */
export const onlySays = (text: string): boolean => ONLY_SAYS.test(text);

/** Whether a script may end well although one of its checks failed. */
export function hidesFailure(text: string, cwd: string | undefined): boolean {
  // Only behind one of these signs stands something that decides the end instead.
  if (!/;|\||(?<!&)&(?!&)/.test(text)) return false;
  const ends = concludeChecks(planCommand(text, cwd, []), {
    ends: 'ok',
    lines: [],
    complete: false,
  });
  return ends?.checks.some(({ fail }) => fail) ?? false;
}
