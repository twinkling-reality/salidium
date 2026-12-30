import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { loadPreciseRuntime } from '../index.ts';
import type { PreciseIndex } from '../precise/index.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeTransitiveImpact } from './impact.ts';
import { buildUnderstandingGraph, graphTrace } from './understanding.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

async function open(files: Files) {
  repo?.remove();
  repo = new TestRepo(files);
  const snapshot = await repo.snapshot();
  return { snapshot, symbols: SymbolIndex.build(snapshot, { sourceId: REPO_ID }) };
}

describe('what a change to a file reaches', () => {
  const reach = async (files: Files, path: string): Promise<string[]> => {
    const { snapshot, symbols } = await open(files);
    return analyzeTransitiveImpact({ sourceId: REPO_ID, snapshot, symbols, path }).affectedFiles;
  };
  const LOAD = 'function load(x) {\n  return x;\n}\n';
  const SAVE = 'function save(x) {\n  return x;\n}\n';
  it.each([
    ['an object with a name', 'const api = { load, save };\nmodule.exports = api;'],
    ['a property of another export', 'module.exports = save;\nsave.load = load;'],
    ['a function made from it', 'exports.save = save;\nexports.load = load.bind(null, 1);'],
    ['a choice', 'module.exports = { save, load: x ?? load };'],
    [
      'defineProperty',
      "exports.save = save;\nObject.defineProperty(exports, 'load', { get: () => load });",
    ],
    [
      'a function that runs later',
      'exports.save = save;\nfunction init() {\n  exports.load = load;\n}',
    ],
  ])('is found for what goes out by way of %s', async (_way, out) => {
    const a = `${LOAD}${SAVE}${out}\n`;
    for (const taken of [
      "const { load } = require('./a');\nfunction run() {\n  return load(1);\n}\n",
      "const a = require('./a');\nfunction run() {\n  return a.load(1);\n}\n",
    ])
      expect(await reach({ 'src/a.js': a, 'src/b.js': taken }, 'src/a.js')).toContain('src/b.js');
  });

  it('is found for a component that goes out wrapped, beside a helper that goes out as it is', async () => {
    const got = await reach(
      {
        'src/store.ts': `${LOAD.replace('load', 'store')}${SAVE}export default memo(store);\nexport { save };\n`,
        'src/a.ts':
          "import store from './store';\nexport function useStore() {\n  return store('1');\n}\n",
        'src/b.ts':
          "import { save } from './store';\nexport function useSave() {\n  return save('1');\n}\n",
      },
      'src/store.ts',
    );
    expect(got).toEqual(expect.arrayContaining(['src/a.ts', 'src/b.ts']));
  });

  it('is not said of a helper that the file keeps to itself', async () => {
    const { snapshot, symbols } = await open({
      'src/a.js': `${SAVE}${LOAD.replace('return x', 'return save(x)')}module.exports = { load };\n`,
      'src/b.js':
        "const { load } = require('./a');\nfunction save() {}\nfunction run() {\n  save();\n  return load(1);\n}\n",
      'src/c.js': 'function save() {}\nfunction other() {\n  save();\n}\n',
    });
    const { affectedFiles } = analyzeTransitiveImpact({
      sourceId: REPO_ID,
      snapshot,
      symbols,
      path: 'src/a.js',
    });
    expect(affectedFiles).toContain('src/b.js');
    expect(affectedFiles).not.toContain('src/c.js');
  });
});

describe('the way through the calls of a function', () => {
  const KIT =
    'export function load(id: string): string {\n  return id;\n}\nexport function wipe(id: string): string {\n  return id;\n}\nexport function log(id: string): void {}\n';
  const CASES: [what: string, body: string, symbol: string, way: string[]][] = [
    [
      'goes on where a result is kept in a constant',
      'export function total(id: string): number {\n  const order = load(id);\n  return order.length;\n}',
      'total',
      ['total', 'load'],
    ],
    [
      'and through a function that is given to a call there',
      'export function total(ids: string[]): string[] {\n  const out = ids.map((id) => load(id));\n  return out;\n}',
      'total',
      ['total', 'load'],
    ],
    [
      'not into a function inside that is never called',
      'export function total(id: string): string {\n  function unused(): string {\n    return wipe(id);\n  }\n  void unused;\n  return load(id);\n}',
      'total',
      ['total', 'load'],
    ],
    [
      'by way of a function inside that is called',
      'export function total(id: string): string {\n  function inner(): string {\n    return load(id);\n  }\n  return inner();\n}',
      'total',
      ['total', 'load'],
    ],
    [
      'not into a function that is kept for later',
      'export function total(id: string): () => string {\n  const later = (): string => wipe(id);\n  log(id);\n  return later;\n}',
      'total',
      ['total', 'log'],
    ],
    [
      'not from a class into its methods',
      'export class Store {\n  destroy(id: string): string {\n    return wipe(id);\n  }\n}\nexport function make(): Store {\n  return new Store();\n}',
      'make',
      ['make', 'Store'],
    ],
  ];
  for (const withCompiler of [true, false])
    it.each(CASES)(
      `${withCompiler ? 'compiler' : 'names'}: %s`,
      async (_what, body, symbol, way) => {
        const { snapshot, symbols } = await open({
          'package.json': '{"name":"shop"}',
          'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"nodenext"}}',
          'src/kit.ts': KIT,
          'src/total.ts': `import { load, log, wipe } from './kit.ts';\n${body}\n`,
        });
        let precise: PreciseIndex | null = null;
        if (withCompiler) {
          const runtime = await loadPreciseRuntime();
          const loaded = await runtime.loadOrBuildPrecise(
            snapshot,
            { timeoutMs: 30_000 },
            { repoKey: REPO_ID },
          );
          precise = loaded.index;
          expect(precise).not.toBeNull();
        }
        const graph = buildUnderstandingGraph({ sourceId: REPO_ID, snapshot, symbols, precise });
        expect(graphTrace(graph, { symbol }).hops.map((h) => h.symbolName)).toEqual(way);
      },
    );
});

describe('what a trace says of the ways it does not show', () => {
  const trace = async (files: Files, query: Parameters<typeof graphTrace>[1]) => {
    const { snapshot, symbols } = await open(files);
    return graphTrace(buildUnderstandingGraph({ sourceId: REPO_ID, snapshot, symbols }), query);
  };
  const names = Array.from({ length: 9 }, (_, i) => `step${i}`);
  const fn = (name: string, body = '1') => `export function ${name}() {\n  return ${body};\n}\n`;
  const MANY: Files = {
    'src/steps.ts': names.map((n) => fn(n)).join(''),
    'src/run.ts': `import { ${names.join(', ')} } from './steps.ts';\n${fn('run', [...names, ...names, 'step0'].map((n) => `${n}()`).join(' + '))}`,
  };

  it('counts each function once, however often it is called, and what it does not name', async () => {
    const { branches } = await trace(MANY, { symbol: 'run' });
    expect(branches[0]?.label).toBe('run branches to 9 resolved targets');
    const labels = branches[0]?.alternatives.map((a) => a.label);
    expect(labels).toEqual(names.slice(0, 6).map((n) => `function ${n}`));
    expect(branches[0]?.notNamed).toBe(3);
  });

  it('has nothing to say of a way that has no other beside it', async () => {
    const files = {
      'src/one.ts': fn('one'),
      'src/run.ts': `import { one } from './one.ts';\n${fn('run', 'one() + one()')}`,
    };
    expect(await trace(files, { symbol: 'run' })).toMatchObject({ branches: [], notes: [] });
  });

  const SAME: Files = Object.fromEntries(
    ['a', 'b', 'c', 'd', 'e'].map((n) => [`src/${n}.ts`, fn('run', `'${n}'`)]),
  );
  it('says which of several declarations it starts from, and where the others are', async () => {
    const { hops, notes } = await trace(SAME, { symbol: 'run' });
    expect(hops[0]?.loc.path).toBe('src/a.ts');
    expect(notes).toEqual([
      'run is declared in 5 places. This starts from src/a.ts:1, not from src/b.ts:1, src/c.ts:1, src/d.ts:1 and 1 more. Name the file, and the line if need be, to start from another one.',
    ]);
  });

  it('says so of several in the file that was named, and leaves the other files out', async () => {
    const two =
      'class A:\n    def run(self):\n        pass\n\n\nclass B:\n    def run(self):\n        pass\n';
    const files = { 'src/two.py': two, 'src/other.py': two };
    const { hops, notes } = await trace(files, { symbol: 'run', path: 'src/two.py', line: 2 });
    expect(hops[0]?.loc).toMatchObject({ path: 'src/two.py', startLine: 2 });
    expect(notes).toEqual([
      'run is declared in 2 places. This starts from src/two.py:2, not from src/two.py:7. Name the file, and the line if need be, to start from another one.',
    ]);
  });

  it('does not say so when the file was named, or when the other one is in a test', async () => {
    expect((await trace(SAME, { symbol: 'run', path: 'src/b.ts', line: 1 })).notes).toEqual([]);
    const files = { 'src/a.ts': fn('run'), 'test/a.test.ts': fn('run') };
    expect((await trace(files, { symbol: 'run' })).notes).toEqual([]);
  });
});

it('a trace from a file or a line starts at the function there, not at its parameter', async () => {
  const { snapshot, symbols } = await open({
    'src/a.ts': 'export function total(n: number) {\n  return n;\n}\n',
    'src/b.ts':
      "import { total } from './a';\nexport function twice(n: number) {\n  return total(n) * 2;\n}\n",
  });
  const graph = buildUnderstandingGraph({ sourceId: REPO_ID, snapshot, symbols });
  for (const line of [undefined, 2, 3])
    expect(
      graphTrace(graph, { path: 'src/b.ts', ...(line === undefined ? {} : { line }) }).hops.map(
        (h) => h.symbolName,
      ),
    ).toEqual(['twice', 'total']);
});
