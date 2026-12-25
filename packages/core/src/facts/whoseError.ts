import type { Verification } from '../state/runState.ts';
import { plannedChecks } from '../verification/classifyCommand.ts';
import { stripAnsi } from '../verification/parseRunnerOutput.ts';

// Whose error a command reported, when a check of it printed no result that the judge reads.

/** A check that is put into a command, because the judge says of a check what stands around it. */
export const PROBE = 'npm test';

/** What stands between two steps, unless it is a part of a text. A line goes on behind the first ones. */
const JOINTS = /(\|\||&&|\|)\s*|[;\n]/g;
/** So many of them are looked at. What stands behind them is one more step, that may have failed. */
const LOOKED_AT = 40;
/** The judge takes long for thousands of steps. A command with more is not read again. */
const READ = 1_000;
/** Programs that only print what a pipe gives them. */
const ONLY_PRINTS = /^&?\s*(?:cat|head|sed|tail|tee)(?=\s|$)/;
/** Steps that always end well, comments, and the ends of blocks. */
const ENDS_WELL = /^(?:(?:echo|printf|true|:)(?=[\s)}]|$)|#|(?:(?:done|fi|esac)\b|[\s)}])*$)/;

/** A step behind a check. `joint`: where the sign stands that separates it from what is before. */
export interface Step {
  joint: number;
  from: number;
  to: number;
  /** 'otherwise': it runs only when what stands before it failed. */
  runs: 'then' | 'otherwise' | 'as a pipe that prints';
  endsWell: boolean;
}

/** Whether a command has so many steps that nobody asks the judge about all of it once more. */
export const isEndless = (whole: string): boolean => [...whole.matchAll(JOINTS)].length > READ;

/**
 * The steps behind the check that stands at this place of a command. The judge tells a step from a
 * part of a text, and he knows what follows `||`. So one more check is put before each of them, in
 * its brackets, and what he says of that one holds for the step.
 */
export function stepsBehind(whole: string, place: number): Step[] {
  const all = [...whole.matchAll(JOINTS)];
  const behind = all.filter(({ index }) => index > place);
  const joints = behind.slice(0, all.length - behind.length > READ ? 0 : LOOKED_AT);
  const end = behind[joints.length]?.index;
  const rest: Step[] =
    end === undefined || !whole.slice(end).trim()
      ? []
      : [{ joint: end, from: end, to: whole.length, runs: 'then', endsWell: false }];
  if (!joints.length) return rest;
  let probed = '';
  let done = 0;
  const begins = joints.map(({ 0: joint, 1: mark, index }) => {
    const from = index + joint.length;
    probed += whole.slice(done, from);
    const brackets = /^[ \t({]*/.exec(whole.slice(from, from + 100))?.[0] ?? '';
    const at = probed.length + brackets.search(/\S|$/);
    // The word that ends a text has its line for itself.
    probed += `${brackets}${PROBE}${joint === '\n' ? '\n' : '; '}`;
    done = from + brackets.length;
    return { mark, index, from, at };
  });
  const found = new Map(
    plannedChecks(probed + whole.slice(done, end)).map((check) => [check.place, check]),
  );
  const steps = begins.flatMap(({ at, ...one }) => {
    const check = found.get(at);
    return check ? [{ ...one, otherwise: check.maybeSkipped }] : [];
  });
  const known = steps.map(({ mark, index, from, otherwise }, n): Step => {
    const to = steps[n + 1]?.index ?? end ?? whole.length;
    const text = whole.slice(from, to);
    const prints = mark === '|' && ONLY_PRINTS.test(text);
    return {
      joint: index,
      from,
      to,
      runs: otherwise ? 'otherwise' : prints ? 'as a pipe that prints' : 'then',
      endsWell: ENDS_WELL.test(text.trim()),
    };
  });
  return [...known, ...rest];
}

/**
 * The steps that had to end well before the check at this place ran, back to the one at `after`,
 * which did.
 */
export function stepsBefore(whole: string, place: number, after?: number): string[] {
  const behind = stepsBehind(whole, after ?? -1);
  const steps = [{ joint: 0, from: 0 }, ...behind].filter(({ from }) => from <= place);
  const needs = steps.findLastIndex(
    ({ joint, from }, n) => n === 0 || whole.slice(joint, from).trim() !== '&&',
  );
  const texts = steps.map(({ from }, n) => whole.slice(from, steps[n + 1]?.joint));
  return texts.slice(Math.max(needs, after === undefined ? 0 : 1), -1);
}

/** What begins a block or a text that goes on behind it, and a step that runs beside the next. */
const GOES_ON =
  /<<|`|(?<![&<>|])&(?![&>])|(?:^|[;&|({\n])\s*(?:if|for|while|until|case|select|function)\s/;
const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;

const withoutTexts = (command: string) => command.replace(QUOTED, '""');

/** Where a step begins to print into a file. */
const PRINTS_INTO = /(?:(?<=\s)\d|&)?>/;

/** One step as far as it says what is run, without the file that it prints into. */
export function withoutTarget(step: string): string {
  const at = step.replace(QUOTED, (text) => 'x'.repeat(text.length)).search(PRINTS_INTO);
  return withoutEnds((at < 0 ? step : step.slice(0, at)).trimEnd());
}

/** A question whose answer a command puts into its own words. */
const ONLY_ASKS =
  /^\s*(?:git (?:rev-parse|diff|ls-files)|pwd|date|dirname|cat|ls|find|grep)(?=\s|$)[^;&|<>]*$/;

/** Whether a command puts into its own words what others print that may do more than to answer. */
export function runsForWords(command: string): boolean {
  // Between single quotes nothing is run.
  const text = command.replace(QUOTED, (quoted) => (quoted.startsWith("'") ? '' : quoted));
  const asked = text.replace(/\$\(([^()`$]*)\)/g, (whole, inner) =>
    ONLY_ASKS.test(inner) ? '' : whole,
  );
  return /\$\((?!\()|`/.test(asked);
}

/** Whether a text in quotes goes on behind a piece of a command. */
export const goesOnInQuotes = (piece: string): boolean => /["']/.test(piece.replace(QUOTED, ''));

/** Whether a piece of a command holds both ends of each of its brackets. */
export function hasBothEnds(piece: string): boolean {
  const open: string[] = [];
  for (const mark of withoutTexts(piece).match(/[(){}]/g) ?? [])
    if (mark === '(' || mark === '{') open.push(mark === '(' ? ')' : '}');
    else if (open.pop() !== mark) return false;
  return !open.length;
}

/** Whether a piece of a command can stand alone. Where a block begins in it, nobody knows. */
export const standsAlone = (piece: string): boolean =>
  !GOES_ON.test(withoutTexts(piece)) && hasBothEnds(piece);

/** So much of one step is read. */
export const STEP = 2_000;

/**
 * The step at this place of a command as it was typed, without the words and brackets of a block that
 * stand around it. `more`: it is longer.
 */
export function stepAt(whole: string, place: number): { text: string; more: boolean } {
  const read = whole.slice(place, place + STEP);
  const [next] = stepsBehind(read, 0);
  const text = read.slice(0, next?.joint).trim();
  return {
    text: withoutEnds(text.replace(/^(?:[\s({]|(?:do|then|else)\s)+/, '')),
    more: !next && whole.length > place + STEP,
  };
}

/** A step without the brackets behind it that end its block. More than a few are no block. */
function withoutEnds(step: string): string {
  let text = step;
  for (let n = 0; n < 9 && /[)}]$/.test(text) && !hasBothEnds(text); n += 1)
    text = text.slice(0, -1).trimEnd();
  return text;
}

/** A command without the steps behind a check that cannot have failed in its place. */
export function withoutOthers(whole: string, place: number): string {
  let left = whole;
  for (const { from, to, runs } of stepsBehind(whole, place))
    if (runs !== 'then') left = left.slice(0, from).padEnd(to) + left.slice(to);
  return left;
}

/**
 * What a check of each kind prints when it fails, in forms that are no result for the judge.
 * `own`: only a check of this kind prints it, so it says whose error it was. `common`: others print
 * it too, so it says that only when none of them ran behind the check. `any`: what a hook of Git and
 * a server behind `git push` print as well. A build has no words of its own, because what is deployed
 * or documented behind it is often built once more. Of a linter only the sum is its own: several
 * print the same line for a fault, and often a second one runs behind the first.
 */
const SIGNS: Partial<
  Record<Verification['method'], { own?: RegExp; common: RegExp; any?: RegExp }>
> = {
  test: {
    own: /^[ \t]*(?:Test Suites|Tests): .*\b[1-9]\d* failed\b|\b[1-9]\d* failed, \d+ passed\b|\btests? completed, [1-9]\d* failed\b|\bTest failed\. +See above/im,
    common:
      /(?:^|[=,:(|])[ \t]*[1-9]\d* (?:tests? |suites? )?(?:failed|failing|failures?)\b|\b[1-9]\d* errors? in [\d.]+ ?s/im,
    any: /\bAssertionError\b/,
  },
  build: {
    common:
      /\bFailed to compile\b|\berror during build\b|^[^\w\n]{0,20}build fail(?:ed|ure)\b|\bwith [1-9]\d* errors?\b|\berror TS\d+:|[✘X] \[ERROR\] |^\S+\.go:\d+:\d+: /im,
    any: /\bRollupError\b|\[ERROR\] /,
  },
  typecheck: {
    own: /\berror TS\d+:|\bFound [1-9]\d* errors? in [1-9]\d* files? \(checked /i,
    common: /\bFound [1-9]\d* (?:type )?errors?\b/i,
  },
  lint: {
    own: /(?:^|\s)[1-9]\d* problems? \([1-9]\d* errors?\b/i,
    common:
      /\bFound [1-9]\d* (?:errors?|issues?|problems?)\b|(?:^|\s)[1-9]\d* (?:problems?\b|offenses?\b|issues?:)|^\S+:\d+:\d+: [A-Z]{1,4}\d{2,4}\b|\bCode style issues\b|\bOops! Something went wrong!/im,
  },
};
/** A script or a target that failed, with its name. */
const NAMED =
  /^npm (?:ERR!|error) Lifecycle script [`'"]([\w:./-]+)|^g?make(?:\[\d+\])?: \*\*\* \[(?:[^\]\s]+: )?([\w./-]+)\] Error/gim;
const GIT = /^[\s({]*git\s/;
/** Steps that print none of these words. What a file holds, `cat` prints too. */
const QUIET = /^[\s({]*(?:ls|pwd|which|type|sleep|date|cd|pushd|popd)(?=[\s)}]|$)/;
/** What stands in an output when a hook of Git failed. A hook runs checks of its own. */
const HOOK =
  /\bhusky\b|\blefthook\b|\blint-staged\b|\bhook id: |\bpre-(?:commit|push) (?:hook|script)\b/i;

/** Whether an output says itself that this check failed. `behind`: the steps that ran after it. */
export function saysItFailed(
  { method, check = '' }: Pick<Verification, 'method' | 'check'>,
  output: string,
  behind: readonly string[],
): boolean {
  const text = stripAnsi(output);
  if (HOOK.test(text) && behind.some((step) => GIT.test(step))) return false;
  const names = [...text.matchAll(NAMED)].map(([, script, target]) => script ?? target);
  if (check.split(/\s+/).some((word) => names.includes(word))) return true;
  const { own, common, any } = SIGNS[method] ?? {};
  if (own?.test(text)) return true;
  const others = behind.filter((step) => !QUIET.test(step));
  if (!others.length && any?.test(text)) return true;
  return (others.every((step) => GIT.test(step)) && common?.test(text)) || false;
}

/** Steps that ask whether something is there. When it is not, they can end without a word. */
const ASKS = /^[\s({]*(?:ls|which|type|command|hash)\s/;
/** What the shell says of a file or a program, and what small programs say. */
const MISSES = /^(?:no such file or directory|not found|file exists|permission denied)\b/i;

/**
 * Whether an output shows that this step ended with an error and that nothing ran behind it: its
 * last line is the complaint of this step, or it is empty and the step asked for something.
 */
export function complained(step: string, output: string): boolean {
  const lines = stripAnsi(output.slice(-2_000)).trim().split('\n');
  const last = lines.at(-1)?.trim() ?? '';
  if (!last || /^Exit code \d+$/.test(last)) return ASKS.test(step);
  const [program = '', ...words] = step
    .trim()
    .replace(/^[\s({]+/, '')
    .split(/\s+/);
  // `ls: a: No such file`, `bash: line 1: a: No such file`, `zsh:source:1: no such file: a`
  const said = last.split(':').map((part) => part.trim());
  if (said.slice(0, 3).includes(program)) return true;
  return words.some((word) => {
    const at = said.indexOf(word);
    return last === `${word} not found` || (at >= 0 && MISSES.test(said[at + 1] ?? ''));
  });
}

/** A step that only goes to a folder. The shell says so when it is not there. */
export const goesToFolder = (step: string): boolean =>
  /^[\s({]*(?:cd|pushd|popd)(?=[\s)}]|$)/.test(step);

/** A folder that a command went to and that is not there. What stands behind that step never ran. */
const NO_FOLDER =
  /(?:^|[\s:])(?:cd|pushd|popd):(?:\d+:)? (?:(?:no such file or directory|not a directory|permission denied|string not in pwd): .+|directory stack empty|.+: (?:no such file or directory|not a directory|permission denied))\s*(?:Shell cwd was reset to .*)?\s*$/i;

/** Whether an output ends with the word of the shell that it could not go to a folder. */
export const wentNowhere = (output: string): boolean =>
  NO_FOLDER.test(stripAnsi(output.slice(-600)));
