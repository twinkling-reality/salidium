import type { Run } from '@salidium/protocol';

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
  return KINDS.find(([of]) => of.test(check))?.[1] ?? 'Check';
}

export const many = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** What a check is called in a line. One of an unknown kind keeps the name that its project gave it. */
export const calledOf = (check: string) => {
  const kind = kindOf(check);
  return kind === 'Check' ? check : kind;
};

/** The file or the script that a run names, when it ran a part of the checks only. */
export function scopeOf({ part, command }: Pick<Run, 'part' | 'command'>): string | undefined {
  if (!part) return undefined;
  const words = command.split(/\s+/).filter((word) => !word.startsWith('-'));
  const files = words.filter((word) =>
    /[\w-]\.(?:[cm]?[jt]sx?|py|rb|go|rs|php|java|kt|swift|cs|exs?)\b/.test(word),
  );
  const [file] = files;
  if (file && files.length === 1) return file.slice(file.lastIndexOf('/') + 1);
  if (files.length > 1) return `${files.length} files`;
  return /\brun\s+([\w:.-]+)/.exec(command)?.[1];
}

/** Nobody knows whether it was this check that failed, or another step of the same command. */
export const isUnsure = ({ among, amongStep }: Pick<Run, 'among' | 'amongStep'>) =>
  among !== undefined || amongStep !== undefined;

/** How one check ended, in the few words of a line. What limits that stands below it. */
export function endOf(run: Run): string {
  const { check, end, counts } = run;
  const called = calledOf(check);
  if (isUnsure(run)) return `${called} may have failed`;
  if (end === 'unknown') return `${called}, no result recorded`;
  const n = end === 'failed' ? counts?.failed : counts?.passed;
  const what = kindOf(check) === 'Tests' && n ? many(n, 'test') : called;
  const scope = scopeOf(run);
  return `${what} ${end}${scope ? ` in ${scope}` : ''}`;
}
