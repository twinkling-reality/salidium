import { type PassSaid, withoutSettings } from '@salidium/core/facts';
import type { Apart, Run, ShortRun } from '@salidium/protocol';

const KINDS: ReadonlyArray<[of: RegExp, kind: string]> = [
  [/\b(?:tsc|vue-tsc|mypy|pyright|type-?check|ty check)\b/i, 'Type check'],
  [/\b(?:eslint|biome|oxlint|ruff|clippy|golangci-lint|stylelint|lint)\b/i, 'Lint'],
  [/\b(?:prettier|format|fmt)\b/i, 'Format check'],
  [
    /\b(?:vitest|jest|mocha|ava|pytest|unittest|playwright|cypress|rspec|phpunit|ctest|tests?|spec|e2e)\b/i,
    'Tests',
  ],
  [/\b(?:build|compile|webpack|vite|make)\b/i, 'Build'],
];

/** What a check is, in a word that does not need its command: tests, a type check, lint, a build. */
export function kindOf(check: string): string {
  const name = withoutSettings(check);
  return KINDS.find(([of]) => of.test(name))?.[1] ?? 'Check';
}

export const many = (n: number, what: string) =>
  `${n.toLocaleString('en-US')} ${what}${n === 1 ? '' : 's'}`;

/** What a check is called in a line. One of an unknown kind keeps the name that its project gave it. */
export const calledOf = (check: string) => {
  const kind = kindOf(check);
  return kind === 'Check' ? withoutSettings(check) : kind;
};

const SAID = { tests: 'Tests', typecheck: 'Type check', build: 'Build', lint: 'Lint' } as const;

/**
 * The run of which an answer says that it passed. Undefined where more than one can be meant: the
 * number of tests may tell them apart, and nobody guesses.
 */
export function runOfSaid({ kind, count }: PassSaid, runs: readonly Run[]): Run | undefined {
  const own = kind ? runs.filter(({ check }) => kindOf(check) === SAID[kind]) : runs;
  const same = count ? own.filter(({ counts }) => counts?.passed === count) : [];
  const [run, another] = same.length ? same : own;
  return another ? undefined : run;
}

/** The word behind one of these is its value, and nothing that was tested. */
const WITH_VALUE =
  /^(?:-[cgkmnopt]|--(?:config|dir|env-file|exclude|filter|grep|import|marker|max-?workers|name|output(?:-?file)?|project|reporters?|require|retries|retry|root|setup-?files?|shard|test-?name-?pattern|timeout|workers|workspace))$/i;
/** A program that runs tests, or a script with the name of all of them. */
const RUNNER =
  /^(?:tests?|vitest|jest|mocha|ava|pytest|unittest|playwright|cypress|rspec|phpunit|ctest|node|python[\d.]*)$/;
/** Where the next command begins, or where the output goes. */
const ENDS = /^\d*[|&;<>]/;
const lastPart = (path: string) => path.replace(/\/+$/, '').replace(/^.*\//, '');

/** The file, the folder or the script that a run names, when it ran a part of the checks only. */
export function scopeOf({ part, command }: Pick<Run, 'part' | 'command'>): string | undefined {
  if (!part) return undefined;
  const all = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  const isNamed = (word: string, at: number) =>
    !word.startsWith('-') && !WITH_VALUE.test(all[at - 1] ?? '');
  const words = all.filter(isNamed).map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
  const files = words.filter((word) =>
    /[\w-]\.(?:[cm]?[jt]sx?|py|rb|go|rs|php|java|kt|swift|cs|exs?)\b/.test(word),
  );
  const [file] = files;
  if (file && files.length === 1) return lastPart(file);
  if (files.length > 1) return `${files.length} files`;
  const behind = words.includes('run') ? words.slice(words.indexOf('run') + 1) : [];
  const end = behind.findIndex((word) => ENDS.test(word));
  const own = end < 0 ? behind : behind.slice(0, end);
  const name = own.find((word) => /^(?:\.\/)?[a-z@][\w@:./-]*$/i.test(word) && !RUNNER.test(word));
  return name && lastPart(name);
}

/** Nobody knows whether it was this check that failed, or another step of the same command. */
export const isUnsure = ({ among, amongStep }: Pick<Run, 'among' | 'amongStep'>) =>
  among !== undefined || amongStep !== undefined;

/** What is said of such a run. Where another step may have failed too, perhaps no check did. */
export const unsureOf = (run: Run | ShortRun): string => {
  if (!run.amongStep) return 'One of the checks failed';
  return run.among?.length ? 'One of the checks may have failed' : endOf(run);
};

/** Why the numbers that stand at a run may be those of another step of its command. */
const OF_ANOTHER: ReadonlySet<Run['why']> = new Set<Run['why']>([
  'result-shared',
  'failure-shared',
  'maybe-skipped',
]);

/** That it failed is recorded: by how it ended, or by the failed tests that it printed before. */
export const hasFailed = (run: Run | ShortRun): boolean =>
  !isUnsure(run) &&
  (run.end === 'failed' ||
    (run.end === 'unknown' &&
      Boolean(run.counts?.failed) &&
      !run.conflict &&
      !OF_ANOTHER.has(run.why)));

/** It passed, or what it printed shows that all of its tests did. */
export const hasPassed = ({ end, why, counts }: Run | ShortRun): boolean =>
  end === 'passed' || (end === 'unknown' && why === 'tests-only' && Boolean(counts?.passed));

/** How one check ended, in the few words of a line. What limits that stands in it. */
export function endOf(run: Run | ShortRun): string {
  const { check, counts } = run;
  const called = calledOf(check);
  if (isUnsure(run)) return `${called} may have failed`;
  const isBad = hasFailed(run);
  if (!isBad && !hasPassed(run)) return `${called}, no result recorded`;
  const n = isBad ? counts?.failed : counts?.passed;
  const what = kindOf(check) === 'Tests' && n ? many(n, 'test') : called;
  const scope = scopeOf(run);
  return `${what} ${isBad ? 'failed' : 'passed'}${scope ? ` in ${scope}` : ''}`;
}

/** The same of a check that ran on other files than those that the agent left. */
export function endOfApart({ kind, run, file = '', on }: Apart): string {
  const name = file.slice(file.lastIndexOf('/') + 1);
  const how = {
    trial: `with a temporary change in ${name}`,
    stash: 'with the changes put aside',
    other: `on ${on ?? 'another branch'}`,
  }[kind];
  return `${endOf(run)} ${how}`;
}
