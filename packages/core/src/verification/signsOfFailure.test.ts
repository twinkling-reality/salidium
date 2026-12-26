import { describe, expect, it } from 'vitest';
import type { VerificationMethod } from '../state/runState.ts';
import { saysItFailed, wentNowhere } from './signsOfFailure.ts';

// `facts/whoseError.ts` has these words too, until the page reads its runs from the new judge.
// facts/failedRuns.test.ts has more outputs, seen from the page.

const says = (method: VerificationMethod, check: string, output: string, ...behind: string[]) =>
  saysItFailed({ method, check }, output, behind);

const PRETTIER = '[warn] Code style issues found in the above file. Run Prettier with --write.\n';

describe('whose failure an output shows', () => {
  it.each<[VerificationMethod, check: string, output: string]>([
    ['test', 'npx jest', 'Test Suites: 1 failed, 1 total\nTests:       0 total\n'],
    ['test', 'npx jest --silent', 'npm ERR! Test failed.  See above for more details.\n'],
    ['test', './gradlew test', '3 tests completed, 1 failed\nBUILD FAILED in 3s\n'],
    ['typecheck', 'mypy .', 'Found 1 error in 1 file (checked 1 source file)\n'],
    ['lint', 'npx eslint .', '✖ 3 problems (1 error, 2 warnings)\n'],
    ['test', 'make test', 'make: *** [Makefile:4: test] Error 1\n'],
    ['lint', 'npm run lint', 'npm error Lifecycle script `lint` failed with error:\n'],
  ])('is that of a check of the kind that alone prints it: %s, %s', (method, check, output) => {
    for (const behind of [[], ['git push'], ['npm run deploy'], ['npx prettier .', 'git push']])
      expect(says(method, check, output, ...behind)).toBe(true);
    expect(says(method, check, 'Error: 503 from host\n')).toBe(false);
  });

  it.each<[VerificationMethod, check: string, output: string, other: string]>([
    ['lint', 'npm run lint', PRETTIER, 'npx prettier --check .'],
    ['lint', 'ruff check .', 'Found 1 error.\n', 'flake8 .'],
    ['build', 'npx vite build', 'error during build:\n', 'npm run build:docs'],
    ['build', 'go build ./...', 'cmd/a/main.go:5:2: undefined: foo\n', 'go run ./cmd/a'],
    ['typecheck', 'mypy .', 'Found 1 error\n', 'python manage.py check'],
    ['typecheck', 'npm run typecheck', 'a.ts(3,7): error TS2322: No\n', './build.sh'],
    ['test', 'npm test', 'Assertions: 3 failed\n', 'npx lighthouse-ci'],
    ['test', 'npm test', 'Smoke checks: 1 failed, 4 passed\n', 'npm run deploy'],
  ])(
    'is open when a program behind it prints such words too: %s, %s',
    (method, check, output, other) => {
      expect(says(method, check, output, other)).toBe(false);
      // Git prints no such words, and a step that only looks does not either.
      expect(says(method, check, output, 'git commit ')).toBe(true);
      expect(says(method, check, output)).toBe(true);
    },
  );

  it.each<[VerificationMethod, output: string, behind: string]>([
    ['build', 'remote: [ERROR] Names of branches begin with feature/\n', 'git push'],
    ['test', 'AssertionError: no ticket in the name of the branch\n', 'git push'],
  ])('is open when a server behind Git may have said it: %s', (method, output, behind) => {
    expect(says(method, 'npm run x', output, behind)).toBe(false);
    expect(says(method, 'npm run x', output, 'ls -la dist')).toBe(true);
  });

  it('is open when a hook of Git ran checks of its own', () => {
    for (const mark of ['husky - pre-commit script failed\n', '- hook id: prettier\n']) {
      expect(says('lint', 'npm run lint', PRETTIER + mark, 'git commit ')).toBe(false);
      expect(says('lint', 'npm run lint', PRETTIER + mark)).toBe(true);
    }
  });

  it('is not that of the script when another one is named', () => {
    const output = 'npm error Lifecycle script `deploy` failed with error:\n';
    expect(says('test', 'npm test', output, 'npm run deploy')).toBe(false);
  });
});

describe('a folder that is not there', () => {
  it.each([
    '(eval):cd:1: no such file or directory: web\n',
    'bash: line 1: cd: web: No such file or directory\nShell cwd was reset to /repo/app\n',
    '(eval):popd:1: directory stack empty\n',
  ])('is said at the end of the output: %s', (output) => {
    expect(wentNowhere(`some words\n${output}`)).toBe(true);
    expect(wentNowhere(`${output}Tests: 3 passed, 3 total\n`)).toBe(false);
  });

  it('is not one that another program did not find', () => {
    expect(wentNowhere('ls: web: No such file or directory\n')).toBe(false);
  });
});
