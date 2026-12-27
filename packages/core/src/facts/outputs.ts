import type { Run, StoredEvent } from '@salidium/protocol';
import type { RunState, Verification } from '../state/runState.ts';
import { standsApart } from '../verification/judgeRuns.ts';
import {
  addSummaries,
  parseRunnerSummaries,
  printedFailure,
  type RunnerSummary,
  stripAnsi,
} from '../verification/parseRunnerOutput.ts';
import { keptOf, lastPrinted, type Told } from './told.ts';

// What a failed run printed, up to its result. A command can print much more after its check, and
// then the end of its output says nothing about the failure.

/** So many characters stand on the page. The judge keeps as many, those at the end of the output. */
export const PRINTED = 800;
/** So many long outputs of one session are read. */
const OUTPUTS = 20;

export type Printed = Omit<NonNullable<Run['printed']>, 'more' | 'withheld'>;

/** Lines below a result that belong to it: what package managers say of the failure. */
const BELOW: readonly RegExp[] = [
  /^\s*(?:$|\[?ELIFECYCLE|npm (?:ERR!|error) |error Command failed|info Visit|ERROR: Coverage for )/,
  /^(?:g?make(?:\[\d+\])?: \*\*\*|error: (?:test|script|\d+ targets?) )/,
  // pnpm names the folder of the package and its script.
  /^\s*(?:Failed$|\/\S+:$|\[?ERR_PNPM|Exit status \d)/,
];
/** What one program prints below its numbers. Some give the reasons only there. */
const BELOW_OF: Readonly<Record<string, RegExp>> = {
  vitest: /^\s+(?:Tests|(?:Type )?Errors|Start at|Duration)\s/,
  jest: /^(?:Snapshots:|Time:|Ran all test suites)/,
  'node-test': /^(?:\s|✖ |test at |[ℹ#] )/,
  mocha: /^\s/,
  playwright: /^(?:\s|To open last HTML report run:)/,
  rspec: /^(?:Failed examples:|rspec )/,
  mix: /^Randomized with seed /,
  go: /^(?:\s|--- |=== |ok\s|FAIL|PASS|\?\s|exit status |panic: )/,
  cargo: /^(?:\s|\d+ *\||(?:error|warning)(?:\[\w+\])?:|For more information|Some errors have)/,
  swift: /^(?:\s|\S+: (?:error|warning|note):|error:|warning:)/,
  maven: /^\[(?:INFO|ERROR|WARNING)\]/,
  astro: /^- \d+ (?:warning|hint)/,
  tsc: /^(?:\s|\d+\s|Found \d+ errors?|Errors\s+Files)/,
  eslint: /^\s+\d+ errors? and /,
  biome: /^(?:\s|(?:check|lint|format|ci) ━)/,
};
/** What a package manager puts in front of each line, when it runs a script in several packages. */
const PACKAGE = /^[\w@./-]+ [\w:-]+: /;

/**
 * The number of lines up to the result of a failed run. The judge says what the result is and not
 * where it stands, so he is asked about the beginning of the output, longer or shorter, until one
 * line more gives the result. `earlier`: so many runs of the command before it have the same one.
 * Undefined: he reads none.
 */
function linesToResult(
  { runner, method, counts, caveats }: Verification,
  text: string,
  lines: readonly string[],
  earlier: number,
): { end: number; by?: string } | undefined {
  if (!runner) return undefined;
  if (caveats.includes('failure-printed')) {
    const { at } = printedFailure(text) ?? {};
    if (at === undefined) return undefined;
    // The words of the failure can begin with empty lines.
    const before = at + text.slice(at).search(/\S/);
    return { end: text.slice(0, before).split('\n').length };
  }
  const wanted = JSON.stringify(counts);
  const isIt = (one: RunnerSummary | undefined) =>
    one?.outcome === 'fail' && JSON.stringify(one.counts) === wanted;
  const readAt = (count: number) =>
    parseRunnerSummaries(runner, lines.slice(0, count).join('\n'), method);
  const all = readAt(lines.length);
  // The result of one run, or what several runs give together.
  const isOne = all.filter(isIt).length > earlier;
  const by = (isOne ? all[0] : [addSummaries(all)].find(isIt))?.runner;
  if (!by) return undefined;
  let [without, end] = [0, lines.length];
  while (end - without > 1) {
    const middle = Math.floor((without + end) / 2);
    const read = readAt(middle);
    if (isOne ? read.filter(isIt).length > earlier : isIt(addSummaries(read))) end = middle;
    else without = middle;
  }
  return { end, by };
}

/**
 * What the page shows of the output of a failed run: the end of it, or the lines that end with the
 * result when more was printed after that.
 */
export function printedUpTo(is: Verification, output: string, earlier = 0): Printed {
  const upTo = (text: string) => lastPrinted(text.slice(-PRINTED), text.length > PRINTED);
  const text = stripAnsi(output);
  if (text.length <= PRINTED) return upTo(text);
  const lines = text.split('\n');
  const result = linesToResult(is, text, lines, earlier);
  if (!result) return upTo(text);
  let { end } = result;
  const forms = [...BELOW, BELOW_OF[result.by ?? '']];
  const isBelow = (line = '') =>
    forms.some((form) => form?.test(line) || form?.test(line.replace(PACKAGE, '')));
  while (end < lines.length && isBelow(lines[end])) end += 1;
  if (!lines.slice(end).join('').trim()) return upTo(text);
  return { ...upTo(lines.slice(0, end).join('\n').trimEnd()), rest: true };
}

/**
 * Adds to what is told what the failed runs printed up to their results, where the state has only
 * the end of a long output. `read` gives one entry of the session by its number. What was read once
 * is not read again.
 */
export function readOutputs(
  state: RunState,
  told: Told,
  read: (seq: number) => Iterable<StoredEvent>,
): void {
  const known = told.outputs ?? new Map<string, Printed>();
  const outputs = new Map<string, Printed>();
  const newer = new Set<string>();
  for (const is of state.verifications.toReversed()) {
    if (standsApart(is)) continue;
    const check = `${is.check ?? is.command}\n${is.folder}`;
    const hasFailed = is.outcome === 'fail' || is.caveats.includes('failure-not-attributed');
    if ((is.outcome === 'unknown' && !hasFailed) || newer.has(check)) continue;
    newer.add(check);
    if (!hasFailed || !is.printed?.cut) continue;
    const printed = known.get(is.id) ?? printedOf(state, is, read(is.seq));
    if (printed) outputs.set(is.id, printed);
    if (outputs.size === OUTPUTS) break;
  }
  told.outputs = outputs;
}

function printedOf(state: RunState, is: Verification, events: Iterable<StoredEvent>) {
  const event = [...events].find(({ seq }) => seq === is.seq);
  const output =
    event?.kind === 'tool.failed'
      ? event.errorExcerpt
      : event?.kind === 'tool.completed' && event.result?.kind === 'command'
        ? event.result.outputExcerpt
        : undefined;
  if (output === undefined) return undefined;
  const counts = JSON.stringify(is.counts);
  const runs = state.verifications.filter(({ callId }) => callId === is.callId);
  const earlier = runs
    .slice(0, runs.indexOf(is))
    .filter((one) => one.runner === is.runner && JSON.stringify(one.counts) === counts);
  return printedUpTo(is, keptOf(output).text, earlier.length);
}
