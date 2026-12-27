import { describe, expect, it } from 'vitest';
import { classifyCommand, detectDestructiveCommand, detectGitWork } from './classifyCommand.ts';
import {
  absentProgram,
  addSummaries,
  isOfOneRun,
  parseRunnerOutput,
  parseRunnerSummaries,
  RUNNER_METHOD,
  ranNothing,
  scriptFailed,
  stripAnsi,
} from './parseRunnerOutput.ts';

describe('classifyCommand', () => {
  it('recognizes runners, scope and watch mode', () => {
    expect(classifyCommand('pnpm vitest run')).toMatchObject({
      runner: 'vitest',
      method: 'test',
      scope: 'full',
      watch: false,
    });
    expect(classifyCommand('npx vitest src/auth.test.ts')).toMatchObject({
      runner: 'vitest',
      scope: 'partial',
    });
    expect(classifyCommand('vitest --watch')?.watch).toBe(true);
    expect(classifyCommand('cd packages/core && pnpm test')).toMatchObject({
      runner: 'npm-script',
      method: 'test',
      scope: 'unknown',
    });
    expect(classifyCommand('FOO=1 cargo test -p core')).toMatchObject({
      runner: 'cargo',
      method: 'test',
    });
    expect(classifyCommand('go test ./...')).toMatchObject({ runner: 'go' });
    expect(classifyCommand('python -m pytest -k auth')).toMatchObject({
      runner: 'pytest',
      scope: 'partial',
    });
    expect(classifyCommand('xcodebuild -scheme App -destination x test')).toMatchObject({
      runner: 'xcodebuild',
      method: 'test',
    });
    expect(classifyCommand('swift build')).toMatchObject({ method: 'build' });
    expect(classifyCommand('npx tsc --noEmit')).toMatchObject({
      runner: 'tsc',
      method: 'typecheck',
    });
    expect(classifyCommand('biome check .')).toMatchObject({ runner: 'biome', method: 'lint' });
    expect(classifyCommand('ls -la')).toBeUndefined();
    expect(classifyCommand('git status')).toBeUndefined();
    // Runner names as arguments are not verification runs.
    expect(classifyCommand('pnpm add -D vitest')).toBeUndefined();
    expect(classifyCommand('rg pytest src/')).toBeUndefined();
    expect(classifyCommand('echo "run cargo test later"')).toBeUndefined();
    expect(classifyCommand('cat jest.config.ts')).toBeUndefined();
    expect(classifyCommand('pnpm vitest run')).toMatchObject({ runner: 'vitest' });
    expect(classifyCommand('npx -y vitest run')).toMatchObject({ runner: 'vitest' });
  });

  it('detects destructive and git commands', () => {
    expect(detectDestructiveCommand('rm -rf node_modules')?.id).toBe('rm-rf');
    expect(detectDestructiveCommand('git push --force origin main')?.id).toBe('git-force-push');
    expect(detectDestructiveCommand('git commit -m x --no-verify')?.id).toBe('no-verify');
    expect(detectDestructiveCommand('ls')).toBeUndefined();
    expect(detectGitWork('git commit -m "x"')).toEqual({ commit: [{ subject: 'x' }] });
    expect(detectGitWork('git -C /repo push origin HEAD')).toEqual({ push: [{ folder: '/repo' }] });
    expect(detectGitWork('git status')).toEqual({});
  });
});

describe('parseRunnerOutput', () => {
  it('vitest', () => {
    const out = parseRunnerOutput(
      'vitest',
      ' Test Files  2 passed (2)\n      Tests  10 passed | 1 skipped (11)\n',
    );
    expect(out).toMatchObject({
      runner: 'vitest',
      outcome: 'pass',
      counts: { passed: 10, skipped: 1, total: 11 },
    });
    expect(parseRunnerOutput('vitest', '      Tests  2 failed | 8 passed (10)')?.outcome).toBe(
      'fail',
    );
  });
  it('jest', () => {
    expect(
      parseRunnerOutput('jest', 'Tests:       1 failed, 2 skipped, 7 passed, 10 total'),
    ).toMatchObject({ outcome: 'fail', counts: { failed: 1, passed: 7, skipped: 2, total: 10 } });
  });
  it('pytest', () => {
    expect(
      parseRunnerOutput('pytest', '========== 3 failed, 42 passed, 1 skipped in 2.31s =========='),
    ).toMatchObject({ outcome: 'fail', counts: { failed: 3, passed: 42, skipped: 1, total: 46 } });
    expect(
      parseRunnerOutput('pytest', '=================== 12 passed in 0.10s ===================')
        ?.outcome,
    ).toBe('pass');
  });
  it('cargo aggregates multiple result lines', () => {
    const out = parseRunnerOutput(
      'cargo',
      'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\ntest result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out',
    );
    expect(out).toMatchObject({ outcome: 'fail', counts: { passed: 4, failed: 2 } });
  });
  it('go', () => {
    expect(
      parseRunnerOutput(
        'go',
        '--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.01s)\nFAIL\tgithub.com/x/y\t0.02s',
      ),
    ).toMatchObject({ outcome: 'fail', counts: { passed: 1, failed: 1 } });
    expect(parseRunnerOutput('go', 'ok  \tgithub.com/x/y\t0.02s')?.outcome).toBe('pass');
  });

  it('takes no other line that begins with ok for a package of go', () => {
    // As bats and tape number their tests, and as a script names its files.
    for (const line of ['ok 1 adds\nnot ok 2 subtracts', 'ok   tests/import.sh\n1 of 2 failed'])
      expect(parseRunnerOutput('make', line, 'test')).toBeUndefined();
    for (const line of ['ok  \tshop/pay\t(cached)', 'ok  \tshop/pay\t0.3s\tcoverage: 80.0%'])
      expect(parseRunnerOutput('make', line, 'test')?.outcome).toBe('pass');
  });
  it('xcodebuild / swift', () => {
    expect(
      parseRunnerOutput(
        'xcodebuild',
        'Executed 20 tests, with 1 failure (0 unexpected) in 1.0 (1.1) seconds\n** TEST FAILED **',
      ),
    ).toMatchObject({ outcome: 'fail', counts: { total: 20, failed: 1 } });
    expect(
      parseRunnerOutput('swift', 'Test run with 8 tests passed after 0.5 seconds.'),
    ).toMatchObject({ outcome: 'pass', counts: { total: 8 } });
  });
  it('playwright, mocha, tsc, eslint, biome, node --test', () => {
    expect(
      parseRunnerOutput('playwright', '  1 failed\n  1 flaky\n  9 passed (12.3s)'),
    ).toMatchObject({ outcome: 'fail', counts: { failed: 1, passed: 9 } });
    expect(parseRunnerOutput('mocha', '  12 passing (1s)\n  1 failing')?.outcome).toBe('fail');
    expect(
      parseRunnerOutput('tsc', 'src/a.ts(1,1): error TS2322: x\nFound 1 error in src/a.ts'),
    ).toMatchObject({ outcome: 'fail', counts: { failed: 1 } });
    expect(parseRunnerOutput('eslint', '✖ 3 problems (0 errors, 3 warnings)')?.outcome).toBe(
      'pass',
    );
    expect(parseRunnerOutput('biome', 'Checked 42 files in 12ms. No fixes applied.')?.outcome).toBe(
      'pass',
    );
    expect(parseRunnerOutput('node-test', '# tests 3\n# pass 2\n# fail 1')).toMatchObject({
      outcome: 'fail',
      counts: { passed: 2, failed: 1 },
    });
  });
  it('npm-script falls through to any recognized reporter and strips ANSI', () => {
    expect(parseRunnerOutput('npm-script', '[32m Tests [0m 3 passed (3)')?.runner).toBe('vitest');
    expect(parseRunnerOutput('npm-script', 'nothing recognizable')).toBeUndefined();
  });

  it('tells the sums of tsc, of Biome and of mypy apart by what stands behind them', () => {
    const biome = 'Checked 105 files in 68ms. No fixes applied.\nFound 2 errors.';
    const tsc = [
      'Found 2 errors in the same file, starting at: src/a.ts:3',
      'Found 1 error in src/a.ts:1',
      'Found 3 errors in 2 files.',
      'Found 0 errors. Watching for file changes.',
    ];
    for (const method of ['lint', 'typecheck', undefined]) {
      expect(parseRunnerOutput('npm-script', biome, method)?.runner).toBe('biome');
      for (const line of tsc)
        expect(parseRunnerOutput('npm-script', line, method)?.runner, line).toBe('tsc');
    }
    expect(parseRunnerOutput('tsc', biome)).toBeUndefined();
    expect(parseRunnerOutput('tsc', 'Found 1 error in 1 file (checked 3 source files)')).toBe(
      undefined,
    );
    for (const line of tsc) expect(parseRunnerOutput('biome', line)).toBeUndefined();
  });
});

describe('method follows the output, not the command shape', () => {
  it('exports a method for each parser that reports one', () => {
    expect(RUNNER_METHOD.biome).toBe('lint');
    expect(RUNNER_METHOD.tsc).toBe('typecheck');
    expect(RUNNER_METHOD.vitest).toBe('test');
  });
});

describe('detectDestructiveCommand', () => {
  it('reports the segment that matched, not the head of the command', () => {
    const d = detectDestructiveCommand('cd /a/very/long/path/somewhere && rm -rf build');
    expect(d?.id).toBe('rm-rf');
    expect(d?.segment).toBe('rm -rf build');
  });

  it('ignores dangerous-looking text inside quotes and heredocs', () => {
    expect(detectDestructiveCommand('git commit -m "stop using rm -rf here"')).toBeUndefined();
    expect(detectDestructiveCommand("echo 'rm -rf /' > notes.txt")).toBeUndefined();
    const heredoc = ["python3 - <<'PY'", "s = 'a && rm -rf x'", 'PY'].join('\n');
    expect(detectDestructiveCommand(heredoc)).toBeUndefined();
  });

  it('still catches the real thing next to a quoted argument', () => {
    expect(detectDestructiveCommand('rm -rf "$BUILD_DIR"')?.id).toBe('rm-rf');
  });
});

describe('classifyCommand path prefixes', () => {
  it('recognizes runners invoked by path', () => {
    expect(classifyCommand('node_modules/.bin/vitest run')?.runner).toBe('vitest');
    expect(classifyCommand('./node_modules/.bin/tsc --build')?.runner).toBe('tsc');
    expect(classifyCommand('/usr/local/bin/pytest -q')?.runner).toBe('pytest');
  });
});

/**
 * `node --test` printed TAP when this parser was written and prints the `spec` reporter by
 * default from Node 22, so current sessions commonly contain the spec form.
 */
describe('node:test reporters', () => {
  const spec = 'ℹ tests 28\nℹ suites 0\nℹ pass 28\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\n';

  it('reads the spec reporter as well as TAP', () => {
    expect(parseRunnerOutput('node-test', spec)).toMatchObject({
      outcome: 'pass',
      counts: { passed: 28, failed: 0, total: 28 },
      rule: 'node-test.spec',
    });
    expect(parseRunnerOutput('node-test', '# tests 3\n# pass 2\n# fail 1')?.rule).toBe(
      'node-test.tap',
    );
  });

  it('sums every suite a call ran rather than reporting on the last', () => {
    // `a && b` is two processes and two summaries; the last one alone is not the run.
    expect(
      parseRunnerOutput('node-test', `ℹ pass 5\nℹ fail 0\n${spec}ℹ pass 3\nℹ fail 2\n`),
    ).toMatchObject({ outcome: 'fail', counts: { passed: 36, failed: 2 } });
  });

  it('says nothing when no summary was printed', () => {
    // A test that is only planned did not run, as Vitest and Jest count it too.
    expect(
      parseRunnerOutput(
        'node-test',
        'ℹ tests 5\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1\nℹ todo 1\n',
      ),
    ).toMatchObject({ outcome: 'pass', counts: { passed: 3, failed: 0, skipped: 2, total: 5 } });
    expect(parseRunnerOutput('node-test', '✔ a test ran (1ms)\n')).toBeUndefined();
  });
});

describe('swift counts', () => {
  it('does not report a negative pass count from two overlapping summaries', () => {
    // A grep-filtered log can keep part of both summaries, counting one failure twice.
    const r = parseRunnerOutput(
      'swift',
      'Test run with 1 test failed after 0.5 seconds.\nExecuted 0 tests, with 1 failure',
    );
    expect(r?.outcome).toBe('fail');
    expect(r?.counts?.passed).toBeUndefined();
  });
});

describe('astro', () => {
  const check = (errors: number) =>
    `Result (534 files): \n- ${errors} errors\n- 0 warnings\n- 3 hints\n`;
  it('reads the check totals, which sit under the line that names them', () => {
    expect(parseRunnerOutput('astro', check(2))).toMatchObject({
      outcome: 'fail',
      counts: { failed: 2 },
    });
    expect(parseRunnerOutput('astro', check(0))?.outcome).toBe('pass');
  });
  it('reads a finished build as a pass, since the check gates it', () => {
    expect(
      parseRunnerOutput(
        'astro',
        '10:00:00 [build] 14 page(s) built in 1.05s\n10:00:00 [build] Complete!\n',
      ),
    ).toMatchObject({ outcome: 'pass', rule: 'astro.build' });
  });
  it('is reachable through a package-manager build script', () => {
    expect(parseRunnerOutput('npm-script', check(1), 'build')?.runner).toBe('astro');
  });
  it('says nothing about a build still running', () => {
    expect(parseRunnerOutput('astro', '> astro check && astro build\n')).toBeUndefined();
  });
});

describe('an output with an endless run of blanks', () => {
  // One attempt for each way to share the blanks out took minutes, and again at every replay.
  it.each([' ', '\t', '\n', ' \n'])(
    'is read at once (%j)',
    (blank) => {
      const far = blank.repeat(2_500);
      const pass = '      Tests  2 passed (2)\n';
      expect(parseRunnerOutput('vitest', `Tests${far}x\n=${far}x\n${pass}`)?.outcome).toBe('pass');
      expect(parseRunnerOutput('pytest', `=${far}x\n`)).toBeUndefined();
      expect(parseRunnerOutput('jest', `Tests:${far}x\n`)).toBeUndefined();
    },
    2_000,
  );

  it('keeps its lines apart', () => {
    const far = ' '.repeat(200);
    expect(stripAnsi(`a${far}\n${far}\n  b`)).toBe('a\n  b');
    expect(stripAnsi(`a${far}b`)).toBe(`a${' '.repeat(64)}b`);
    expect(stripAnsi(`a${' '.repeat(64)}\n\nb`)).toBe('a\nb');
    expect(stripAnsi('a \n\n  b')).toBe('a \n\n  b');
  });

  it('keeps the line that follows a progress line wiped with blanks', () => {
    const wiped = `Building 3/9\r${' '.repeat(80)}\r`;
    const failed = 'test result: FAILED. 1 passed; 1 failed; 0 ignored\n\n';
    const passed = 'test result: ok. 3 passed; 0 failed; 0 ignored\n';
    expect(parseRunnerOutput('cargo', `${wiped}${failed}${passed}`)?.outcome).toBe('fail');
    expect(parseRunnerOutput('vitest', `${wiped}      Tests  2 passed (2)\n`)?.outcome).toBe(
      'pass',
    );
  });
});

it('counts no files as tests when Vitest shows only how many of those there were', () => {
  const files = (words: string) => parseRunnerOutput('vitest', ` Test Files  ${words} (2)`);
  const [runner, rule] = ['vitest', 'vitest.files'];
  expect(files('1 failed | 1 passed')).toEqual({ runner, rule, outcome: 'fail' });
  expect(files('2 passed')).toEqual({ runner, rule, outcome: 'pass' });
});

describe('the closing lines of node:test', () => {
  it('count a test that was cancelled as failed, because node ends with an error for it', () => {
    const cancelled = 'ℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ cancelled 1\nℹ skipped 0\n';
    expect(parseRunnerOutput('node-test', cancelled)).toMatchObject({
      outcome: 'fail',
      counts: { passed: 2, failed: 1, total: 3 },
    });
  });

  it('tell no pass when the number of the tests that passed was cut away: it may be none', () => {
    expect(parseRunnerOutput('node-test', 'ℹ fail 0\nℹ cancelled 0\n')).toEqual({
      runner: 'node-test',
      outcome: 'unknown',
      rule: 'node-test.part',
    });
  });

  it('are one result for each run, with all that stands below its failures', () => {
    const run = (passed: number, cancelled: number) =>
      `ℹ tests ${passed + cancelled}\nℹ pass ${passed}\nℹ fail 0\nℹ cancelled ${cancelled}\nℹ skipped 0\n`;
    const found = parseRunnerSummaries('node-test', run(3, 0) + run(4, 1));
    expect(found.map(({ outcome, counts }) => [outcome, counts?.passed])).toEqual([
      ['pass', 3],
      ['fail', 4],
    ]);
  });
});

describe('type checks and builds', () => {
  it('reads what mypy says of a good and of a bad end', () => {
    expect(parseRunnerOutput('mypy', 'Success: no issues found in 3 source files')?.outcome).toBe(
      'pass',
    );
    const found =
      'a.py:3: error: Name "x" is not defined\nFound 1 error in 1 file (checked 3 source files)';
    expect(parseRunnerOutput('mypy', found)).toMatchObject({
      outcome: 'fail',
      counts: { failed: 1 },
    });
  });

  it('reads the errors of a Go build and of vet', () => {
    expect(parseRunnerOutput('go-build', './pay/tax.go:12:2: undefined: rate')?.outcome).toBe(
      'fail',
    );
    expect(parseRunnerOutput('go-build', 'vet: ./tax.go:3:1: expected declaration')?.outcome).toBe(
      'fail',
    );
    expect(parseRunnerOutput('go-build', 'go: downloading example.com/tax v1.2.0')).toBeUndefined();
  });

  it('does not take a line that a search printed for an error of tsc', () => {
    const error = "src/a.ts(3,1): error TS2322: Type 'x' is not a 'y'.";
    expect(parseRunnerOutput('tsc', error)?.counts).toEqual({ failed: 1 });
    expect(parseRunnerOutput('tsc', `build.log:12:${error}`)).toBeUndefined();
    expect(parseRunnerOutput('tsc', `${error}\nbuild.log:12:${error}`)?.counts).toEqual({
      failed: 1,
    });
  });
});

it('tells the numbers of one run from those that are counted over all that is there', () => {
  const isOne = (runner: string, text: string) => {
    const [first] = parseRunnerSummaries(runner, text);
    return first && isOfOneRun(first);
  };
  expect(isOne('vitest', '      Tests  3 passed (3)')).toBe(true);
  expect(isOne('tsc', 'Found 2 errors in the same file, starting at: src/a.ts:3')).toBe(true);
  expect(isOne('tsc', 'src/a.ts(3,1): error TS2322: x')).toBe(false);
  expect(isOne('go', '--- PASS: TestA (0.00s)\nok  \tapp/a\t0.3s')).toBe(false);
});

it('knows when a package manager says that a script of it failed', () => {
  const npm = 'npm error Lifecycle script `test` failed with error:\nnpm error code 1\n';
  expect(scriptFailed(npm)).toBe(true);
  expect(scriptFailed('npm warn deprecated glob@7.2.3')).toBe(false);
});

it('names npm as what is missing where there is no project', () => {
  const none = 'npm error code ENOENT\nnpm error enoent Could not read package.json: Error: ENOENT';
  expect(absentProgram(none, 254)).toEqual({ name: 'npm' });
  // In the words of older ones, and with what it says after it.
  const old = 'npm ERR! code ENOENT\nnpm ERR! enoent Could not read package.json: Error: ENOENT\n';
  expect(
    absentProgram(`${old}npm ERR! enoent\n\nnpm ERR! A complete log of this run\n`, 254),
  ).toEqual({ name: 'npm' });
  expect(absentProgram('npm error Error: Could not read package.json: EJSONPARSE', 1)).toEqual({
    name: 'npm',
  });
  expect(absentProgram('npm error code ELIFECYCLE', 1)).toBeUndefined();
  // A test of a tool can print the same words, and the script that began calls another npm.
  expect(absentProgram(`${none}\nnot ok 1 - installs\n# fail 1\n`, 1)).toBeUndefined();
  expect(absentProgram(`> shop@1.0.0 test\n> npm --prefix web test\n\n${none}`, 254)).toEqual({});
});

describe('a run that had nothing to check', () => {
  it.each([
    ['vitest', 'No test files found, exiting with code 1\n', true],
    ['vitest', 'No test files found, exiting with code 0\n', undefined],
    ['jest', 'No tests found, exiting with code 1\nRun with `--passWithNoTests`\n', true],
    ['jest', 'No tests found, exiting with code 0\n', undefined],
    ['pytest', 'no tests ran in 0.01s\n', true],
    ['pytest', '3 deselected in 0.01s\n', undefined],
    ['unittest', 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n', true],
    ['unittest', 'Ran 0 tests in 0.000s\n\nOK\n', undefined],
    ['playwright', 'Error: No tests found\n', true],
    ['mocha', 'Error: No test files found: "test"\n', true],
    ['deno', 'error: No test modules found\n', true],
    ['biome', 'Checked 0 files in 900µs. No fixes applied.\n', undefined],
    ['turbo', ' Tasks:    0 successful, 0 total\n', undefined],
    ['mix', '12 tests, 0 failures, 12 excluded\n', undefined],
    [
      'xcodebuild',
      'Executed 0 tests, with 0 failures (0 unexpected) in 0.0 (0.1) seconds\n** TEST SUCCEEDED **\n',
      undefined,
    ],
  ])(
    'is not one that passed, and may end with an error for that: %s, %s',
    (runner, output, isError) => {
      const [found, another] = parseRunnerSummaries(runner, output);
      expect(another).toBeUndefined();
      expect(found && ranNothing(found)).toBe(true);
      expect(found?.stopped).toBe(isError && 'no-tests-ran');
    },
  );
});

describe('the result of a runner', () => {
  it.each([
    ['pytest', '....    [100%]\n4 passed in 0.31s\n', 'pass', { passed: 4, total: 4 }],
    ['pytest', '1 failed, 2 passed, 1 warning in 0.31s\n', 'fail', { failed: 1, passed: 2 }],
    ['pytest', '3 passed, 4 subtests passed in 65.10s (0:01:05)\n', 'pass', { passed: 3 }],
    ['deno', 'ok | 4 passed (2 steps) | 0 failed (31ms)\n', 'pass', { passed: 4, failed: 0 }],
    [
      'deno',
      'FAILED | 3 passed | 1 failed | 2 ignored (31ms)\n',
      'fail',
      { failed: 1, skipped: 2 },
    ],
    ['ruff', 'Found 1 error.\n', 'fail', { failed: 1 }],
    ['ruff', 'Found 3 errors (2 fixed, 1 remaining).\n', 'fail', { failed: 1 }],
    ['ruff', 'Found 3 errors (3 fixed, 0 remaining).\n', 'pass', { failed: 0 }],
    ['pyright', '2 errors, 1 warning, 0 informations \n', 'fail', { failed: 2 }],
    ['pyright', '0 errors, 1 warning, 0 informations \n', 'pass', { failed: 0 }],
    [
      'phpunit',
      'Tests: 12, Assertions: 31, Errors: 1, Failures: 2.\n',
      'fail',
      { failed: 3, passed: 9 },
    ],
    ['phpunit', 'Tests: 12, Assertions: 30, Skipped: 2.\n', 'pass', { passed: 10, skipped: 2 }],
    ['mix', '12 tests, 0 failures, 2 excluded\n', 'pass', { passed: 10, skipped: 2 }],
    [
      'playwright',
      '  1 interrupted\n    a.spec.ts:3:1 › pays ───\n  2 did not run\n  9 passed (12.3s)\n',
      'fail',
      { passed: 9 },
    ],
  ] as const)('has its numbers: %s, %s', (runner, output, outcome, counts) => {
    expect(parseRunnerSummaries(runner, output)).toMatchObject([{ outcome, counts }]);
  });

  it.each([
    ['ruff', 'All checks passed!\n', 'pass'],
    ['ruff', '3 files already formatted\n', 'pass'],
    [
      'ruff',
      'Would reformat: app.py\n1 file would be reformatted, 2 files already formatted\n',
      'fail',
    ],
    ['gradle', 'BUILD FAILED in 3s\n', 'fail'],
    ['turbo', ' Tasks:    2 successful, 2 total\nCached:    0 cached, 2 total\n', 'pass'],
    ['turbo', ' Tasks:    1 successful, 2 total\nFailed:    web#test\n', 'fail'],
    ['turbo', 'Failed:    web#test\n', 'fail'],
  ])('may have none: %s, %s', (runner, output, outcome) => {
    expect(parseRunnerSummaries(runner, output)).toMatchObject([{ outcome }]);
  });

  it('is open where the settings of phpunit decide what its warnings mean', () => {
    const [found] = parseRunnerSummaries(
      'phpunit',
      'OK, but there were issues!\nTests: 12, Assertions: 30, Warnings: 1.\n',
    );
    expect(found).toMatchObject({ outcome: 'unknown', counts: { passed: 12, failed: 0 } });
    expect(found && ranNothing(found)).toBe(false);
    const passed = parseRunnerSummaries('phpunit', 'OK (3 tests, 4 assertions)\n');
    expect(addSummaries([...passed, ...(found ? [found] : [])])?.outcome).toBe('unknown');
  });

  it('is not what a program says of its own checks', () => {
    expect(parseRunnerSummaries('npm-script', 'Smoke checks: 1 failed\n', 'test')).toEqual([]);
    const pnpm = 'web test:   2 failed\nweb test:   7 passed (3.1s)\n';
    expect(parseRunnerSummaries('npm-script', pnpm, 'test')).toMatchObject([
      { runner: 'playwright', counts: { failed: 2, passed: 7 } },
    ]);
    expect(
      parseRunnerSummaries('npm-script', 'packages/web test:   2 failed\n', 'test'),
    ).toMatchObject([{ runner: 'playwright', counts: { failed: 2 } }]);
  });
});
