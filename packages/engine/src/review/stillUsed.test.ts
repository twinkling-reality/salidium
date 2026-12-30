import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeChangeReview, type ChangeReviewReport } from './change-review.ts';
import { formatChangeReviewMarkdown } from './formatters.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

async function review(files: Files, edit: Files): Promise<ChangeReviewReport> {
  repo = new TestRepo(files);
  const baseSnapshot = await repo.snapshot();
  const baseSymbols = SymbolIndex.build(baseSnapshot);
  repo.write(edit);
  return analyzeChangeReview({
    sourceId: REPO_ID,
    baseSnapshot,
    baseSymbols,
    workingTree: repo.edits(baseSnapshot),
  });
}
/** `name from path: user:line, ...` for each name that is gone and still used. */
const still = (r: ChangeReviewReport): string[] =>
  r.blastRadius.stillUsed.map(
    (u) => `${u.name} from ${u.path}: ${u.uses.map((l) => `${l.path}:${l.startLine}`).join(', ')}`,
  );

const KEEP = 'export function other() {\n  return 3;\n}\n';
const PAY = `${KEEP}export function total(a: number) {\n  return a + 1;\n}\n`;
const SHOP: Files = {
  'src/pay.ts': PAY,
  'src/cart.ts': "import { total } from './pay';\nexport const cart = () => total(1);\n",
  'src/web.ts': "import { cart } from './cart';\nexport const web = () => cart();\n",
  'src/quiet.ts': "import { other } from './pay';\nexport const quiet = () => other();\n",
};

describe('a name that is gone and still used', () => {
  it.each([
    ['removed', KEEP],
    ['renamed', PAY.replace('total', 'sum')],
    ['no longer exported', PAY.replace('export function total', 'function total')],
  ])('%s', async (_name, pay) => {
    const report = await review(SHOP, { 'src/pay.ts': pay });
    expect(still(report)).toEqual(['total from src/pay.ts: src/cart.ts:1']);
    expect(report.blastRadius.impactedFiles).toEqual(
      expect.arrayContaining(['src/cart.ts', 'src/web.ts']),
    );
    expect(report.summary.riskLevel).toBe('high');
  });

  it('its file is deleted', async () => {
    const report = await review(SHOP, { 'src/pay.ts': null });
    expect(still(report)).toEqual(['src/pay.ts from src/pay.ts: src/cart.ts:1, src/quiet.ts:1']);
    expect(report.blastRadius.impactedFiles).toEqual(['src/cart.ts', 'src/quiet.ts', 'src/web.ts']);
    expect(report.summary.riskLevel).toBe('high');
  });

  it.each<[string, Files, Files, string]>([
    [
      'a constant',
      {
        'src/pay.ts': 'export const LIMIT = 5;\nexport const other = 1;\n',
        'src/cart.ts': "import { LIMIT } from './pay';\nexport const cart = LIMIT;\n",
      },
      { 'src/pay.ts': 'export const other = 1;\n' },
      'LIMIT from src/pay.ts: src/cart.ts:1',
    ],
    [
      'a type',
      {
        'src/pay.ts': 'export interface Order {\n  id: string;\n}\nexport const other = 1;\n',
        'src/cart.ts':
          "import type { Order } from './pay';\nexport const cart = (o: Order) => o;\n",
      },
      { 'src/pay.ts': 'export const other = 1;\n' },
      'Order from src/pay.ts: src/cart.ts:1',
    ],
    [
      'a name taken from the whole module',
      {
        'src/pay.ts': PAY,
        'src/cart.ts': "import * as pay from './pay';\n\nexport const cart = () => pay.total(1);\n",
      },
      { 'src/pay.ts': KEEP },
      'total from src/pay.ts: src/cart.ts:3',
    ],
    [
      'a name behind a file that hands everything on',
      {
        'src/pay.ts': PAY,
        'src/index.ts': "export * from './pay';\n",
        'src/cart.ts': "import { total } from './index';\nexport const cart = () => total(1);\n",
      },
      { 'src/pay.ts': KEEP },
      'total from src/pay.ts: src/cart.ts:1',
    ],
    [
      'a CommonJS name',
      {
        'src/pay.js': 'exports.total = (a) => a;\nexports.other = (a) => a;\n',
        'src/cart.js': "const { total } = require('./pay');\nexports.cart = () => total(1);\n",
      },
      { 'src/pay.js': 'exports.other = (a) => a;\n' },
      'total from src/pay.js: src/cart.js:1',
    ],
    [
      'a name inside a named module',
      {
        'src/pay.ts': PAY,
        'src/index.ts': "export * as pay from './pay';\n",
        'src/cart.ts':
          "import { pay } from './index';\nexport const cart = (o: { total: 1 }) =>\n  pay.total(o.total);\n",
      },
      { 'src/pay.ts': KEEP },
      'total from src/pay.ts: src/cart.ts:3',
    ],
    [
      'a name of a module that is loaded where it is used',
      {
        'src/pay.ts': PAY,
        'src/cart.ts': "export const cart = () => import('./pay').then((m) => m.total(1));\n",
      },
      { 'src/pay.ts': KEEP },
      'total from src/pay.ts: src/cart.ts:1',
    ],
    [
      'a key of the default object',
      {
        'src/pay.ts': `${PAY}export default { sum: total, other };\n`,
        'src/cart.ts': "import pay from './pay';\nexport const cart = () => pay.sum(1);\n",
      },
      { 'src/pay.ts': `${PAY}export default { other };\n` },
      'sum from src/pay.ts: src/cart.ts:2',
    ],
    [
      'the default',
      {
        'src/pay.ts': `${PAY}export default total;\n`,
        'src/cart.ts': "import sum from './pay';\nexport const cart = () => sum(1);\n",
        'src/Cart.vue': "<script setup>\nimport sum from './pay'\n</script>\n",
        'src/quiet.vue': "<script>\nimport { other } from './pay'\nexport default {}\n</script>\n",
      },
      { 'src/pay.ts': PAY },
      'default from src/pay.ts: src/cart.ts:1, src/Cart.vue:2',
    ],
    [
      'a name that is given out under another one now',
      {
        'src/pay.ts': `${PAY.replace('export function total', 'function total')}export { total as sum };\n`,
        'src/cart.ts': "import { sum } from './pay';\nexport const cart = () => sum(1);\n",
      },
      {
        'src/pay.ts': `${PAY.replace('export function total', 'function total')}export { total as amount };\n`,
      },
      'sum from src/pay.ts: src/cart.ts:1',
    ],
    [
      'a Python name',
      {
        'shop/__init__.py': '',
        'shop/pay.py': 'def total(a):\n    return a\n\n\ndef other(a):\n    return a\n',
        'shop/cart.py': 'from shop import pay\n\n\ndef cart():\n    return pay.total(1)\n',
      },
      { 'shop/pay.py': 'def other(a):\n    return a\n' },
      'total from shop/pay.py: shop/cart.py:5',
    ],
    [
      'a Go name',
      {
        'go.mod': 'module ex.com/s\n\ngo 1.22\n',
        'pay/pay.go':
          'package pay\n\nfunc Total(a int) int {\n\treturn a\n}\n\nfunc Other(a int) int {\n\treturn a\n}\n',
        'cart/cart.go':
          'package cart\n\nimport "ex.com/s/pay"\n\nfunc Cart() int {\n\treturn pay.Total(1)\n}\n',
      },
      { 'pay/pay.go': 'package pay\n\nfunc Other(a int) int {\n\treturn a\n}\n' },
      'Total from pay/pay.go: cart/cart.go:6',
    ],
  ])('%s', async (_name, files, edit, line) => {
    expect(still(await review(files, edit))).toEqual([line]);
  });

  it.each<[string, Files]>([
    [
      'its user was changed too',
      {
        'src/pay.ts': PAY.replace('total', 'sum'),
        'src/cart.ts': "import { sum } from './pay';\nexport const cart = () => sum(1);\n",
      },
    ],
    [
      'the file hands it on from its new place',
      { 'src/pay.ts': `export { total } from './sum';\n${KEEP}`, 'src/sum.ts': PAY },
    ],
    [
      'the file hands everything on from its new place',
      { 'src/pay.ts': `export * from './sum';\n`, 'src/sum.ts': PAY },
    ],
    [
      'the file hands on a library that may hold it',
      { 'src/pay.ts': `export * from 'some-library';\n${KEEP}` },
    ],
    ['only its body changed', { 'src/pay.ts': PAY.replace('+ 1', '+ 2') }],
    [
      'it is a constant now',
      { 'src/pay.ts': `export const total = (a: number) => a + 1;\n${KEEP}` },
    ],
    ['the file became a folder', { 'src/pay.ts': null, 'src/pay/index.ts': PAY }],
  ])('nothing is said when %s', async (_name, edit) => {
    expect(still(await review(SHOP, edit))).toEqual([]);
  });

  it('nothing is said of a property of the same name in a file that takes the whole module', async () => {
    const report = await review(
      {
        'src/pay.ts': PAY,
        'src/cart.ts':
          "import * as pay from './pay';\nexport const cart = (o: { total: 1 }) => pay.other(o.total);\n",
      },
      { 'src/pay.ts': KEEP },
    );
    expect(still(report)).toEqual([]);
  });

  it('every user is counted, not only the first ones', async () => {
    const users = Array.from({ length: 40 }, (_, i) => [
      `src/u${i}.ts`,
      `import { total } from './pay';\nexport const u${i} = total(1);\n`,
    ]);
    const report = await review(
      { 'src/pay.ts': PAY, ...Object.fromEntries(users) },
      { 'src/pay.ts': KEEP },
    );
    expect(report.blastRadius.stillUsed[0]?.uses).toHaveLength(40);
    expect(report.blastRadius.impactedFiles).toHaveLength(40);
  });

  it.each([
    [199, '199 names or files are gone and still used'],
    [230, '200 or more names or files are gone and still used'],
  ])('the reason for the risk of %i names says when not all are counted', async (n, said) => {
    const names = Array.from({ length: n }, (_, i) => `n${i}`);
    const report = await review(
      {
        'src/pay.ts': KEEP + names.map((name) => `export const ${name} = 1;\n`).join(''),
        'src/cart.ts': `import { ${names.join(', ')} } from './pay';\nexport const cart = [${names.join(', ')}];\n`,
      },
      { 'src/pay.ts': KEEP },
    );
    expect(report.summary.riskReasons).toContain(said);
  });

  it('the list in Markdown says how many names it leaves out', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `n${i}`);
    const report = await review(
      {
        'src/pay.ts': names.map((n) => `export const ${n} = 1;\n`).join(''),
        'src/cart.ts': `import { ${names.join(', ')} } from './pay';\n`,
      },
      { 'src/pay.ts': 'export const x = 1;\n' },
    );
    expect(formatChangeReviewMarkdown(report)).toContain('5 more are not named here.');
  });

  it('nothing is said of a Go name that moved to another file of its package', async () => {
    const report = await review(
      {
        'go.mod': 'module ex.com/s\n\ngo 1.22\n',
        'pay/pay.go': 'package pay\n\nfunc Total() int {\n\treturn 1\n}\n',
        'cart/cart.go':
          'package cart\n\nimport "ex.com/s/pay"\n\nfunc Cart() int {\n\treturn pay.Total()\n}\n',
      },
      {
        'pay/pay.go': 'package pay\n',
        'pay/total.go': 'package pay\n\nfunc Total() int {\n\treturn 1\n}\n',
      },
    );
    expect(still(report)).toEqual([]);
  });
});
