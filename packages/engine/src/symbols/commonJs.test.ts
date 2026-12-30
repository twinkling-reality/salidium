import { afterEach, describe, expect, it } from 'vitest';
import { type Files, TestRepo } from '../__fixtures__/testRepo.ts';
import { SymbolIndex } from './symbols.ts';

let repo: TestRepo | null = null;
afterEach(() => repo?.remove());

/** The callers of `name` in `src/pay.js`, as `file:line`. */
async function callersOf(name: string, files: Files): Promise<string[]> {
  repo = new TestRepo(files);
  const index = SymbolIndex.build(await repo.snapshot());
  const d = index.exportedFrom('src/pay.js', name);
  if (!d) throw new Error(`${name} is not exported`);
  return index.callers(d.id).resolved.map((c) => `${c.path}:${c.line}`);
}

describe('a CommonJS file finds what it calls in another one', () => {
  const PAY = 'function total() {}\nexports.total = total;\n';

  it('through the whole module, some names and one name', async () => {
    const found = await callersOf('total', {
      'src/pay.js': PAY,
      'src/a.js': "const pay = require('./pay');\npay.total();\n",
      'src/b.js': "const { total } = require('./pay');\ntotal();\n",
      'src/c.js': "const sum = require('./pay').total;\nsum();\n",
      'src/d.mjs':
        "export async function run() {\n  const { total } = await import('./pay.js');\n  total();\n}\n",
    });
    expect(found.sort()).toEqual(['src/a.js:2', 'src/b.js:2', 'src/c.js:2', 'src/d.mjs:3']);
  });

  it('when the module is one function', async () => {
    const found = await callersOf('default', {
      'src/pay.js': 'module.exports = function total() {};\n',
      'src/a.js': "const total = require('./pay');\ntotal();\n",
    });
    expect(found).toEqual(['src/a.js:2']);
  });

  it('when the module is one class', async () => {
    repo = new TestRepo({
      'src/pay.js': 'class Pay {\n  static make() {}\n}\nmodule.exports = Pay;\n',
      'src/other.js': 'class Other {\n  static make() {}\n}\nmodule.exports = Other;\n',
      'src/a.js': "const Pay = require('./pay');\nPay.make();\nnew Pay();\n",
    });
    const index = SymbolIndex.build(await repo.snapshot());
    const pay = index.decls.filter((d) => d.qualified === 'Pay.make' || d.qualified === 'Pay');
    expect(pay.map((d) => index.callers(d.id).resolved.map((c) => c.line))).toEqual([[3], [2]]);
  });

  it('and a call of an object that the module made is still found by its name', async () => {
    repo = new TestRepo({
      'src/pay.js': 'class Pay {\n  charge() {}\n}\nmodule.exports = new Pay();\n',
      'src/a.js': "const pay = require('./pay');\npay.charge();\n",
    });
    const index = SymbolIndex.build(await repo.snapshot());
    const charge = index.decls.find((d) => d.qualified === 'Pay.charge');
    expect(index.callers(charge?.id ?? -1).resolved.map((c) => c.line)).toEqual([2]);
  });
});
