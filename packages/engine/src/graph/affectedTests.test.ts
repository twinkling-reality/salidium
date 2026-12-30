import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { type AffectedTestsReport, isLoadedByTest, selectAffectedTests } from './affected-tests.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

/** What is selected for `edit`, on disk or as a commit of its own. */
async function select(files: Files, edit: Files, committed = false): Promise<AffectedTestsReport> {
  repo = new TestRepo(files);
  const baseSnapshot = await repo.snapshot();
  if (committed) {
    repo.commit(edit);
    return selectAffectedTests({
      sourceId: REPO_ID,
      baseSnapshot,
      afterSnapshot: await repo.snapshot(),
    });
  }
  repo.write(edit);
  return selectAffectedTests({
    sourceId: REPO_ID,
    baseSnapshot,
    workingTree: repo.edits(baseSnapshot),
  });
}
const proved = (r: AffectedTestsReport): string[] => r.provedTests.map((t) => t.path).sort();

const PAY = 'export function total(a: number) {\n  return a + 1;\n}\n';
const PAY_2 = PAY.replace('+ 1', '+ 2');
const RUN = "test('t', () => cart());\n";

describe('a test is found through every kind of import', () => {
  const CASES: Record<string, [Files, Files, string]> = {
    'a path alias': [
      {
        'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
        'src/pay.ts': PAY,
        'src/cart.ts':
          "import { total } from '@/pay';\nexport function cart() {\n  return total(1);\n}\n",
        'test/checkout.test.ts': `import { cart } from '@/cart';\n${RUN}`,
      },
      { 'src/pay.ts': PAY_2 },
      'test/checkout.test.ts',
    ],
    'a constant behind a path alias': [
      {
        'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'src/limits.ts': 'export const LIMIT = 5;\n',
        'src/cart.ts':
          "import { LIMIT } from '@/limits';\nexport const cart = (n: number) => n < LIMIT;\n",
        'test/checkout.test.ts': `import { cart } from '@/cart';\n${RUN}`,
      },
      { 'src/limits.ts': 'export const LIMIT = 6;\n' },
      'test/checkout.test.ts',
    ],
    'import()': [
      {
        'src/pay.ts': PAY,
        'src/cart.ts':
          "export const cart = () => import('./pay').then((pay) => Object.values(pay));\n",
        'test/checkout.test.ts': `import { cart } from '../src/cart';\n${RUN}`,
      },
      { 'src/pay.ts': PAY_2 },
      'test/checkout.test.ts',
    ],
    'require()': [
      {
        'src/pay.js': 'exports.limit = 5;\n',
        'src/cart.js': "exports.cart = (n) => n < require('./pay').limit;\n",
        'test/checkout.test.js': `const { cart } = require('../src/cart');\n${RUN}`,
      },
      { 'src/pay.js': 'exports.limit = 6;\n' },
      'test/checkout.test.js',
    ],
    'a Python module taken from its package': [
      {
        'shop/__init__.py': '',
        'shop/pay.py': 'LIMIT = 5\n',
        'shop/cart.py': 'from shop import pay\n\ndef cart():\n    return pay.LIMIT\n',
        'tests/test_checkout.py':
          'from shop.cart import cart\n\ndef test_cart():\n    assert cart()\n',
      },
      { 'shop/pay.py': 'LIMIT = 6\n' },
      'tests/test_checkout.py',
    ],
    'a workspace package': [
      {
        'package.json': '{"private":true,"workspaces":["packages/*"]}',
        'packages/core/package.json': '{"name":"@acme/core","main":"src/index.ts"}',
        'packages/core/src/index.ts': 'export const LIMIT = 5;\n',
        'packages/web/package.json': '{"name":"@acme/web","dependencies":{"@acme/core":"*"}}',
        'packages/web/test/web.test.ts':
          "import { LIMIT } from '@acme/core';\ntest('t', () => LIMIT);\n",
      },
      { 'packages/core/src/index.ts': 'export const LIMIT = 6;\n' },
      'packages/web/test/web.test.ts',
    ],
    'a test in the package of a Go constant': [
      {
        'go.mod': 'module ex.com/s\n\ngo 1.22\n',
        'pay/limits.go': 'package pay\n\nconst Limit = 5\n',
        'pay/pay_test.go':
          'package pay\n\nimport "testing"\n\nfunc TestLimit(t *testing.T) {\n\tif Limit != 5 {\n\t\tt.Fatal()\n\t}\n}\n',
      },
      { 'pay/limits.go': 'package pay\n\nconst Limit = 6\n' },
      'pay/pay_test.go',
    ],
  };
  it.each(Object.entries(CASES))('%s', async (_name, [files, edit, test]) => {
    const report = await select(files, edit);
    expect(proved(report)).toEqual([test]);
    expect(report.uncoveredEntrypoints).toEqual([]);
  });
});

describe('a file that is gone and still imported', () => {
  const SHOP: Files = {
    'src/pay.ts': PAY,
    'src/cart.ts':
      "import { total } from './pay';\nexport function cart() {\n  return total(1);\n}\n",
    'src/web.ts': "import { cart } from './cart';\nexport function web() {\n  return cart();\n}\n",
    'test/checkout.test.ts': `import { cart } from '../src/cart';\n${RUN}`,
    'test/unit.test.ts': "import { total } from '../src/pay';\ntest('t', () => total(1));\n",
    'test/web.test.ts': "import { web } from '../src/web';\ntest('t', () => web());\n",
    'test/other.test.ts': "test('t', () => 1);\n",
  };
  const ALL = ['test/checkout.test.ts', 'test/unit.test.ts', 'test/web.test.ts'];

  it.each([
    ['deleted', { 'src/pay.ts': null }, false],
    ['deleted in a commit', { 'src/pay.ts': null }, true],
    ['renamed', { 'src/pay.ts': null, 'src/billing.ts': PAY }, false],
    ['renamed in a commit', { 'src/pay.ts': null, 'src/billing.ts': PAY }, true],
  ] as const)('%s: its tests are affected', async (_name, edit, committed) => {
    expect(proved(await select(SHOP, edit, committed))).toEqual(ALL);
  });

  it('a Python module that was in a package', async () => {
    const report = await select(
      {
        'shop/__init__.py': '',
        'shop/pay.py': 'LIMIT = 5\n',
        'tests/test_pay.py': 'from shop import pay\n\ndef test_pay():\n    assert pay.LIMIT\n',
      },
      { 'shop/pay.py': null },
    );
    expect(proved(report)).toEqual(['tests/test_pay.py']);
  });

  it('is not affected when another file took its place', async () => {
    const report = await select(SHOP, { 'src/pay.ts': null, 'src/pay/index.ts': PAY });
    expect(proved(report)).toEqual(ALL);
    expect(report.provedTests.find((t) => t.path === 'test/unit.test.ts')?.reasons).toContain(
      'imports:src/pay/index.ts',
    );
  });
});

describe('that no test was found is said as a fact only when it is one', () => {
  const NONE = 'has 0 affected tests covering it';
  const LONELY: Files = {
    'src/pay.ts': PAY,
    'src/data.json': '{"a":1}\n',
    'test/other.test.ts': "test('t', () => 1);\n",
  };

  it('every import was followed', async () => {
    const report = await select(LONELY, { 'src/pay.ts': PAY_2 });
    expect(report.gaps).toEqual([]);
    expect(report.summary.complete).toBe(true);
    expect(report.uncoveredEntrypoints[0]?.reason).toContain(NONE);
  });

  it.each([
    [
      'an import in a test leads to no file',
      { 'test/other.test.ts': "import { all } from '../dist/all.js';\ntest('t', () => all());\n" },
      'test/other.test.ts:1',
    ],
    [
      'code that a test loads makes the name at run time',
      {
        'test/other.test.ts':
          "import { load } from '../src/load';\ntest('t', () => load('pay'));\n",
        'src/load.ts': 'export const load = (name: string) => import(`./${name}.ts`);\n',
      },
      'src/load.ts:1',
    ],
    [
      'tests are written in a language whose imports are not read',
      { 'test/all_test.rb': "require_relative '../src/pay'\n" },
      'test/all_test.rb',
    ],
  ])('%s', async (_name, more, place) => {
    const report = await select({ ...LONELY, ...more }, { 'src/pay.ts': PAY_2 });
    expect(report.summary.complete).toBe(false);
    expect(report.gaps.join('\n')).toContain(place);
    // The file is still in the list, so a gate does not pass because of what is not known.
    expect(report.uncoveredEntrypoints.map((u) => u.path)).toEqual(['src/pay.ts']);
    expect(report.uncoveredEntrypoints[0]?.reason).not.toContain(NONE);
  });

  it('a program that no test loads does not make it unsure', async () => {
    const report = await select(
      { ...LONELY, 'scripts/run.ts': 'export const run = (name: string) => import(name);\n' },
      { 'src/pay.ts': PAY_2 },
    );
    expect(report.summary.complete).toBe(true);
  });

  it('a changed file that code does not import, such as JSON', async () => {
    const report = await select(LONELY, { 'src/data.json': '{"a":2}\n' });
    expect(report.summary.complete).toBe(false);
    expect(report.gaps.join('\n')).toContain('src/data.json');
  });

  it('a text file has no tests', async () => {
    const report = await select({ ...LONELY, 'README.md': 'a\n' }, { 'README.md': 'b\n' });
    expect(report.summary.complete).toBe(true);
  });

  it('a chain that is longer than it was followed', async () => {
    const files: Files = { 'src/f0.ts': PAY };
    for (let i = 1; i <= 7; i++)
      files[`src/f${i}.ts`] = `import * as f from './f${i - 1}';\nexport const v${i} = f;\n`;
    files['test/far.test.ts'] = "import { v7 } from '../src/f7';\ntest('t', () => v7);\n";
    const report = await select(files, { 'src/f0.ts': PAY_2 });
    expect(proved(report)).toEqual([]);
    expect(report.summary.complete).toBe(false);
    expect(report.gaps.join('\n')).toContain('5 steps');
  });

  it('Rust keeps tests in the file itself', async () => {
    const report = await select(
      {
        'Cargo.toml': '[package]\nname = "s"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod pay;\npub mod cart;\n',
        'src/pay.rs': 'pub const LIMIT: i32 = 5;\n',
        'src/cart.rs':
          'use crate::pay::LIMIT;\n\npub fn cart() -> i32 { LIMIT }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn t() { assert_eq!(cart(), 5); }\n}\n',
      },
      { 'src/pay.rs': 'pub const LIMIT: i32 = 6;\n' },
    );
    expect(report.summary.complete).toBe(false);
    expect(report.gaps.join('\n')).toContain('src/cart.rs');
    expect(report.uncoveredEntrypoints).toEqual([]);
  });
});

describe('which changed file a test stands behind', () => {
  const fn = (name: string, body = '1'): string =>
    `export function ${name}() {\n  return ${body};\n}\n`;
  const load = (name: string): string => `import { ${name} } from './${name}';\n`;
  const FILES: Files = {
    'src/a.ts': fn('a'),
    'src/b.ts': fn('b'),
    'src/lonely.ts': fn('lonely'),
    'src/user.ts': load('lonely') + fn('user', 'lonely()'),
    'src/both.ts': load('a') + load('b') + fn('both', 'a() + b()'),
    'test/sum.test.ts': "import { both } from '../src/both';\ntest('t', () => both());\n",
  };
  const edit = (...names: string[]): Files =>
    Object.fromEntries(names.map((n) => [`src/${n}.ts`, fn(n, '2')]));
  const uncovered = (r: AffectedTestsReport): string[] => r.uncoveredEntrypoints.map((u) => u.path);

  it('all of them, when they share the way to it', async () => {
    const report = await select(FILES, edit('a', 'b'));
    expect(report.provedTests).toMatchObject([
      { path: 'test/sum.test.ts', reachedFrom: ['src/a.ts', 'src/b.ts'] },
    ]);
    expect(uncovered(report)).toEqual([]);
  });

  it('not one that no test reaches, whichever comes first', async () => {
    for (const names of [
      ['b', 'lonely'],
      ['a', 'b', 'lonely'],
    ]) {
      const report = await select(FILES, edit(...names));
      expect(report.provedTests[0]?.reachedFrom).toEqual(
        names.filter((n) => n !== 'lonely').map((n) => `src/${n}.ts`),
      );
      expect(uncovered(report)).toEqual(['src/lonely.ts']);
    }
  });

  it('not the first one, only because it is the first', async () => {
    const files = {
      ...FILES,
      'src/aa.ts': fn('aa'),
      'src/uses.ts': load('aa') + fn('uses', 'aa()'),
    };
    const report = await select(files, edit('aa', 'b'));
    expect(uncovered(report)).toEqual(['src/aa.ts']);
    expect(report.provedTests[0]?.reachedFrom).toEqual(['src/b.ts']);
  });

  it('which the short way finds too, and no more than that', async () => {
    const report = await select(FILES, edit('a', 'b', 'lonely'));
    const snapshot = await (repo as TestRepo).snapshot();
    for (const { path, by } of report.reach)
      expect(isLoadedByTest(snapshot, path), path).toBe(by === 'sure');
    expect(isLoadedByTest(snapshot, 'src/a.ts', { maxHops: 1 })).toBe(false);
  });

  it('one file of many, however many there are', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `n${String.fromCharCode(97 + i)}`);
    const files: Files = {
      ...Object.fromEntries(names.map((n) => [`src/${n}.ts`, fn(n)])),
      'src/both.ts': names.map(load).join('') + fn('both', names.map((n) => `${n}()`).join(' + ')),
      'test/sum.test.ts': FILES['test/sum.test.ts'] as string,
      'src/lonely.ts': fn('lonely'),
    };
    const report = await select(files, edit(...names, 'lonely'));
    expect(uncovered(report)).toEqual(['src/lonely.ts']);
  });

  it('by a name alone, when a step on the way is no more than that', async () => {
    const files: Files = {
      'src/job.ts': 'export class Job {\n  restart() {\n    return 1;\n  }\n}\n',
      'src/again.ts': 'export function again(x: any) {\n  return x.restart();\n}\n',
      'src/pay.ts': PAY,
      'test/again.test.ts':
        "import { again } from '../src/again';\ntest('t', () => again({ restart: () => 1 }));\n",
      'test/pay.test.ts': "test('t', () => 1);\n",
    };
    const report = await select(files, {
      'src/job.ts': (files['src/job.ts'] as string).replace('1', '2'),
      'src/pay.ts': PAY_2,
      'src/again.ts': (files['src/again.ts'] as string).replace('x.restart()', '[x.restart()]'),
    });
    expect(report.reach).toEqual([
      { path: 'src/again.ts', by: 'sure', tests: ['test/again.test.ts'], testCount: 1 },
      { path: 'src/job.ts', by: 'by-name', tests: ['test/again.test.ts'], testCount: 1 },
      { path: 'src/pay.ts', by: 'by-name', tests: ['test/pay.test.ts'], testCount: 1 },
    ]);
  });
});

describe('a file that takes everything of another by a star', () => {
  // `use num::*` beside `i32::ZERO`: the star stood in a pattern as if it were a name.
  const CASES: Record<string, [Files, Files, string]> = {
    Rust: [
      {
        'Cargo.toml': '[package]\nname = "s"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod num;\npub mod big;\n',
        'src/num.rs': 'pub(crate) const ZERO: i32 = 0;\npub const ONE: i32 = 1;\n',
        'src/big.rs': 'use crate::num::*;\n\npub fn big() -> i32 { ZERO + ONE + other::ZERO }\n',
        'tests/big_test.rs': 'use s::big::big;\n#[test]\nfn t() { assert_eq!(big(), 1); }\n',
      },
      { 'src/num.rs': 'pub(crate) const ZERO: i32 = 1;\npub const ONE: i32 = 1;\n' },
      'tests/big_test.rs',
    ],
    Python: [
      {
        'shop/__init__.py': '',
        'shop/num.py': 'def _zero():\n    return 0\n\n\ndef one():\n    return 1\n',
        'shop/big.py':
          'from .num import *\n\n\ndef big(other):\n    return one() + other._zero()\n',
        'tests/test_big.py':
          'from shop.big import big\n\n\ndef test_big():\n    assert big(None) == 1\n',
      },
      {
        'shop/num.py': 'def _zero():\n    return 2\n\n\ndef one():\n    return 1\n',
      },
      'tests/test_big.py',
    ],
    Go: [
      {
        'go.mod': 'module example.com/s\n',
        'num/num.go': 'package num\n\nconst zero = 0\n\nfunc One() int { return 1 + zero }\n',
        'big/big.go':
          'package big\n\nimport . "example.com/s/num"\n\ntype t struct{ zero int }\n\nfunc Big(x t) int { return One() + x.zero }\n',
        'big/big_test.go':
          'package big\n\nimport "testing"\n\nfunc TestBig(t *testing.T) { Big(nil) }\n',
      },
      { 'num/num.go': 'package num\n\nconst zero = 2\n\nfunc One() int { return 1 + zero }\n' },
      'big/big_test.go',
    ],
  };
  it.each(Object.entries(CASES))('%s', async (_name, [files, edit, test]) => {
    const report = await select(files, edit);
    expect(proved(report)).toEqual([test]);
    expect(report.reach).toMatchObject([{ path: Object.keys(edit)[0], by: 'sure' }]);
  });
});
