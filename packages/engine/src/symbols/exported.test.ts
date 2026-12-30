import { describe, expect, it } from 'vitest';
import { scanJs } from './scan-js.ts';

/** The top names of a file: the ones it gives out, and the ones it keeps to itself. */
function names(text: string, path = 'src/a.ts') {
  const pick = (exported: boolean) => [
    ...new Set(
      scanJs(text, path)
        .decls.filter((d) => d.exported === exported && d.kind !== 'param')
        .map((d) => d.name),
    ),
  ];
  return { out: pick(true), kept: pick(false) };
}

const many = Array.from({ length: 700 }, (_, i) => `n${i}`);

describe('a declaration is exported', () => {
  it.each([
    ['as a generator', 'export async function* load() {}', 'load'],
    ['with declare', 'export declare function load(id: string): void;', 'load'],
    ['with declare, as a class', 'export declare abstract class Store {}', 'Store'],
    ['as the default, with abstract', 'export default abstract class Store {}', 'Store'],
    ['by a list above it', 'export { load };\nfunction load() {}', 'load'],
    ['by a list, as the default', 'function load() {}\nexport { load as default };', 'load'],
    ['by a list with types in it', 'interface Order {}\nexport { type Order };', 'Order'],
    ['by a list of types', 'interface Order {}\nexport type { Order };', 'Order'],
    [
      'by a list of 700 names',
      `${many.map((n) => `function ${n}() {}`).join('\n')}\nexport { ${many.join(', ')} };`,
      'n0 n300 n699',
    ],
    ['by its name, with a type', 'const load = 1;\nexport default load satisfies unknown;', 'load'],
    ['by its name with `export =`', 'function load() {}\nexport = load;', 'load'],
    ['with both names of one object', 'function a() {}\nexports = module.exports = a;', 'a'],
    ['as a class that is assigned', 'exports.Store = class Store {};', 'Store'],
    ['under a name in quotes', "function load() {}\nexports['a-b'] = load;", 'load'],
    ['with Object.assign', 'function a() {}\nObject.assign(module.exports, { a });', 'a'],
    ['with more on it', 'function a() {}\nmodule.exports = Object.assign(a, { n: 1 });', 'a'],
    [
      'where a constant keeps the object',
      'function a() {}\nvar b = (module.exports = { a });',
      'a',
    ],
    [
      'under a word of the language',
      'const satisfies = 1;\nmodule.exports = satisfies;',
      'satisfies',
    ],
    ['as a constant with both', 'const a = 1, b = (exports.c = new B()), d = exports.d = 2;', 'd'],
    ['as a constant that is the module', 'const app = module.exports = express();', 'app'],
    ['when it is called type', 'const type = 1;\nexport default type\n', 'type'],
    ['when it is called module', 'const module = 1;\nexport default module;', 'module'],
    ['behind a decorator', 'export @dec class Store {}', 'Store'],
    ['behind decorators', 'export default @a.b({ c: 1 }) @dec class Store {}', 'Store'],
    ['in the default object', 'function load() {}\nexport default { read: load, n: 1 };', 'load'],
    ['in a list', 'function a() {}\nfunction b() {}\nexport default [a, { b }];', 'a b'],
    ['one object deeper', 'function load() {}\nmodule.exports = { a: { load } };', 'load'],
    ['wrapped', 'function Button() {}\nexport default memo(Button);', 'Button'],
    ['wrapped twice', 'function B() {}\nexport default connect(s)(memo<Props>(B));', 'B'],
    ['wrapped by a compiler', 'function a() {}\nexport default (0, kit.memo)(a);', 'a'],
    ['wrapped with a type', 'function a() {}\nexport default (memo(a) as any);', 'a'],
    ['wrapped where it stands', 'export default forwardRef(function Input(p, ref) {});', 'Input'],
    ['in brackets', 'function load() {}\nexport default (load);', 'load'],
    ['second in a list of constants', 'export const a = 1, b = () => 2;', 'a b'],
    ['second, with types', 'export const a: number = 1, b: () => number = () => 2;', 'a b'],
    ['after `as const`', "export const K = ['a'] as const\nexport function load() {}", 'K load'],
  ])('%s', (_form, text, wanted) => {
    expect(names(text).out).toEqual(expect.arrayContaining(wanted.split(' ')));
  });

  it.each([
    ['export default () => 1\nfunction load() {}'],
    ['export default async () => 1\nfunction load() {}'],
    ['export default 5\nfunction load() {}'],
    ['export default [1, 2]\nfunction load() {}'],
    ['export default {\n  a: 1,\n}\nfunction load() {}'],
    ['function load() {}\nfunction read() {}\nexport { read as load };'],
    ["function load() {}\nexport { read as load } from './b';"],
    ['export function outer() { function load() {} }\nexport { load };'],
    ['function load() {}\nexport default load();'],
    ['function load() {}\nexport default load.name;'],
    ['function load() {}\nmodule.exports = { load: 1, read: load() };'],
    ['function load() {}\nexport default { setup() { go(1, load); } };'],
    ['function load() {}\nexport default { [load]: 1 };'],
    ['function load() {}\nexport default (load) => load();'],
    ['function load() {}\nexport default (load): number => load();'],
    ['function load() {}\nexport default go(() => load());'],
    ['function load() {}\nexports.set = function (load) {\n  exports.base = load;\n};'],
    ['function load() {}\nother.exports.load = load;'],
    ['function load() {}\nif (exports.load === load) go();'],
    ['const first = 1, load = 2;'],
    ["const K = ['a'] as const\nfunction load() {}"],
  ])('and one that is not stays so: %s', (text) => {
    const got = names(text);
    expect(got.out).not.toContain('load');
    expect(got.kept).toContain('load');
  });

  it('and `as const` declares nothing', () => {
    expect(
      scanJs("const K = ['a'] as const\nfunction load() {}\n", 'src/a.ts').decls.map((d) => d.name),
    ).toEqual(['K', 'load']);
  });

  it('a list of 700 names from another file is followed whole', () => {
    const [from] = scanJs(`export { ${many.join(', ')} } from './b';`, 'src/a.ts').reexports;
    expect(from?.names?.size).toBe(700);
  });

  it('a function that is only declared is one declaration, with all its forms', () => {
    const text =
      'export declare function load(id: string): void;\nexport declare function load(id: number): void;\ndeclare function read(): string\nexport declare const N: number;\n';
    const decls = scanJs(text, 'src/a.ts').decls.filter((d) => d.kind !== 'param');
    expect(decls.map((d) => `${d.name}:${d.line}-${d.endLine} ${d.exported}`)).toEqual([
      'load:1-1 true',
      'read:3-3 false',
      'N:4-4 true',
    ]);
  });

  it('a broken file takes no longer than a whole one', () => {
    for (const piece of [
      'module.exports={a,',
      'module.exports=a(',
      'export default a({b:',
      'export default [',
      'export {a,',
      'exports.a=a(b,{',
      'export @a(',
      'Object.assign(exports,{',
      'declare function a(',
      'const a=1,b=(',
    ]) {
      const text = piece.repeat(Math.ceil(4_000 / piece.length));
      const start = performance.now();
      scanJs(text, 'src/a.js');
      expect(performance.now() - start, piece).toBeLessThan(200);
    }
  });
});
