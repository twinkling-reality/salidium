import { isDirect } from './checkTable.ts';
import { concludeChecks } from './concludeChecks.ts';
import { planCommand } from './planCommand.ts';
import { stepsIn } from './recordedLines.ts';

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

/** What a script does in one step. `isLoud`: when it fails, that is seen in what it prints. */
interface ScriptStep {
  runner: string | undefined;
  isLoud: boolean;
}

/** With more scripts in one another nobody looks. */
const MAX_DEPTH = 4;

function stepsOfText(text: string, lines: readonly string[], depth = 0): ScriptStep[] {
  const { body, checks } = planCommand(text);
  return [...stepsIn(body)].flatMap(({ check: index, begins, ends, loud }) => {
    const header = begins && new RegExp(`^${begins.line}\\s*$`);
    const at = header ? lines.findIndex((line) => header.test(line)) : -1;
    const inside = at < 0 ? undefined : /^> (.+)$/.exec(lines[at + 1] ?? '')?.[1];
    if (inside && depth < MAX_DEPTH) return stepsOfText(inside, lines, depth + 1);
    const check = index === undefined ? undefined : checks[index];
    const isShown = check !== undefined && isDirect(check) && check.shown === 'all' && !check.muted;
    return {
      runner: check && isDirect(check) ? check.runner : undefined,
      isLoud: ends === 'ok' || loud !== undefined || isShown,
    };
  });
}

/**
 * Whether a script goes on behind the result of this runner with a step that can fail unseen, as in
 * `vitest run && node check.js`. What the tests printed looks the same then.
 */
export function goesOnUnseen(words: string, runner: string, lines: readonly string[]): boolean {
  const { name } = scriptIn(words) ?? {};
  const [its, after] = [words, `npm run post${name}`].map((one) =>
    (scriptTextOf(one, lines)?.texts ?? []).flatMap((text) => stepsOfText(text, lines)),
  );
  const at = its?.findLastIndex((step) => step.runner === runner) ?? -1;
  const behind = [...(at < 0 ? [] : (its?.slice(at + 1) ?? [])), ...(after ?? [])];
  return behind.some(({ isLoud }) => !isLoud);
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
