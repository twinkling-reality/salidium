import { plannedChecks } from '../verification/classifyCommand.ts';

// The steps around a check in its command, to say what they did and to run the check again.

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
