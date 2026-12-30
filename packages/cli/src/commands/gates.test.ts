/**
 * What the commands with a gate say and end with. A gate reports success only for what it looked at:
 * PASS and 0, FAIL and 1 for a broken rule, INCOMPLETE and 3 when something could not be looked at.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInvariantsCommand, runReviewCommand } from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { runProvedTestsSandboxed, runVerifyCommand } from './verify.ts';

const RULES = '.salidium/invariants.json';
const rule = {
  id: 'CORE-NO-UI',
  kind: 'layer-boundary',
  severity: 'must',
  fromPrefix: 'src/core',
  forbiddenTargetPrefixes: ['src/ui'],
};
const file = (...rules: object[]): string => `${JSON.stringify({ version: 1, rules }, null, 2)}\n`;
const clean = {
  'package.json': '{"name":"x","type":"module"}\n',
  'src/core/a.js': 'export function a() {\n  return 1;\n}\n',
  'src/ui/b.js': 'export function b() {\n  return 2;\n}\n',
};
const bad = {
  'src/core/a.js': "import { b } from '../ui/b.js';\nexport function a() {\n  return b();\n}\n",
};

type Files = Record<string, string | null>;
const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }
}
function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    stdio: 'pipe',
  });
}
/** A repository with one commit, and with edits that are not committed. */
function repo(committed: Files, edits: Files = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'salidium-gates-')), 'repo');
  made.push(dirname(dir));
  mkdirSync(dir);
  git(dir, 'init', '-q');
  write(dir, committed);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  write(dir, edits);
  return dir;
}
function commit(dir: string, files: Files): void {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'edit');
}
const COMMANDS = {
  verify: runVerifyCommand,
  review: runReviewCommand,
  invariants: runInvariantsCommand,
};
async function run(dir: string, command: keyof typeof COMMANDS, ...args: string[]) {
  let out = '';
  const take = (text: string) => {
    out += text;
  };
  const code = await COMMANDS[command]([command, ...args], {
    home: join(dirname(dir), 'home'),
    cwd: dir,
    io: { out: take, err: take },
  });
  return { code, out };
}
/** A program for the search path: a runner that a test pretends to have. */
function program(dir: string, name: string, text: string): string {
  const bin = join(dirname(dir), 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), text);
  chmodSync(join(bin, name), 0o755);
  return bin;
}

describe('salidium invariants check', () => {
  it.each([
    ['is broken', { [RULES]: file(rule) }, { ...bad, [RULES]: '{' }, 'fail'],
    ['is broken, and no rule from before is', { [RULES]: '{' }, bad, 'incomplete'],
    ['is gone', { [RULES]: file(rule) }, { [RULES]: null }, 'incomplete'],
    ['is ignored by git', { '.gitignore': '.salidium/\n' }, { [RULES]: file(rule) }, 'incomplete'],
    [
      'has a must-rule that needs --precise',
      { [RULES]: file({ id: 'C', kind: 'soundness-ceiling', maxOpenSites: 0 }) },
      {},
      'incomplete',
    ],
    ['is fine', { [RULES]: file(rule) }, {}, 'pass'],
  ])('when the rules file %s', async (_name, committed, edits, status) => {
    const dir = repo({ ...clean, ...committed }, edits);
    const code = { pass: 0, fail: 1, incomplete: 3 }[status];
    const text = await run(dir, 'invariants', 'check');
    expect(text.out).toContain(`Status: ${status.toUpperCase()}`);
    expect(text.code).toBe(code);
    const json = await run(dir, 'invariants', 'check', '--json');
    expect(JSON.parse(json.out)).toMatchObject({ status });
    expect(json.code).toBe(code);
    const sarif = await run(dir, 'invariants', 'check', '--format=sarif');
    expect(sarif.code).toBe(code);
    if (status === 'incomplete') {
      expect(text.out).toContain('Not checked: ');
      expect(JSON.parse(sarif.out).runs[0].invocations[0].executionSuccessful).toBe(false);
    }
  });

  it('has nothing to say against a repository without rules, and says that it checked nothing', async () => {
    const found = await run(repo(clean, bad), 'invariants', 'check');
    expect(found.code).toBe(0);
    expect(found.out).toContain('Nothing was checked');
    expect(found.out).not.toContain('PASS');
  });

  it('takes the ignored file when the person names it', async () => {
    const dir = repo({ ...clean, '.gitignore': '.salidium/\n' }, { ...bad, [RULES]: file(rule) });
    const found = await run(dir, 'invariants', 'check', `--invariants=${join(dir, RULES)}`);
    expect(found.code).toBe(1);
    expect(found.out).not.toContain('Not checked');
  });
});

describe('salidium invariants init', () => {
  it('writes only rules that hold now, so that the next small edit is not stopped by them', async () => {
    const dir = repo({
      ...clean,
      ...bad,
      'src/ui/kinds.js':
        "export function name(kind) {\n  switch (kind) {\n    case 'square': return 1;\n    case 'circle': return 2;\n  }\n}\n",
    });
    const made = await run(dir, 'invariants', 'init');
    expect(made.code).toBe(0);
    expect(made.out).toMatch(
      /Left out, because it does not hold now: \[MUST\].* INV-SRC-CORE-NO-UI/,
    );
    expect(made.out).toMatch(
      /Left out, because it does not hold now: \[SHOULD\].* INV-CONTRACT-PARITY/,
    );
    expect((await run(dir, 'invariants', 'check')).out).toContain('fail=0');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'rules');
    write(dir, { 'src/ui/c.js': 'export const c = 1;\n' });
    for (const command of ['verify', 'review'] as const) {
      const found = await run(dir, command, '--fail-on-invariant', '--fail-on-risk=high');
      expect(found.code, found.out).toBe(0);
    }
  });

  it('says that there is no rule when it could write none', async () => {
    const dir = repo({ ...clean, [RULES]: file() });
    const found = await run(dir, 'invariants', 'check');
    expect(found.code).toBe(0);
    expect(found.out).toContain(`Nothing was checked: there is no rule in ${RULES}.`);
  });
});

describe('the rules of a change', () => {
  it.each(['verify', 'review'] as const)(
    '%s keeps the rule that the change takes out',
    async (command) => {
      const dir = repo({ ...clean, [RULES]: file(rule) });
      git(dir, 'branch', 'before');
      commit(dir, { ...bad, [RULES]: file({ ...rule, id: 'OTHER', fromPrefix: 'src/ui' }) });
      const found = await run(dir, command, '--base=before', '--fail-on-invariant');
      expect(found.code).toBe(1);
      expect(found.out).toContain('CORE-NO-UI');
      expect(found.out).toContain('CORE-NO-UI taken out');
    },
  );

  it.each(['verify', 'review'] as const)('%s sees a cycle in every folder', async (command) => {
    const cycles = { id: 'C', kind: 'zero-cycles', severity: 'must', archDepth: 2 };
    const dir = repo(
      { ...clean, [RULES]: file(cycles) },
      {
        ...bad,
        'src/ui/b.js': "import { a } from '../core/a.js';\nexport function b() {\n  return a;\n}\n",
      },
    );
    const found = await run(dir, command, '--fail-on-invariant');
    expect(found.out).toContain('src/core -> src/ui -> src/core');
    expect(found.code).toBe(1);
  });
});

const nodeTest = (what: string, by = '../src/add.js') =>
  `import test from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '${by}';\n${what}\n`;
const add = {
  'package.json': '{"type":"module"}\n',
  'src/add.js': 'export const add = (a, b) => a + b;\n',
};
const broken = { 'src/add.js': 'export const add = (a, b) => a - b;\n' };
const adds = "test('adds two numbers', () => assert.equal(add(1, 2), 3));";

describe('what a check is asked about', () => {
  it.each(['verify', 'review'] as const)(
    '%s does not look at the folder when the start of a range has no name',
    async (command) => {
      const dir = repo({ ...clean, [RULES]: file(rule) });
      commit(dir, bad);
      const gate = '--fail-on-invariant';
      expect((await run(dir, command, gate, '--base=HEAD~1')).code).toBe(1);
      for (const args of [['--base='], ['--base', ''], ['--base'], ['--head=HEAD~1']]) {
        const found = await run(dir, command, gate, ...args);
        expect(found.code, args.join(' ')).toBe(2);
        expect(found.out).not.toContain('PASS');
      }
    },
  );

  it.each(['verify', 'review'] as const)(
    '%s takes a folder as people write it, and does not pass for one that is not there',
    async (command) => {
      const dir = repo({ ...clean, [RULES]: file(rule) }, bad);
      const gate = '--fail-on-invariant';
      for (const prefix of ['src/core', './src/core', 'src/core/', 'src/core/a.js'])
        expect((await run(dir, command, gate, `--prefix=${prefix}`)).code, prefix).toBe(1);
      for (const prefix of ['src/cor', 'src/core/*.js', 'src/core,src/ui']) {
        const found = await run(dir, command, gate, `--prefix=${prefix}`);
        expect(found.code, prefix).toBe(3);
        expect(found.out).toContain(`no file is named ${prefix} or lies below it`);
      }
      for (const prefix of ['/src/core', '../src', 'src\\core', '.'])
        await expect(run(dir, command, gate, `--prefix=${prefix}`), prefix).rejects.toThrow(
          'Invalid --prefix path',
        );
      // A folder that the change deletes was there, and one that it adds is there now.
      write(dir, { 'src/core/a.js': null, 'src/new/c.js': 'export const c = 1;\n' });
      for (const prefix of ['src/core', 'src/new']) {
        const found = await run(dir, command, '--fail-on-risk=high', `--prefix=${prefix}`);
        expect(found.out, prefix).not.toContain('no file is named');
      }
    },
  );

  it('is not a rule check when there is no such folder', async () => {
    const dir = repo({ ...clean, [RULES]: file({ id: 'C', kind: 'zero-cycles' }) });
    expect((await run(dir, 'invariants', 'check', '--prefix=src/core')).code).toBe(0);
    expect((await run(dir, 'invariants', 'check', '--prefix=src/cor')).code).toBe(3);
  });
});

describe('check_patch', () => {
  it('keeps to rules that are not committed yet, also when the patch takes them out', async () => {
    const dir = repo(clean, { [RULES]: file(rule) });
    const gone = [`--- a/${RULES}`, '+++ /dev/null'];
    const lines = file(rule).trimEnd().split('\n');
    gone.push(`@@ -1,${lines.length} +0,0 @@`, ...lines.map((l) => `-${l}`), '');
    const edit =
      "--- a/src/core/a.js\n+++ b/src/core/a.js\n@@ -1,1 +1,2 @@\n+import { b } from '../ui/b.js';\n export function a() {\n";
    for (const patch of [edit, gone.join('\n') + edit]) {
      const home = join(dirname(dir), 'home');
      const answer = await handleEngineMcpToolCall(1, 'check_patch', { patch }, home, dir);
      expect(answer).toMatchObject({
        result: { structuredContent: { result: { verdict: 'block' } } },
      });
      expect(JSON.stringify(answer)).toContain('1 blocking (must)');
    }
  });
});

describe('SARIF', () => {
  it.each([
    ['review', 'assets/logo.png', 0],
    ['review', 'src/ui/odd.js', 3],
    ['invariants', 'assets/logo.png', 0],
    ['invariants', 'src/ui/odd.js', 3],
  ] as const)('of %s says the same as the exit code about %s', async (command, path, code) => {
    const dir = repo({ ...clean, [RULES]: file(rule) }, { [path]: 'caf\u0000e' });
    const found = await run(
      dir,
      command,
      ...(command === 'review' ? ['--fail-on-invariant'] : ['check']),
      '--format=sarif',
    );
    expect(found.code).toBe(code);
    const [{ invocations, results }] = JSON.parse(found.out).runs;
    expect(invocations).toHaveLength(1);
    expect(invocations[0].executionSuccessful).toBe(code === 0);
    expect(invocations[0].toolExecutionNotifications).toMatchObject([
      { level: code === 0 ? 'note' : 'error', message: { text: expect.stringContaining(path) } },
    ]);
    // A result becomes a warning on the pull request, and a picture deserves none.
    expect(results).toHaveLength(command === 'review' && code === 3 ? 1 : 0);
  });
});

describe('verify --run-tests', () => {
  it('passes when the tests ran, and names the one that failed', async () => {
    const dir = repo(
      { ...add, 'test/add.test.js': nodeTest(adds) },
      { 'src/add.js': 'export const add = (a, b) => b + a;\n' },
    );
    const good = await run(dir, 'verify', '--run-tests');
    expect(good.out).toContain('Status: PASS');
    expect(good.code).toBe(0);
    write(dir, broken);
    const bad = await run(dir, 'verify', '--run-tests');
    expect(bad.out).toContain('Status: FAIL');
    expect(bad.out).toMatch(/\[FAILED\] test\/add\.test\.js .*: adds two numbers/);
    expect(bad.code).toBe(1);
  });

  it.each([
    ['skips every test', nodeTest("test.skip('adds', () => {});"), 'node ran no test of this file'],
    [
      'needs a runner that is not there',
      "import { add } from '../src/add.js';\nimport { it } from 'vitest';\nit('adds', () => add());\n",
      'no allowlisted vitest',
    ],
  ])('does not pass when the only test file %s', async (_name, text, why) => {
    const dir = repo({ ...add, 'test/add.test.ts': text }, broken);
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const found = await run(dir, 'verify', '--run-tests');
    expect(found.out).toContain('Status: INCOMPLETE');
    expect(found.out).toContain(why);
    expect(found.out).not.toContain('(passed)');
    expect(found.code).toBe(3);
  });

  it.each([
    ["import 'node:test';\n"],
    ["import { test } from 'node:test';\nprocess.exit(0);\ntest('adds', () => {});\n"],
    ['/* test("adds", () => {}); */\n'],
  ])('does not pass when node ran the file and no test in it: %j', async (rest) => {
    const dir = repo(
      { ...add, 'test/add.test.js': `import { add } from '../src/add.js';\n${rest}` },
      broken,
    );
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const found = await run(dir, 'verify', '--run-tests');
    expect(found.out).toContain('node ran no test of this file');
    expect(found.code).toBe(3);
  });

  it('passes with a test that is a plain script', async () => {
    const text =
      "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.equal(typeof add(1, 2), 'number');\n";
    const dir = repo({ ...add, 'test/add.test.js': text }, broken);
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const found = await run(dir, 'verify', '--run-tests');
    expect(found.out).toContain('[PASSED] test/add.test.js');
    expect(found.code).toBe(0);
  });

  const scripts = (test: string, more = {}): string =>
    `${JSON.stringify({ name: 'x', type: 'module', scripts: { test }, ...more })}\n`;
  it.each([
    ['the scripts of package.json', { 'package.json': scripts('b') }, 0],
    ['how CI runs', { '.github/workflows/ci.yml': 'on: push\n' }, 0],
    ['a comment', { 'src/add.js': `// Adds.\n${add['src/add.js']}` }, 0],
    ['a dependency', { 'package.json': scripts('a', { dependencies: { left: '1' } }) }, 3],
    ['a script of CI', { '.github/scripts/a.js': 'export const a = 1;\n' }, 3],
    ['settings that code reads', { 'src/limits.json': '{ "most": 2 }\n' }, 3],
  ] as [string, Files, number][])('needs a test only for code: %s', async (_name, edit, code) => {
    const dir = repo(
      { ...add, 'package.json': scripts('a'), 'src/limits.json': '{ "most": 1 }\n' },
      edit,
    );
    expect((await run(dir, 'verify', '--run-tests')).code).toBe(code);
  });

  it('does not pass when no test covers the change, and does when no code changed', async () => {
    const dir = repo({ ...add, 'notes.md': 'a\n' }, broken);
    const found = await run(dir, 'verify', '--run-tests');
    expect(found.out).toContain('no test ran: none was found that covers this change');
    expect(found.code).toBe(3);
    write(dir, { ...add, 'notes.md': 'b\n' });
    expect((await run(dir, 'verify', '--run-tests')).code).toBe(0);
  });

  it('runs the Rust file that is named, and does not take a filter that fits nothing for a pass', async () => {
    const dir = repo(
      {
        'Cargo.toml': '[package]\nname = "calc"\n',
        'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
        'tests/math.rs': 'use calc::add;\n\n#[test]\nfn adds() { assert_eq!(add(1, 2), 3); }\n',
      },
      { 'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a - b }\n' },
    );
    const bin = program(
      dir,
      'cargo',
      `#!/bin/sh
if [ "$*" = "test --test math" ]; then
  echo "test adds ... FAILED"; echo "test result: FAILED. 0 passed; 1 failed; 0 ignored"; exit 101
fi
echo "running 0 tests"; echo "test result: ok. 0 passed; 0 failed; 0 ignored; 1 filtered out"
`,
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const found = await run(dir, 'verify', '--run-tests');
    expect(found.out).toContain('Status: FAIL');
    expect(found.out).toMatch(/\[FAILED\] tests\/math\.rs .*: adds/);
  });

  it('starts vitest for the one file, and blames no file for another', async () => {
    const test = (name: string, value: number) =>
      `import { expect, it } from 'vitest';\nimport { ${name} } from '../src/${name}';\nit('${name} is one', () => { expect(${name}()).toBe(${value}); });\n`;
    const vitest = join(import.meta.dirname, '../../../../node_modules/vitest');
    const dir = repo(
      {
        'package.json': '{"type":"module"}\n',
        '.gitignore': 'node_modules\n',
        'src/a.ts': 'export const a = () => 1;\n',
        'src/b.ts': 'export const b = () => 1;\n',
        'test/a.test.ts': test('a', 1),
        'test/b.test.ts': test('b', 99),
      },
      { 'src/a.ts': 'export const a = () => 1 + 0;\n' },
    );
    write(dir, {
      'node_modules/.bin/vitest': `#!/bin/sh\nexec "${process.execPath}" "${vitest}/vitest.mjs" "$@"\n`,
    });
    chmodSync(join(dir, 'node_modules/.bin/vitest'), 0o755);
    symlinkSync(realpathSync(vitest), join(dir, 'node_modules/vitest'));
    const good = await run(dir, 'verify', '--run-tests');
    expect(good.out).toContain('[PASSED] test/a.test.ts (vitest');
    expect(good.code).toBe(0);
    write(dir, { 'src/a.ts': 'export const a = () => 2;\n' });
    const bad = await run(dir, 'verify', '--run-tests');
    expect(bad.out).toMatch(/\[FAILED\] test\/a\.test\.ts .*: a is one/);
    expect(bad.out).not.toContain('b is one');
    expect(bad.code).toBe(1);
  }, 30_000);

  it('names the tests that the limit and the time left out', async () => {
    const dir = repo({
      ...add,
      'test/a.test.js': nodeTest(adds),
      'test/b.test.js': nodeTest(adds),
    });
    const both = ['test/a.test.js', 'test/b.test.js'];
    const limited = await runProvedTestsSandboxed(dir, both, { maxTests: 1 });
    expect(limited).toMatchObject({ ran: 1, passed: 1, skipped: 1 });
    expect(limited.notRun).toEqual([
      { path: 'test/b.test.js', reason: expect.stringContaining('runs at most 1 test files') },
    ]);
  });
});

describe('the command that is suggested', () => {
  it('names every test that a change needs, also in another language', async () => {
    const files: Files = { ...add, 'lib/mean.py': 'def mean(a):\n    return a\n' };
    for (let i = 10; i < 25; i++) files[`test/t${i}.test.js`] = nodeTest(adds);
    files['test/with space.test.js'] = nodeTest(adds);
    files['lib/test_mean.py'] =
      'from lib.mean import mean\n\ndef test_mean():\n    assert mean(1)\n';
    const edits = { ...broken, 'lib/mean.py': 'def mean(a):\n    return a + 1\n' };
    const { out } = await run(repo(files, edits), 'verify');
    const command = /Suggested minimal test command: (.*)/.exec(out)?.[1] ?? '';
    for (let i = 10; i < 25; i++) expect(command).toContain(`test/t${i}.test.js`);
    expect(command).toMatch(
      /^pytest lib\/test_mean\.py && node --test .* 'test\/with space\.test\.js'$/,
    );
  });
});

describe('what verify says beside its status', () => {
  it('records "passed" for a session only when tests ran', async () => {
    const dir = repo({ ...add, 'test/add.test.js': nodeTest(adds) }, broken);
    const without = await run(dir, 'verify', '--session=abc123');
    expect(without.out).toContain('(unverified) on session abc123');
    write(dir, { 'src/add.js': 'export const add = (a, b) => b + a;\n' });
    const withTests = await run(dir, 'verify', '--session=abc123', '--run-tests');
    expect(withTests.out).toContain('(passed) on session abc123');
    // The tests of an edit that was not looked at are not known, so they did not run.
    writeFileSync(join(dir, 'src/odd.js'), Buffer.from([0x65, 0xff, 0xfe, 0x0a]));
    const half = await run(dir, 'verify', '--session=abc123', '--run-tests');
    expect(half.out).toContain('Status: INCOMPLETE');
    expect(half.out).toContain('(unverified) on session abc123');
  });

  it('does not say PASS above a patch that is blocked, and says why it is', async () => {
    const dir = repo({ ...clean, [RULES]: file(rule) });
    write(dir, bad);
    writeFileSync(join(dirname(dir), 'p.diff'), execFileSync('git', ['-C', dir, 'diff']));
    git(dir, 'checkout', '-q', '.');
    const found = await run(dir, 'verify', `--patch=${join(dirname(dir), 'p.diff')}`);
    expect(found.out).toContain('Status: FAIL');
    expect(found.out).toContain('1 blocking (must) architectural invariant violation(s).');
    expect(found.code).toBe(1);
  });
});
