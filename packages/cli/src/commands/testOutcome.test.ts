/** What the output of each runner is read as, and which command runs exactly one test file. */
import { describe, expect, it } from 'vitest';
import { cargoTestArgs, goTests, holdsTests, readTestOutcome } from './testOutcome.ts';

const vitest = (results: object[]) => ({
  report: JSON.stringify({ testResults: results }),
  file: '/r/test/a.test.ts',
});
const inA = (...assertionResults: object[]) => ({
  name: '/r/test/a.test.ts',
  status: 'passed',
  assertionResults,
});

describe('reading what a runner did', () => {
  it('counts for vitest only the file that was asked for', () => {
    const other = {
      name: '/r/web/test/a.test.ts',
      status: 'failed',
      assertionResults: [{ fullName: 'other', status: 'failed' }],
    };
    const said = readTestOutcome('vitest', '', 1, vitest([inA({ status: 'passed' }), other]));
    expect(said).toEqual({ ran: 1, failed: [], elsewhere: true });
    expect(readTestOutcome('vitest', '', 1, vitest([other])).ran).toBe(0);
    expect(readTestOutcome('vitest', '', 0, vitest([inA({ status: 'skipped' })])).ran).toBe(0);
    expect(readTestOutcome('vitest', 'crash', 1).ran).toBe(null);
  });

  it('names the test that failed, and a file that could not be loaded', () => {
    const failed = { fullName: 'sum adds', status: 'failed', failureMessages: ['expected 1'] };
    expect(readTestOutcome('vitest', '', 1, vitest([inA(failed, { status: 'passed' })]))).toEqual({
      ran: 2,
      failed: ['sum adds'],
      why: 'expected 1',
    });
    const broken = { ...inA(), status: 'failed', message: 'Cannot find package' };
    expect(readTestOutcome('vitest', '', 1, vitest([broken]))).toMatchObject({
      failed: ['the file could not be loaded'],
      why: 'Cannot find package',
    });
  });

  it.each([
    ['node', '✔ one (1.07ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0', 0, 1, []],
    ['node', '# tests 1\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1', 0, 0, []],
    [
      'node',
      '✖ two (0.2ms)\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\n\n✖ failing tests:\n\n✖ two (0.2ms)\n  Error: x',
      1,
      2,
      ['two'],
    ],
    ['node', 'not ok 1 - two\n# pass 0\n# fail 1\n# cancelled 0', 1, 1, ['two']],
    [
      'cargo',
      'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out',
      0,
      0,
      [],
    ],
    [
      'cargo',
      'test a::adds ... FAILED\ntest a::ok ... ok\n\n---- a::adds stdout ----\nno\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored',
      101,
      2,
      ['a::adds'],
    ],
    ['cargo', 'error: no test target named `odd` in default-run packages', 101, 0, []],
    ['cargo', 'error[E0425]: cannot find function `add`', 101, null, []],
    ['go', '--- PASS: TestB (0.00s)\nPASS\nok  \tx/pay\t0.002s', 0, 1, []],
    [
      'go',
      'testing: warning: no tests to run\nPASS\nok  \tx/pay\t0.007s [no tests to run]',
      0,
      0,
      [],
    ],
    ['go', '--- SKIP: TestA (0.00s)\nPASS\nok  \tx/pay\t0.007s', 0, 0, []],
    ['go', '--- FAIL: TestAdd (0.00s)\n    a_test.go:3: no\nFAIL', 1, 1, ['TestAdd']],
    ['pytest', '===== 2 passed, 1 skipped in 0.03s =====', 0, 2, []],
    ['pytest', '===== 3 skipped in 0.03s =====', 0, 0, []],
    ['pytest', '===== no tests ran in 0.01s =====', 5, 0, []],
    ['pytest', 'collected 0 items', 0, null, []],
    [
      'pytest',
      'E   assert 1 == 2\nFAILED t.py::TestX::test_d - assert 0\n== 1 failed, 1 passed in 0.03s ==',
      1,
      2,
      ['t.py::TestX::test_d'],
    ],
  ] as const)('%s: %j', (runner, output, code, ran, failed) => {
    expect(readTestOutcome(runner, output, code)).toMatchObject({ ran, failed });
  });
});

describe('the command for one file', () => {
  it('names the target or the module of a Rust file', () => {
    const none = () => false;
    const deep = (path: string) => path === 'tests/deep/main.rs';
    const table = '[package]\nname = "x"\n\n[[test]]\nname = "special"\npath = "tests/odd.rs"\n';
    const cases: [string, string, (p: string) => boolean, string[] | null][] = [
      ['tests/math.rs', '', none, ['test', '--test', 'math']],
      ['tests/odd.rs', table, none, ['test', '--test', 'special']],
      ['tests/deep/main.rs', '', deep, ['test', '--test', 'deep']],
      ['tests/deep/part.rs', '', deep, ['test', '--test', 'deep', 'part::']],
      ['tests/common/mod.rs', '', none, null],
      ['src/money/tests.rs', '', none, ['test', 'money::tests::']],
      ['src/money/mod.rs', '', none, ['test', 'money::']],
      ['src/lib.rs', '', none, ['test', '--lib']],
      ['tests/--all.rs', '', none, null],
      ['examples/a.rs', '', none, null],
    ];
    for (const [path, manifest, isFile, args] of cases) {
      expect(cargoTestArgs(path, manifest, isFile), path).toEqual(args);
    }
  });

  it('names the tests of a Go file', () => {
    const text =
      'func TestMain(m *testing.M) {}\nfunc TestAdd(t *testing.T) {}\nfunc helpTest() {}\nfunc ExampleAdd() {}\n';
    expect(goTests(text)).toEqual(['TestAdd', 'ExampleAdd']);
  });

  it('starts no file that only helps other tests', () => {
    expect(holdsTests('tests/conftest.py', 'import pytest\n@pytest.fixture\ndef db(): ...\n')).toBe(
      false,
    );
    expect(holdsTests('tests/test_a.py', 'class TestA:\n  def test_b(self): ...\n')).toBe(true);
    expect(holdsTests('test/helpers.ts', 'export const x = 1;\n')).toBe(false);
    expect(holdsTests('test/plain.test.js', 'assert.ok(1);\n')).toBe(true);
    expect(holdsTests('test/sums.ts', "it('adds', () => {});\n")).toBe(true);
    expect(holdsTests('tests/common/mod.rs', 'pub fn help() {}\n')).toBe(false);
    expect(holdsTests('src/a.rs', '#[tokio::test]\nasync fn a() {}\n')).toBe(true);
  });
});
