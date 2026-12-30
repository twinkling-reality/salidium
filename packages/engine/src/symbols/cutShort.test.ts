/** An index of names that stopped early says which files it did not finish. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrBuildIndexCache } from '../cache/index-cache.ts';
import { cutShort, type SnapshotLike, SymbolIndex, symbolIndexNotes } from './symbols.ts';

const dir = mkdtempSync(join(tmpdir(), 'cut-short-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
});

const FILES: Record<string, string> = {
  'src/a.ts': 'export function a() {}\n',
  'src/b.ts': "import { a } from './a.js';\nexport const b = () => a();\n",
  'src/c.ts': "import { a } from './a.js';\nexport const c = () => a();\n",
  'src/other.ts': 'function own() {}\nown();\n',
};

function snapshotOf(files: Record<string, string>, read = (_: string): void => {}): SnapshotLike {
  return {
    commit: 'a'.repeat(40),
    manifest: {
      files: Object.entries(files).map(([path, text]) => ({ path, size: text.length })),
    },
    read: (path: string) => {
      read(path);
      return path in files ? { text: files[path] as string } : null;
    },
  } as SnapshotLike;
}

const EDIT = {
  overrides: {
    'src/a.ts': 'export function a() {\n  return help();\n}\nfunction help() {}\n',
    'src/new.ts': "import { a } from './a.js';\na();\n",
  },
  deleted: [],
};
const paths = (index: SymbolIndex) => cutShort(index).map(({ path }) => path);
const TIME = expect.stringMatching(/^the time ran out/);

/** The clock moves by one with each look at it. */
function countedClock(): void {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now++);
}

describe('edits on top of an index', () => {
  it('are whole when there was time', () => {
    const edited = SymbolIndex.build(snapshotOf(FILES)).withWorkingTreeOverlay(EDIT);
    expect(cutShort(edited)).toEqual([]);
    expect(edited.stats.partial).toBe(false);
  });

  it('name the changed files and the users that were not followed, also when no time was left at all', () => {
    const base = SymbolIndex.build(snapshotOf(FILES));
    const edited = base.withWorkingTreeOverlay(EDIT, { deadlineMs: -1 });
    expect(cutShort(edited)).toEqual(
      ['src/a.ts', 'src/new.ts', 'src/b.ts', 'src/c.ts'].map((path) => ({ path, reason: TIME })),
    );
    expect(edited.stats).toMatchObject({ partial: true, outOfTime: true });
    expect(symbolIndexNotes(edited)).toEqual([
      'Salidium ran out of time while it read the names in this repository. Some calls are missing in this answer.',
    ]);
    expect(cutShort(base)).toEqual([]);
  });

  it('name only the files after the point where the time ended', () => {
    const base = SymbolIndex.build(snapshotOf(FILES));
    const cutAt = (deadlineMs: number): (string | null)[] => {
      countedClock();
      return paths(base.withWorkingTreeOverlay(EDIT, { deadlineMs }));
    };
    const lists = Array.from({ length: 12 }, (_, i) => cutAt(i));
    // More time never leaves more files, and at some point only some of them are left.
    for (const [i, list] of lists.entries())
      if (i > 0) expect(lists[i - 1]).toEqual(expect.arrayContaining(list));
    expect(lists[0]).toHaveLength(4);
    expect(lists.at(-1)).toEqual([]);
    expect(lists.some((list) => list.length > 0 && list.length < 4)).toBe(true);
    expect(lists.find((list) => list.length === 1)).toEqual(['src/c.ts']);
  });

  it('name a file that is too long, or read only in part', () => {
    const base = SymbolIndex.build(snapshotOf(FILES));
    const long = {
      ...EDIT.overrides,
      'src/a.ts': `export const a = '${'x'.repeat(1_000_001)}';\n`,
    };
    const edited = base.withWorkingTreeOverlay({ overrides: long, deleted: [] });
    expect(cutShort(edited)).toEqual([
      { path: 'src/a.ts', reason: expect.stringMatching(/^left out/) },
    ]);
    expect(edited.stats.partial).toBe(true);
    expect(cutShort(base.withWorkingTreeOverlay(EDIT, { maxTokensPerFile: 8 }))).toContainEqual({
      path: 'src/a.ts',
      reason: expect.stringMatching(/^too long/),
    });
  });

  it('do not hide that files of the commit are missing', () => {
    const base = SymbolIndex.build(snapshotOf(FILES), { maxFiles: 1 });
    const missing = { path: null, reason: expect.stringMatching(/^3 files .* missing/) };
    expect(cutShort(base)).toEqual([missing]);
    expect(cutShort(base.withWorkingTreeOverlay(EDIT))).toEqual([missing]);
    expect(cutShort(base.withWorkingTreeOverlay(EDIT, { deadlineMs: -1 }))).toContainEqual(missing);
  });
});

describe('the index of a commit', () => {
  it('is not called whole, and not kept, when the time ended while its last file was read', () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const slow = snapshotOf(FILES, (path) => {
      if (path === 'src/other.ts') now = 1_000_000;
    });
    const { symbols, saved } = loadOrBuildIndexCache({
      sourceId: 's',
      snapshot: slow as Parameters<typeof loadOrBuildIndexCache>[0]['snapshot'],
      cachePath: join(dir, 'cut.slix'),
    });
    expect(symbols.stats).toMatchObject({ files: 4, partial: true, outOfTime: true });
    expect(saved).toBe(false);
    expect(cutShort(symbols)).toEqual([
      { path: null, reason: expect.stringMatching(/^not every call/) },
    ]);
  });

  it('gives the time it was given to the build that a comparison falls back to', () => {
    const build = vi.spyOn(SymbolIndex, 'build');
    const base = SymbolIndex.build(snapshotOf(FILES), { maxFiles: 1 });
    base.withSnapshotDiff(snapshotOf(FILES), snapshotOf({}), { deadlineMs: 77 });
    expect(build).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ deadlineMs: 77 }),
    );
  });
});
