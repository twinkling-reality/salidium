import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOrBuildIndexCache } from '../cache/index-cache.ts';
import { type SnapshotLike, SymbolIndex, symbolIndexNotes } from './symbols.ts';

const dir = mkdtempSync(join(tmpdir(), 'partial-index-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function snapshotOf(files: Record<string, string>): SnapshotLike {
  return {
    commit: 'a'.repeat(40),
    manifest: {
      files: Object.entries(files).map(([path, text]) => ({ path, size: text.length })),
    },
    read: (path: string) => (path in files ? { text: files[path] as string } : null),
  } as SnapshotLike;
}

const three = snapshotOf({
  'src/a.ts': 'export function a() {}\n',
  'src/b.ts': "import { a } from './a.js';\nexport const b = () => a();\n",
  'src/c.ts': "import { a } from './a.js';\nexport const c = () => a();\n",
});

describe('an index of names with files missing', () => {
  it('says how many files are missing, and why', () => {
    expect(symbolIndexNotes(SymbolIndex.build(three))).toEqual([]);
    expect(symbolIndexNotes(SymbolIndex.build(three, { maxFiles: 1 }))).toEqual([
      'This repository has more names than Salidium keeps. 2 files are missing in this answer.',
    ]);
    expect(symbolIndexNotes(SymbolIndex.build(three, { deadlineMs: -1 }))).toEqual([
      'Salidium ran out of time while it read the names in this repository. 3 files are missing in this answer.',
    ]);
  });

  it('goes on to say so for uncommitted edits', () => {
    const base = SymbolIndex.build(three, { maxFiles: 1 });
    const edited = base.withWorkingTreeOverlay({
      overrides: { 'src/a.ts': 'export function a() { return 1; }\n' },
      deleted: [],
    });
    expect(edited).not.toBe(base);
    expect(symbolIndexNotes(edited)).toEqual(symbolIndexNotes(base));
  });

  it('is not kept for the next run when the time ran out', () => {
    const run = (cachePath: string, symbolOptions: { deadlineMs?: number; maxFiles?: number }) =>
      loadOrBuildIndexCache({
        sourceId: 's',
        snapshot: three as Parameters<typeof loadOrBuildIndexCache>[0]['snapshot'],
        cachePath: join(dir, cachePath),
        symbolOptions,
      });
    expect(run('time.slix', { deadlineMs: -1 }).saved).toBe(false);
    const next = run('time.slix', {});
    expect(next.cacheHit).toBe(false);
    expect(next.symbols.stats.partial).toBe(false);

    // Too many names is the same every time. It is kept, and says so from the store as well.
    expect(run('size.slix', { maxFiles: 1 }).saved).toBe(true);
    const again = run('size.slix', { maxFiles: 1 });
    expect(again.cacheHit).toBe(true);
    expect(symbolIndexNotes(again.symbols)).toHaveLength(1);
  });
});

it('takes one uncommitted edit on top of very many declarations', () => {
  const many = Array.from({ length: 130_000 }, (_, i) => `function f${i}(){}`).join('\n');
  const files: Record<string, string> = {};
  const lines = many.split('\n');
  for (let i = 0; i < lines.length; i += 10_000)
    files[`src/m${i}.ts`] = `${lines.slice(i, i + 10_000).join('\n')}\n`;
  const base = SymbolIndex.build(snapshotOf(files), { deadlineMs: 120_000 });
  expect(base.decls.length).toBe(130_000);
  const edited = base.withWorkingTreeOverlay({
    overrides: { 'src/new.ts': 'export function one() {}\n' },
    deleted: [],
  });
  expect(edited.defs('one')).toHaveLength(1);
}, 120_000);

it('knows from the store which names a file exports again', () => {
  const snapshot = snapshotOf({
    'src/price.ts': 'export function price() {}\n',
    'src/index.ts': "export { price as cost } from './price.ts';\n",
    'src/total.ts': "import { cost } from './index.ts';\nexport const total = () => cost();\n",
  }) as Parameters<typeof loadOrBuildIndexCache>[0]['snapshot'];
  const load = () =>
    loadOrBuildIndexCache({ sourceId: 's', snapshot, cachePath: join(dir, 'again.slix') });
  expect(load().saved).toBe(true);
  const { symbols, cacheHit } = load();
  expect(cacheHit).toBe(true);
  const edited = symbols.withWorkingTreeOverlay({
    overrides: { 'src/price.ts': 'export function price() {\n  return 2;\n}\n' },
    deleted: [],
  });
  const [price] = edited.declsInFile('src/price.ts');
  const { resolved } = edited.callers(price?.id as number);
  expect(resolved.map((site) => site.path)).toEqual(['src/total.ts']);
});
