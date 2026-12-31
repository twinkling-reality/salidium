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
