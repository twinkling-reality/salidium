/**
 * Programs that stand in for test runners, compilers and scripts. Each writes down that it ran, what
 * the source files held when it began and when it ended, prints what the real program prints, and
 * ends as it was told. That log is the truth a command is held against.
 */

export type Method = 'test' | 'typecheck' | 'lint' | 'build';

export interface Ending {
  exit: number;
  out?: string;
  err?: string;
  /** It prints 40,000 signs before that. */
  long?: true;
  /** The source file it changes while it runs. */
  writes?: string;
  /** There is no such program or script, so nothing was checked. */
  absent?: true;
}

export interface StandIn {
  /** The calls it answers, as patterns of `case` in a shell. */
  calls: readonly string[];
  checks?: Method;
  /** It looks at a part of the project only. */
  part?: true;
  /** Every way it can end, the usual one first. */
  ends: Readonly<Record<string, Ending>>;
}

/** The files whose content every program writes down. */
export const SOURCES = ['src/a.ts', 'src/b.ts', 'src/new.ts'] as const;

const lines = (...all: string[]) => `${all.join('\n')}\n`;
const script = (name: string) => lines('', `> shop@1.0.0 ${name}`, `> run ${name}`, '');

const took = ['   Start at  15:35:50', '   Duration  293ms (tests 5ms)', ''];
/** What vitest prints, by how it ends. */
export const VITEST = {
  pass: lines(' Test Files  1 passed (1)', '      Tests  12 passed (12)', ...took),
  fail: lines(' Test Files  1 failed (1)', '      Tests  1 failed | 11 passed (12)', ...took),
  limit: lines('ERROR: Coverage for lines (41%) does not meet global threshold (80%)'),
};
const vitest: StandIn['ends'] = {
  pass: { exit: 0, out: VITEST.pass },
  fail: { exit: 1, out: VITEST.fail },
  // All tests pass and too little of the code was run.
  limit: { exit: 1, out: VITEST.pass, err: VITEST.limit },
  // One file could not be loaded, so none of its tests is counted.
  load: {
    exit: 1,
    out: VITEST.pass.replace('1 passed (1)', '1 failed | 2 passed (3)'),
  },
};
const nodeTest = (tests: number, pass: number, fail = 0, cancelled = 0) =>
  lines(`ℹ tests ${tests}`, `ℹ pass ${pass}`, `ℹ fail ${fail}`, `ℹ cancelled ${cancelled}`);
const jest = {
  pass: { exit: 0, err: lines('Tests:       12 passed, 12 total') },
  fail: { exit: 1, err: lines('Tests:       1 failed, 11 passed, 12 total') },
} satisfies StandIn['ends'];
const pytest: StandIn['ends'] = {
  pass: { exit: 0, out: lines('============ 12 passed in 0.10s ============') },
  fail: { exit: 1, out: lines('======= 1 failed, 11 passed in 0.10s =======') },
};
/** `quiet` is a program that was killed, or one that never says why it fails. */
const quiet = { exit: 1 } satisfies Ending;
const eslint: StandIn['ends'] = {
  pass: { exit: 0 },
  fail: { exit: 1, out: lines('src/a.ts', '  3:1  error  x', '✖ 1 problem (1 error, 0 warnings)') },
  quiet,
};
const cargo: StandIn['ends'] = {
  pass: { exit: 0, err: lines('    Finished `dev` profile [unoptimized] target(s) in 0.52s') },
  fail: {
    exit: 101,
    err: lines(
      'error[E0425]: cannot find value `x` in this scope',
      'error: could not compile `shop`',
    ),
  },
};
const unreadable = (name: string): StandIn['ends'] => ({
  pass: { exit: 0, out: script(name) },
  fail: { exit: 1, out: script(name) },
});
const PNPM = ' ELIFECYCLE  Command failed with exit code 1.\n';
const UNITTEST = {
  pass: lines('Ran 12 tests in 0.101s', '', 'OK'),
  fail: lines('Ran 12 tests in 0.101s', '', 'FAILED (failures=1)'),
};
const makeFails = (name: string) => lines(`make: *** [${name}] Error 1`);

/** The first that answers a call is the one that runs. */
export const STAND_INS: readonly StandIn[] = [
  { calls: ['* --version', '* --help', '* -v'], ends: { ok: { exit: 0, out: '1.0.0\n' } } },
  { calls: ['vitest list*'], ends: { ok: { exit: 0 } } },
  {
    calls: [
      'vitest run [!-]*',
      'vitest* src/*',
      'vitest* -t *',
      'vitest*--project*',
      'npm test* src/*',
      'pnpm test* src/*',
    ],
    checks: 'test',
    part: true,
    ends: vitest,
  },
  { calls: ['vitest*'], checks: 'test', ends: vitest },
  // A script of the project that runs tests. What it covers is not known.
  { calls: ['check.sh*'], checks: 'test', part: true, ends: vitest },
  { calls: ['jest [!-]*', 'jest* src/*', 'jest* -t *'], checks: 'test', part: true, ends: jest },
  // A line for each test, which is more than any agent keeps, and the result stands below them.
  {
    calls: ['jest --verbose'],
    checks: 'test',
    ends: { pass: { ...jest.pass, long: true }, fail: { ...jest.fail, long: true } },
  },
  { calls: ['jest*'], checks: 'test', ends: jest },
  {
    calls: ['pytest* tests/*', 'pytest* -k *', 'pytest* -m *'],
    checks: 'test',
    part: true,
    ends: pytest,
  },
  { calls: ['pytest*'], checks: 'test', ends: pytest },
  {
    calls: ['node --test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, out: nodeTest(12, 12) },
      fail: { exit: 1, out: nodeTest(12, 11, 1) + lines('', '✖ failing tests:', '✖ adds two') },
      // A test that ran out of time counts neither as passed nor as failed.
      cancelled: { exit: 1, out: nodeTest(13, 12, 0, 1) },
      // A hook that fails behind the tests is counted nowhere.
      hook: { exit: 1, out: nodeTest(12, 12) + lines('', '✖ failing tests:', '✖ shop') },
    },
  },
  {
    calls: ['unittest*'],
    checks: 'test',
    ends: { pass: { exit: 0, err: UNITTEST.pass }, fail: { exit: 1, err: UNITTEST.fail } },
  },
  {
    calls: ['make test*', 'make check*', 'make * test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, err: UNITTEST.pass },
      fail: { exit: 2, err: UNITTEST.fail + makeFails('test') },
    },
  },
  {
    calls: ['make lint*'],
    checks: 'lint',
    ends: { pass: { exit: 0 }, fail: { exit: 2, err: makeFails('lint') } },
  },
  {
    calls: ['make', 'make -j*', 'make build*'],
    checks: 'build',
    ends: { pass: { exit: 0 }, fail: { exit: 2, err: makeFails('build') } },
  },
  {
    calls: ['go test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, out: lines('ok  \tshop/pay\t0.02s') },
      fail: { exit: 1, out: lines('--- FAIL: TestPay (0.01s)', 'FAIL\tshop/pay\t0.02s', 'FAIL') },
    },
  },
  {
    calls: ['playwright test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, out: lines('', '  12 passed (3.1s)') },
      fail: { exit: 1, out: lines('', '  1 failed', '  11 passed (3.1s)') },
    },
  },
  {
    calls: ['cargo test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, out: lines('test result: ok. 12 passed; 0 failed; 0 ignored') },
      fail: { exit: 101, out: lines('test result: FAILED. 11 passed; 1 failed; 0 ignored') },
    },
  },
  {
    calls: ['pnpm test*', 'pnpm run test*', 'pnpm -r test*'],
    checks: 'test',
    ends: {
      pass: { exit: 0, out: VITEST.pass },
      fail: {
        exit: 1,
        out: `${VITEST.fail} ELIFECYCLE  Test failed. See above for more details.\n`,
      },
    },
  },
  // Told to leave the tests out.
  { calls: ['gradle* check*-x test*'], ends: { ok: { exit: 0 }, fail: { exit: 1 } } },
  { calls: ['gradle* build*-x test*'], checks: 'build', ends: unreadable('build') },
  // A script of the project whose output does not show the result, first for a part of the project.
  {
    calls: [
      '*test* -w *',
      'npm run *test:*',
      'pnpm run *test:*',
      'pnpm test:*',
      'pnpm --filter * test*',
      'npm --prefix * test*',
      'yarn workspace * test*',
    ],
    checks: 'test',
    part: true,
    ends: unreadable('test'),
  },
  {
    calls:
      'npm test*|npm run test*|npm run -s test*|npm t|yarn test*|bun test*|deno test*|deno task test*|turbo*test*|gradle* test*|gradle* check*|mvn*test*'.split(
        '|',
      ),
    checks: 'test',
    ends: unreadable('test'),
  },
  {
    calls: ['tsc*'],
    checks: 'typecheck',
    ends: {
      pass: { exit: 0 },
      fail: { exit: 1, out: lines("src/a.ts(3,1): error TS2322: Type 'x' is not a 'y'.") },
      quiet,
    },
  },
  {
    calls: ['mypy*'],
    checks: 'typecheck',
    ends: {
      pass: { exit: 0, out: lines('Success: no issues found in 3 source files') },
      fail: { exit: 1, out: lines('Found 2 errors in 1 file (checked 3 source files)') },
      absent: { exit: 127, err: lines('sh: mypy: command not found'), absent: true },
    },
  },
  {
    calls: ['npm run typecheck*', 'yarn typecheck*'],
    checks: 'typecheck',
    ends: {
      ...unreadable('typecheck'),
      absent: { exit: 1, err: lines('npm error Missing script: "typecheck"'), absent: true },
    },
  },
  {
    calls: ['eslint* --fix*'],
    checks: 'lint',
    ends: {
      pass: { exit: 0 },
      changes: { exit: 0, writes: 'src/a.ts' },
      quiet: { exit: 1, writes: 'src/a.ts' },
    },
  },
  { calls: ['eslint*'], checks: 'lint', ends: eslint },
  {
    calls: ['biome*'],
    checks: 'lint',
    ends: {
      pass: { exit: 0, out: lines('Checked 3 files in 5ms. No fixes applied.') },
      fail: { exit: 1, out: lines('Checked 3 files in 5ms. No fixes applied.', 'Found 1 error.') },
    },
  },
  {
    calls: ['*npm *lint:fix*', '*npm *format*', 'yarn *lint:fix*', 'yarn *format*'],
    ends: { ok: { exit: 0 }, changes: { exit: 0, writes: 'src/a.ts' }, fail: { exit: 1 } },
  },
  {
    calls: ['npm run lint*', 'npm run check*', 'yarn lint*'],
    checks: 'lint',
    ends: unreadable('lint'),
  },
  { calls: ['npm run build*', 'yarn build*'], checks: 'build', ends: unreadable('build') },
  // pnpm says of every script that it failed.
  ...(['typecheck', 'lint', 'build'] as const).map((name) => ({
    calls: [`pnpm ${name}*`, `pnpm run ${name}*`],
    checks: name,
    ends: {
      pass: { exit: 0, out: script(name) },
      fail: { exit: 1, out: script(name) + PNPM },
    },
  })),
  {
    calls: ['go build*', 'go vet*'],
    checks: 'build',
    ends: {
      pass: { exit: 0 },
      fail: { exit: 1, err: lines('# shop/pay', 'pay/pay.go:3:1: undefined: x') },
      quiet,
    },
  },
  { calls: ['cargo build*', 'cargo check*'], checks: 'build', ends: cargo },
  { calls: ['cargo clippy*'], checks: 'lint', ends: cargo },
  // The words of a commit that sound like a result.
  { calls: ['git log*'], ends: { ok: { exit: 0, out: lines('1a2b3c4 Repair 2 failed tests') } } },
  // A program that nobody knows, with a result of its own.
  {
    calls: ['shopcheck*'],
    ends: {
      ok: { exit: 0, out: lines('12 passed') },
      fail: { exit: 1, out: lines('1 failed, 11 passed') },
    },
  },
  {
    calls: ['rg *'],
    ends: { found: { exit: 0, out: lines('src/a.ts:1:one') }, nothing: { exit: 1 } },
  },
  // Steps around the checks. A script in the command itself does what its words say.
  ...['src/a.ts', 'src/b.ts'].map((file) => ({
    calls: ['python* -[c ]*', 'node -*'].flatMap((script) => [
      `${script}${file}*write*`,
      `${script}write*${file}*`,
    ]),
    ends: { changes: { exit: 0, writes: file }, fail: { exit: 1 } },
  })),
  {
    calls: ['python* -[c ]*', 'python* -', 'python* --version', 'python* -m json.tool*', 'node -*'],
    ends: { ok: { exit: 0 }, fail: { exit: 1 } },
  },
  {
    calls: ['python*', 'node *', '*.sh*', 'gofmt -w*', 'prettier*-w*'],
    ends: { ok: { exit: 0 }, changes: { exit: 0, writes: 'src/a.ts' }, fail: { exit: 1 } },
  },
  {
    calls:
      'git diff --quiet*|git diff --exit-code*|git commit*|git push*|npm ci*|gofmt*|cargo fmt*|prettier*'.split(
        '|',
      ),
    ends: { ok: { exit: 0 }, fail: { exit: 1 } },
  },
  {
    calls: ['git *', 'npm *', 'pnpm *', 'yarn *', 'make *', 'go *', 'cargo *', 'docker *', 'ssh *'],
    ends: { ok: { exit: 0 } },
  },
];

/** The names under which the one program below stands in the first folder of PATH. */
export const NAMES =
  'npm npx pnpm yarn bun bunx node deno turbo vitest jest playwright pytest python python3 unittest go cargo tsc mypy eslint biome make mvn gradle gradlew git docker ssh gofmt prettier timeout sudo gen.sh check.sh rg shopcheck'.split(
    ' ',
  );

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const pattern = (call: string) => call.replace(/[^\w*[\]!]/g, '\\$&');

const answers = STAND_INS.map(
  ({ calls }, index) => `  ${calls.map(pattern).join('|')}) index=${index} ;;`,
);
const usual = STAND_INS.map(({ ends }, index) => `  ${index}) end=${Object.keys(ends)[0]} ;;`);
const endings = STAND_INS.flatMap(({ ends }, index) =>
  Object.entries(ends).map(
    ([name, { exit, out = '', err = '', writes = '', long = '' }]) =>
      `  ${index}-${name}) code=${exit} writes=${writes} long=${long} out=${quoted(out)} err=${quoted(err)} ;;`,
  ),
);

/**
 * The program, for any `sh`. It starts no other program, because it runs thousands of times. Its log
 * and its orders lie in the folder that STAND_INS names, with the project below `work`.
 *
 * STAND_INS_LATE: a program that no shell waits for ends after the shell, which the file `over`
 * tells. It finds INT ignored: a shell without a terminal does that for what it leaves behind. Where
 * the shell waits all the same, for what it prints, it goes on after some tries.
 */
export const PROGRAM = `set -f
trap '' PIPE
set -- "\${0##*/}" "$@"
while :; do
  case "$1 $2" in
    'npx -'*|'bunx -'*) shift 2; set -- npx "$@" ;;
    'npx '?*|'bunx '?*|'sudo '?*|'pnpm vitest'|'pnpm tsc'|'pnpm eslint'|'yarn vitest'|'yarn tsc') shift ;;
    'pnpm exec'|'npm exec'|'yarn exec') shift 2; [ "$1" != -- ] || shift ;;
    'python3 -m'|'python -m') case "$3" in pytest|unittest|mypy) shift 2 ;; *) break ;; esac ;;
    'timeout '*) shift 2 ;;
    *) break ;;
  esac
done
case "$*" in
  'python3 -'|'python -'|'node -') while IFS= read -r line; do set -- "$@" "$line"; done ;;
esac
case "$*" in
${answers.join('\n')}
  *) exec "$@" ;;
esac
set -- $*
call="$*"
tab='	'
sources() {
  seen=
  for file in ${SOURCES.join(' ')}; do
    text=
    if [ -f "$STAND_INS/work/$file" ]; then
      while IFS= read -r line || [ -n "$line" ]; do text="$text$line/"; done < "$STAND_INS/work/$file"
    fi
    seen="$seen$tab$text"
  done
}
nth=1
if [ -f "$STAND_INS/log" ]; then
  while IFS="$tab" read -r what _ _ other _; do
    if [ "$what" = begin ] && [ "$other" = "$call" ]; then nth=$((nth + 1)); fi
  done < "$STAND_INS/log"
fi
case $index in
${usual.join('\n')}
esac
while IFS="$tab" read -r name key; do
  if [ "$key" = "$call#$nth" ]; then end=$name; fi
done < "$STAND_INS/orders"
case $index-$end in
${endings.join('\n')}
esac
sources
printf '%s\\n' "begin$tab$$$tab$index$tab$call$tab$nth$tab$PWD$tab$end$seen" >> "$STAND_INS/log"
if [ -n "$STAND_INS_LATE" ]; then
  front=
  trap 'front=yes' INT
  kill -INT $$
  tries=0
  while [ -z "$front" ] && [ ! -f "$STAND_INS/over" ] && [ $tries -lt 100 ]; do
    sleep 0.02
    tries=$((tries + 1))
  done
fi
if [ -n "$writes" ]; then printf '// by %s\\n' "$1" >> "$STAND_INS/work/$writes"; fi
if [ -n "$long" ]; then
  text='    ✓ pays a bill with a coupon (12 ms)
'
  for _ in 1 2 3 4 5 6 7 8 9 10; do text="$text$text"; done
  printf %s "$text" 2>/dev/null
fi
if [ -n "$out" ]; then printf %s "$out" 2>/dev/null; fi
if [ -n "$err" ]; then printf %s "$err" >&2 2>/dev/null; fi
sources
printf '%s\\n' "end$tab$$$tab$code$seen" >> "$STAND_INS/log"
exit $code
`;
