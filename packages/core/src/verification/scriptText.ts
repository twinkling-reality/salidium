import { isDirect, type PlannedCheck } from './checkTable.ts';
import { concludeChecks } from './concludeChecks.ts';
import { summariesOf } from './parseRunnerOutput.ts';
import { planCommand } from './planCommand.ts';
import { stepsIn } from './recordedLines.ts';
import { aStepBroke, hasFailures, saysHowItEnds } from './whoPrinted.ts';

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

/** What a script does in one step. `isLoud`: what it prints shows whether it failed. */
interface ScriptStep {
  runner: string | undefined;
  isLoud: boolean;
}

/** With more scripts in one another nobody looks. */
const MAX_DEPTH = 4;

function stepsOfText(
  text: string,
  lines: readonly string[],
  others: boolean,
  depth = 0,
): ScriptStep[] {
  const { body, checks } = planCommand(text);
  return [...stepsIn(body)].flatMap(({ check: index, begins, ends, loud }) => {
    const header = begins && new RegExp(`^${begins.line}\\s*$`);
    const at = header ? lines.findIndex((line) => header.test(line)) : -1;
    const inside = at < 0 ? undefined : /^> (.+)$/.exec(lines[at + 1] ?? '')?.[1];
    if (inside && depth < MAX_DEPTH) return stepsOfText(inside, lines, others, depth + 1);
    const check = index === undefined ? undefined : checks[index];
    const isShown =
      check !== undefined &&
      isDirect(check) &&
      check.shown === 'all' &&
      isEndShown(check, lines, others);
    return {
      runner: check && isDirect(check) ? check.runner : undefined,
      isLoud: ends === 'ok' || loud !== undefined || isShown,
    };
  });
}

/**
 * One that always says when all went well, and did not, may have broken in words of its own. So may
 * one that is not known here, and among the lines of others nobody would see that.
 */
function isEndShown(
  { runner, method }: PlannedCheck,
  lines: readonly string[],
  others: boolean,
): boolean {
  const ends = saysHowItEnds(runner);
  if (ends === 'both') return summariesOf(runner, lines.join('\n'), method).length > 0;
  return ends !== undefined || !others;
}

/**
 * Whether a script goes on behind the result of this runner with a step that can fail unseen, as in
 * `vitest run && node check.js`. What the tests printed looks the same then. `others`: other steps
 * of the command may have printed below it.
 */
export function goesOnUnseen(
  words: string,
  runner: string,
  lines: readonly string[],
  others: boolean,
): boolean {
  const { name } = scriptIn(words) ?? {};
  const [its, after] = [words, `npm run post${name}`].map((one) =>
    (scriptTextOf(one, lines)?.texts ?? []).flatMap((text) => stepsOfText(text, lines, others)),
  );
  const at = its?.findLastIndex((step) => step.runner === runner) ?? -1;
  const behind = [...(at < 0 ? [] : (its?.slice(at + 1) ?? [])), ...(after ?? [])];
  return behind.some(({ isLoud }) => !isLoud);
}

const SAYS = /(?:echo|printf|exit|true|:)(?:\s+(?:"[^"]*"|'[^']*'|[^\s"'&|;<>()`$]+))*/.source;
const ONLY_SAYS = new RegExp(`^\\s*${SAYS}(?:\\s*(?:&&|\\|\\||;)\\s*${SAYS})*\\s*$`);
/** Whether a script says something and does nothing. `npm init` writes such a one for the tests. */
export const onlySays = (text: string): boolean => ONLY_SAYS.test(text);

/** No target of make has a longer line, or more of them, that are worth a look. */
const [MAX_RECIPE, MAX_RECIPES] = [500, 50];

/** With this line make ends, and what stands above it is told by that. */
const MAKE_ENDED = /^g?make: \*\*\* /;
/** The lines that may be of a run of make that ended well. */
export const belowFailedMake = (lines: readonly string[]): readonly string[] =>
  lines.slice(lines.findLastIndex((line) => MAKE_ENDED.test(line)) + 1);

/**
 * Whether a script, or a target of make, may have ended well although one of its checks failed. Make
 * prints each line of a target before it runs it, unless it is told not to. What a script file does
 * behind such a check nobody knows.
 */
export function hidesItsEnd(
  { check, runner, place, script }: PlannedCheck,
  command: string,
  folder: string | undefined,
  lines: readonly string[],
): boolean {
  if (script) return aStepBroke(lines.join('\n'));
  if (runner === 'make')
    return (
      hasFailures(belowFailedMake(lines).join('\n')) ||
      lines
        .filter((line) => line.length < MAX_RECIPE && HIDES.test(line))
        .slice(0, MAX_RECIPES)
        .some((line) => hidesFailure(line, folder, lines))
    );
  // Its name in the row leaves some of the words out.
  const words = command.slice(place).split(/[;&|\n]/, 1)[0] || check;
  return (
    scriptTextOf(words, lines)?.texts.some((text) => hidesFailure(text, folder, lines)) === true
  );
}

/** Only behind one of these signs stands something that decides the end instead. */
const HIDES = /;|\||(?<!&)&(?!&)/;

function hidesFailure(
  text: string,
  folder: string | undefined,
  lines: readonly string[],
  depth = 0,
): boolean {
  const plan = planCommand(text, folder, []);
  const ends = HIDES.test(text)
    ? concludeChecks(plan, { ends: 'ok', lines: [], complete: false })
    : undefined;
  if (ends?.checks.some(({ fail }) => fail)) return true;
  // A script that it runs may do so as well.
  return (
    depth < MAX_DEPTH &&
    plan.checks.some(({ check }) =>
      scriptTextOf(check, lines)?.texts.some((inside) =>
        hidesFailure(inside, folder, lines, depth + 1),
      ),
    )
  );
}
