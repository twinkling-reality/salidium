/** An edited repository gives the answers that it gives when the edits are committed. */
import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeRepoDiagnostics } from '../diagnostics/repo-diagnostics.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeTransitiveImpact } from './impact.ts';

let repo: TestRepo | undefined;
afterEach(() => repo?.remove());

interface State {
  snapshot: OpenSnapshot;
  symbols: SymbolIndex;
}

/** The same edits, on disk only and committed. */
async function bothWays(
  files: Files,
  edits: Files,
): Promise<Record<'edited' | 'committed', State>> {
  repo = new TestRepo(files);
  const base = await repo.snapshot();
  repo.write(edits);
  const overlay = repo.edits(base);
  const edited = {
    snapshot: overlay.wrapSnapshot(base),
    symbols: SymbolIndex.build(base).withWorkingTreeOverlay(overlay),
  };
  repo.commit({});
  const snapshot = await repo.snapshot();
  return { edited, committed: { snapshot, symbols: SymbolIndex.build(snapshot) } };
}

it('does not list what was deleted or moved within a file', async () => {
  const store = 'export interface Store {\n  a: number;\n}\n';
  const { edited, committed } = await bothWays(
    {
      'src/a.ts': `const x = 1;\nconst y = 2;\n${store}export interface Gone {\n  b: number;\n}\n`,
    },
    { 'src/a.ts': store },
  );
  const points = (state: State) =>
    analyzeRepoDiagnostics({ sourceId: REPO_ID, ...state })
      .findings.filter((f) => f.category === 'extension-point')
      .map((f) => `${f.title}:${f.locs[0]?.startLine}`);
  expect(points(committed)).toEqual(['interface Store:1']);
  expect(points(edited)).toEqual(points(committed));
});

it('follows no import that was taken out', async () => {
  const { edited, committed } = await bothWays(
    {
      'shop/__init__.py': '',
      'shop/pay.py': 'def total():\n    return 1\n',
      'shop/a.py': 'from shop.pay import total\n\n\ndef a():\n    return total()\n',
    },
    { 'shop/a.py': 'def a():\n    return 2\n' },
  );
  const affected = (state: State) =>
    analyzeTransitiveImpact({ sourceId: REPO_ID, ...state, path: 'shop/pay.py' }).affectedFiles;
  expect(affected(committed)).toEqual([]);
  expect(affected(edited)).toEqual([]);
});

describe('a Go struct that satisfies an interface with the methods of an embedded one', () => {
  const BASE =
    'package store\n\ntype Base struct{}\n\nfunc (b *Base) Put(id string) {}\n\nfunc (b *Base) Drop() {}\n';
  const DISK =
    'package store\n\ntype Disk struct {\n\tBase\n}\n\nfunc (d *Disk) Get(id string) string { return id }\n';
  const FILES: Files = {
    'go.mod': 'module example.com/shop\n',
    'store/base.go': BASE,
    'store/disk.go': DISK,
    'store/store.go':
      'package store\n\ntype Store interface {\n\tGet(id string) string\n\tPut(id string)\n}\n',
    'store/load.go': 'package store\n\nfunc Load(s Store) string { return s.Get("a") }\n',
  };
  it.each<[string, Files, string[]]>([
    [
      'is edited',
      { 'store/disk.go': DISK.replace('return id', 'return id + id') },
      ['store/load.go'],
    ],
    [
      'stays as it is',
      { 'store/load.go': `${FILES['store/load.go']}\n// edited\n` },
      ['store/load.go'],
    ],
    ['loses a method of the other', { 'store/base.go': BASE.replace('Put', 'Set') }, []],
    ['loses the other', { 'store/base.go': null }, []],
  ])('is called through it when it %s', async (_name, edits, users) => {
    const { edited, committed } = await bothWays(FILES, edits);
    const affected = (state: State) =>
      analyzeTransitiveImpact({ sourceId: REPO_ID, ...state, symbol: 'Disk.Get' }).affectedFiles;
    expect(affected(committed)).toEqual(users);
    expect(affected(edited)).toEqual(users);
  });
});
