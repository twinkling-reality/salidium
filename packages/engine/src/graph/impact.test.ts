import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeChangeReview } from '../review/change-review.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeTransitiveImpact } from './impact.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

const PAY = 'export function total(a: number) {\n  return a + 1;\n}\n';
const PAY_2 = PAY.replace('+ 1', '+ 2');
const TSCONFIG = '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}';
/** A step further, so that a use is seen to go on. */
const PAGE = "import { cart } from './cart';\nexport function page() {\n  return cart(1);\n}\n";

/** What is changed: name, files, edit; then the files that must be there, and the ones that must not. */
const CASES: Record<string, [string, Files, Files, string[], string[]?]> = {
  'a constant that is read': [
    'LIMIT',
    {
      'src/limits.ts': 'export const LIMIT = 5;\n',
      'src/cart.ts':
        "import { LIMIT } from './limits';\nexport function cart(n: number) {\n  return n < LIMIT;\n}\n",
      'src/page.ts': PAGE,
      'src/other.ts': 'export function other(LIMIT: number) {\n  return LIMIT;\n}\n',
    },
    { 'src/limits.ts': 'export const LIMIT = 6;\n' },
    ['src/cart.ts', 'src/page.ts'],
    ['src/other.ts'],
  ],
  'a constant read in its own file': [
    'LIMIT',
    {
      'src/cart.ts':
        'const LIMIT = 5;\nexport function cart(n: number) {\n  return n < LIMIT;\n}\nexport function free(LIMIT: number) {\n  return LIMIT;\n}\n',
      'src/page.ts': PAGE,
      'src/other.ts':
        "import { free } from './cart';\nexport function other() {\n  return free(1);\n}\n",
    },
    {
      'src/cart.ts':
        'const LIMIT = 6;\nexport function cart(n: number) {\n  return n < LIMIT;\n}\nexport function free(LIMIT: number) {\n  return LIMIT;\n}\n',
    },
    ['src/page.ts'],
    ['src/other.ts'],
  ],
  'a type': [
    'Order',
    {
      'src/types.ts': 'export interface Order {\n  id: string;\n}\n',
      'src/cart.ts':
        "import type { Order } from './types';\nexport function cart(o: Order) {\n  return o;\n}\n",
      'src/page.ts': PAGE,
    },
    { 'src/types.ts': 'export interface Order {\n  key: string;\n}\n' },
    ['src/cart.ts', 'src/page.ts'],
  ],
  'a type inside another type': [
    'Order',
    {
      'src/types.ts': 'export interface Order {\n  id: string;\n}\n',
      'src/a.ts': "import type { Order } from './types';\nexport type Orders = Order[];\n",
      'src/b.ts':
        "import type { Order } from './types';\nexport interface Cart {\n  first: Order;\n}\n",
      'src/c.ts':
        "import { type Order } from './types';\nexport class Shop {\n  last?: Order;\n}\n",
      'src/d.ts':
        "import type { Order } from './types';\nexport const none: Order | null = null;\n",
      'src/e.ts': "import type { Order } from './types';\nexport { type Order };\n",
      'src/f.ts': "import type { Order } from './e';\nexport type One = { first: Order };\n",
      'src/other.ts':
        "import type { Order } from './types';\nexport const o = { Order: 'Order' };\n",
    },
    { 'src/types.ts': 'export interface Order {\n  key: string;\n}\n' },
    ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/f.ts'],
    ['src/other.ts'],
  ],
  'a constant in a text with holes, given out under another name': [
    'LIMIT',
    {
      'src/limits.ts': 'const LIMIT = 5;\nexport { LIMIT as MAX };\n',
      'src/cart.ts':
        "import { MAX } from './limits';\nexport function cart() {\n  return `at most ${MAX} items`;\n}\n",
    },
    { 'src/limits.ts': 'const LIMIT = 6;\nexport { LIMIT as MAX };\n' },
    ['src/cart.ts'],
  ],
  'a function that is handed on': [
    'total',
    {
      'src/pay.ts': PAY,
      'src/cart.ts':
        "import { total } from './pay';\nexport function cart(xs: number[]) {\n  return xs.map(total);\n}\n",
      'src/page.ts': PAGE,
      'src/quiet.ts':
        "import { total } from './pay';\nexport function quiet(total: number) {\n  return total;\n}\n",
    },
    { 'src/pay.ts': PAY_2 },
    ['src/cart.ts', 'src/page.ts'],
    ['src/quiet.ts'],
  ],
  'a tag': [
    'Button',
    {
      'src/Button.tsx': 'export default function Button() {\n  return <b />;\n}\n',
      'src/Page.tsx':
        "import Knob from './Button';\nexport function Page() {\n  return <Knob />;\n}\n",
    },
    { 'src/Button.tsx': 'export default function Button() {\n  return <i />;\n}\n' },
    ['src/Page.tsx'],
  ],
  'a call through a path alias': [
    'total',
    {
      'tsconfig.json': TSCONFIG,
      'src/pay.ts': PAY,
      'src/cart.ts':
        "import { total } from '@/pay';\nexport function cart(n: number) {\n  return total(n);\n}\n",
      'src/page.ts': PAGE,
    },
    { 'src/pay.ts': PAY_2 },
    ['src/cart.ts', 'src/page.ts'],
  ],
  'a constant through a path alias and a file that hands it on': [
    'LIMIT',
    {
      'tsconfig.json': TSCONFIG,
      'src/limits.ts': 'export const LIMIT = 5;\n',
      'src/index.ts': "export { LIMIT as MAX } from '@/limits';\n",
      'src/cart.ts':
        "import * as all from '@/index';\nexport function cart(n: number) {\n  return n < all.MAX;\n}\n",
    },
    { 'src/limits.ts': 'export const LIMIT = 6;\n' },
    ['src/cart.ts'],
  ],
  'a constant behind import()': [
    'LIMIT',
    {
      'src/limits.ts': 'export const LIMIT = 5;\n',
      'src/cart.ts':
        "export async function cart(n: number) {\n  const { LIMIT } = await import('./limits');\n  return n < LIMIT;\n}\n",
    },
    { 'src/limits.ts': 'export const LIMIT = 6;\n' },
    ['src/cart.ts'],
  ],
  'a constant behind require()': [
    'LIMIT',
    {
      'src/limits.js': 'const LIMIT = 5;\nmodule.exports = { LIMIT };\n',
      'src/cart.js':
        "const limits = require('./limits');\nexports.cart = (n) => n < limits.LIMIT;\n",
      'src/bill.js':
        "const { LIMIT: most } = require('./limits');\nmodule.exports = { bill: (n) => n < most };\n",
    },
    { 'src/limits.js': 'const LIMIT = 6;\nmodule.exports = { LIMIT };\n' },
    ['src/bill.js', 'src/cart.js'],
    ['src/limits.js'],
  ],
  'a function that goes out inside a named module': [
    'total',
    {
      'src/pay.ts': PAY,
      'src/index.ts': "export * as pay from './pay';\nexport * from './more';\n",
      'src/more.ts': "import * as pay from './pay';\nexport { pay as money };\n",
      'src/cart.ts':
        "import { pay } from './index';\nexport function cart(n: number) {\n  return pay\n    .total(n);\n}\n",
      'src/bill.ts':
        "import * as all from './index';\nexport const bill = [1].map(all.pay.total);\n",
      'src/fee.ts':
        "import { money } from '.';\nconst { total: sum } = money;\nexport const fee = () => sum(1);\n",
      'src/page.ts': PAGE,
      'src/other.ts':
        "import * as all from './index';\nexport const other = (o: { total: number }) => o.total + all.x.total;\n",
    },
    { 'src/pay.ts': PAY_2 },
    ['src/bill.ts', 'src/cart.ts', 'src/fee.ts', 'src/page.ts'],
    ['src/other.ts'],
  ],
  'a function in the default object': [
    'total',
    {
      'src/pay.ts': `${PAY.replace('export ', '')}export default { sum: total };\n`,
      'src/cart.ts': "import pay from './pay';\nexport const cart = () => pay.sum(1);\n",
      'src/page.ts': PAGE,
      'src/other.ts': "import pay from './pay';\nexport const other = () => pay.total(1);\n",
    },
    { 'src/pay.ts': `${PAY_2.replace('export ', '')}export default { sum: total };\n` },
    ['src/cart.ts', 'src/page.ts'],
    ['src/other.ts'],
  ],
  'a module that is loaded in the middle of a value': [
    'total',
    {
      'src/pay.ts': PAY,
      'src/a.js': "exports.a = () => require('./pay').total(1);\n",
      'src/b.ts': "export const b = async () => (await import('./pay')).total(1);\n",
      'src/c.ts': "export const c = () => import('./pay').then((m) => m.total(1));\n",
      'src/d.ts': "export const d = () => import('./pay').then(({ total }) => total(1));\n",
      'src/e.ts': "export type E = ReturnType<typeof import('./pay').total>;\n",
      'src/f.ts': "import * as pay from './pay';\nexport const f = pay['total'](1);\n",
      'src/other.ts':
        "export const other = (o: { total: 1 }) => import('./pay').then((m) => m.x(o.total));\n",
    },
    { 'src/pay.ts': PAY_2 },
    ['src/a.js', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
    ['src/other.ts'],
  ],
  'a value of a Python module': [
    'LIMIT',
    {
      'shop/__init__.py': '',
      'shop/pay.py': 'LIMIT = 5\n',
      'shop/cart.py': 'from shop import pay\n\ndef cart():\n    return pay.LIMIT\n',
      'shop/bill.py': 'import shop.pay\n\ndef bill():\n    return shop.pay.LIMIT\n',
      'shop/page.py': 'from shop.cart import cart\n\ndef page():\n    return cart()\n',
      'shop/other.py': 'from shop.pay import LIMIT\n\ndef other(LIMIT):\n    return LIMIT\n',
    },
    { 'shop/pay.py': 'LIMIT = 6\n' },
    ['shop/bill.py', 'shop/cart.py', 'shop/page.py'],
    ['shop/other.py'],
  ],
  'a constant that Rust reaches by its path': [
    'LIMIT',
    {
      'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n',
      'src/lib.rs':
        'pub mod pay;\npub mod a;\npub mod b;\npub mod other;\npub use pay::LIMIT as MAX;\n',
      'src/pay.rs': 'pub const LIMIT: u32 = 5;\npub fn total() -> u32 {\n    1\n}\n',
      'src/a.rs': 'pub fn a() -> u32 {\n    crate::pay::LIMIT\n}\n',
      'src/b.rs': 'pub fn b() -> u32 {\n    super::pay::LIMIT\n}\n',
      'src/c.rs':
        'mod tests {\n    use super::*;\n    fn c() -> u32 {\n        super::super::pay::LIMIT\n    }\n}\n',
      'src/main.rs': 'fn main() {\n    println!("{}", shop::MAX);\n}\n',
      'src/other.rs':
        '// crate::pay::LIMIT\nuse other::pay;\npub fn other() -> u32 {\n    crate::pay::total() + pay::LIMIT\n}\n',
    },
    { 'src/pay.rs': 'pub const LIMIT: u32 = 6;\npub fn total() -> u32 {\n    1\n}\n' },
    ['src/a.rs', 'src/b.rs', 'src/c.rs', 'src/main.rs'],
    ['src/other.rs'],
  ],
  'a Rust type that is taken apart, or stands in a pair': [
    'Order',
    {
      'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n',
      'src/lib.rs': 'pub mod pay;\npub mod a;\npub mod b;\n',
      'src/pay.rs': 'pub struct Order {\n    pub id: u32,\n}\n',
      'src/a.rs':
        'use crate::pay::Order;\npub fn a() -> u32 {\n    let Order { id } = make();\n    id\n}\n',
      'src/b.rs':
        'use crate::pay::Order;\npub fn b() -> (Order, u32) {\n    let o = Order { id: 1 };\n    (o, 1)\n}\n',
    },
    { 'src/pay.rs': 'pub struct Order {\n    pub id: u64,\n}\n' },
    ['src/a.rs', 'src/b.rs'],
  ],
  'a Go type that a function gives back, and whose methods stand in another file': [
    'Order',
    {
      'go.mod': 'module example.com/shop\n\ngo 1.22\n',
      'pay/order.go': 'package pay\n\ntype Order struct {\n\tID int\n}\n',
      'pay/load.go':
        'package pay\n\nfunc Load(id int) (*Order, error) {\n\to := &Order{ID: id}\n\treturn o, nil\n}\n',
      'pay/print.go': 'package pay\n\nfunc (o *Order) Print() string {\n\treturn ""\n}\n',
      'pay/other.go': 'package pay\n\nfunc Other(Order, b int) int {\n\treturn Order\n}\n',
    },
    { 'pay/order.go': 'package pay\n\ntype Order struct {\n\tID int64\n}\n' },
    ['pay/load.go', 'pay/print.go'],
    ['pay/other.go'],
  ],
  'a Java type of a parameter': [
    'Order',
    {
      'src/main/java/shop/Order.java': 'package shop;\n\npublic class Order {\n  int id;\n}\n',
      'src/main/java/shop/Cart.java':
        'package shop;\n\npublic class Cart {\n  int pay(Order o) {\n    Order other = o;\n    return other.id;\n  }\n}\n',
    },
    {
      'src/main/java/shop/Order.java': 'package shop;\n\npublic class Order {\n  long id;\n}\n',
    },
    ['src/main/java/shop/Cart.java'],
  ],
  'a constant that a Python package gives out': [
    'LIMIT',
    {
      'shop/__init__.py': 'from .pay import LIMIT\n',
      'shop/pay.py': 'LIMIT = 5\n\ndef order():\n    return 1\n',
      'shop/cart.py': 'def cart():\n    return 1\n',
      'a.py': 'from shop import LIMIT\n\ndef a():\n    return LIMIT\n',
      'b.py': 'import shop\n\ndef b():\n    return shop.LIMIT\n',
      'c.py': 'import shop.cart\n\ndef c():\n    return shop.LIMIT\n',
      'd.py': 'import shop\n\ndef d():\n    return shop.pay.LIMIT\n',
      'e.py':
        'from shop.pay import LIMIT\n\ndef e():\n    return dict(\n        LIMIT=LIMIT,\n    )\n',
      'f.py': 'from shop.pay import LIMIT\n\ndef f():\n    return f"up to {LIMIT}"\n',
      'g.py':
        'from shop.pay import LIMIT\n\ndef g(\n    a: Annotated[LIMIT, Is("read as LIMIT")],\n):\n    return a\n',
      'other.py': 'from shop.pay import order\n\ndef other():\n    return order.LIMIT\n',
      'own.py':
        'from shop.pay import LIMIT\n\ndef own():\n    LIMIT = dict(\n        a=1,\n    )\n    return LIMIT\n',
    },
    { 'shop/pay.py': 'LIMIT = 6\n\ndef order():\n    return 1\n' },
    ['a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py', 'g.py'],
    ['other.py', 'own.py'],
  ],
  'a constant of a Go package': [
    'Limit',
    {
      'go.mod': 'module example.com/s\n\ngo 1.22\n',
      'pay/pay.go': 'package pay\n\nconst Limit = 5\n',
      'pay/near.go': 'package pay\n\nfunc Near(n int) bool { return n < Limit }\n',
      'cart/cart.go':
        'package cart\n\nimport "example.com/s/pay"\n\nfunc Cart(n int) bool { return n < pay.Limit }\n',
    },
    { 'pay/pay.go': 'package pay\n\nconst Limit = 6\n' },
    ['cart/cart.go', 'pay/near.go'],
  ],
};

describe.each(Object.entries(CASES))('what uses %s', (_name, [symbol, files, edit, found, not]) => {
  it('is in the list of `graph impact`', async () => {
    repo = new TestRepo(files);
    const snapshot = await repo.snapshot();
    const up = analyzeTransitiveImpact({
      sourceId: REPO_ID,
      snapshot,
      symbols: SymbolIndex.build(snapshot),
      symbol,
    });
    expect(up.affectedFiles).toEqual(expect.arrayContaining(found));
    for (const path of not ?? []) expect(up.affectedFiles).not.toContain(path);
    expect(up.soundness.complete).toBe(false);
  });

  it('is in the blast radius of a review', async () => {
    repo = new TestRepo(files);
    const baseSnapshot = await repo.snapshot();
    repo.write(edit);
    const review = analyzeChangeReview({
      sourceId: REPO_ID,
      baseSnapshot,
      workingTree: repo.edits(baseSnapshot),
    });
    expect(review.blastRadius.impactedFiles).toEqual(expect.arrayContaining(found));
    for (const path of not ?? []) expect(review.blastRadius.impactedFiles).not.toContain(path);
  });
});

it('a review follows the changed declaration, and none of the same name elsewhere', async () => {
  const type = (key: string): string => `export interface Props {\n  ${key}: string;\n}\n`;
  repo = new TestRepo({
    'src/a/types.ts': type('id'),
    'src/a/view.ts':
      "import type { Props } from './types';\nexport function viewA(p: Props) {\n  return p;\n}\n",
    'src/b/types.ts': type('id'),
    'src/b/view.ts':
      "import type { Props } from './types';\nexport function viewB(p: Props) {\n  return p;\n}\n",
  });
  const baseSnapshot = await repo.snapshot();
  repo.write({ 'src/a/types.ts': type('key') });
  const review = analyzeChangeReview({
    sourceId: REPO_ID,
    baseSnapshot,
    workingTree: repo.edits(baseSnapshot),
  });
  expect(review.blastRadius.impactedFiles).toEqual(['src/a/view.ts']);
});

it('a file that everybody loads is asked for all its names without reading its users for each', async () => {
  const names = Array.from({ length: 60 }, (_, i) => `n${i}`);
  const users = Array.from({ length: 300 }, (_, i) => [
    `src/u${i}.ts`,
    `import { n${i % 60} } from './names';\nexport const u${i} = n${i % 60};\n`,
  ]);
  repo = new TestRepo({
    'src/names.ts': names.map((n) => `export const ${n} = 1;\n`).join(''),
    ...Object.fromEntries(users),
  });
  const snapshot = await repo.snapshot();
  const symbols = SymbolIndex.build(snapshot);
  let reads = 0;
  const { affectedFiles } = analyzeTransitiveImpact({
    sourceId: REPO_ID,
    snapshot: {
      ...snapshot,
      read: (path) => {
        reads++;
        return snapshot.read(path);
      },
    },
    symbols,
    path: 'src/names.ts',
  });
  expect(affectedFiles).toHaveLength(300);
  expect(reads).toBeLessThan(300 * 6);
});

const JOB = 'export class Job {\n  restartNow() {\n    return 1;\n  }\n}\n';
/** `near` holds a job of its own making, `far` calls something of that name. */
const JOBS: Files = {
  'src/job/job.ts': JOB,
  'src/near/near.ts':
    "import { Job } from '../job/job';\nexport function near() {\n  const job = new Job();\n  return job.restartNow();\n}\n",
  'src/top/top.ts':
    "import { near } from '../near/near';\nexport function top() {\n  return near();\n}\n",
  'src/far/far.ts': 'export function far(x: any) {\n  return x.restartNow();\n}\n',
  'src/behind/behind.ts':
    "import { far } from '../far/far';\nexport function behind() {\n  return far(1);\n}\n",
};

describe('a place that only a name points to', () => {
  const impactOf = async (files: Files, symbol: string) => {
    repo = new TestRepo(files);
    const snapshot = await repo.snapshot();
    return analyzeTransitiveImpact({
      sourceId: REPO_ID,
      snapshot,
      symbols: SymbolIndex.build(snapshot),
      symbol,
    });
  };

  it('is listed and is not sure, and neither is what stands behind it', async () => {
    const up = await impactOf(JOBS, 'restartNow');
    expect(up.affectedFiles).toEqual([
      'src/behind/behind.ts',
      'src/far/far.ts',
      'src/near/near.ts',
      'src/top/top.ts',
    ]);
    expect(up.sureFiles).toEqual(['src/near/near.ts', 'src/top/top.ts']);
    expect(up.affectedEntrypoints.map((e) => [e.path, e.sure])).toEqual([
      ['src/behind/behind.ts', false],
      ['src/top/top.ts', true],
    ]);
    expect(up.sureEntrypointCount).toBe(1);
  });

  it('is sure when a longer way leads there', async () => {
    const both =
      "import { near } from '../near/near';\nexport function far(x: any) {\n  return x.restartNow() + near();\n}\n";
    const up = await impactOf({ ...JOBS, 'src/far/far.ts': both }, 'restartNow');
    expect(up.sureFiles).toEqual(up.affectedFiles);
  });

  it('is not one in the folder of a Go package', async () => {
    const up = await impactOf(
      {
        'go.mod': 'module example.com/m\n',
        'pay/pay.go': 'package pay\n\nfunc Total() int { return 1 }\n',
        'pay/near.go': 'package pay\n\nfunc Near() int { return Total() }\n',
      },
      'Total',
    );
    expect(up.sureFiles).toEqual(['pay/near.go']);
  });
});
