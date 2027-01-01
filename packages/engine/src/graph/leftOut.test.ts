import { afterAll, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { buildUnderstandingGraph, graphOverview, type LeftOut } from './understanding.ts';

const roots: TestRepo[] = [];
afterAll(() => {
  for (const repo of roots) repo.remove();
});
const repo = (files: Files): TestRepo => {
  const made = new TestRepo(files);
  roots.push(made);
  return made;
};
const overviewOf = (snapshot: OpenSnapshot, prefixes?: string[]) =>
  graphOverview(
    buildUnderstandingGraph({
      sourceId: REPO_ID,
      snapshot,
      symbols: SymbolIndex.build(snapshot),
      ...(prefixes ? { prefixes } : {}),
    }),
  );
const leftOut = (...of: Parameters<typeof overviewOf>): LeftOut | undefined =>
  overviewOf(...of).leftOut;

const CODE = { 'src/core/a.ts': 'export const a = 1;\n', 'src/ui/b.ts': 'export const b = 1;\n' };
const BIG = `export const big = 1;\n// ${'x'.repeat(1_100_000)}\n`;

describe('the overview', () => {
  it('names the files that are in none of its numbers', async () => {
    const snapshot = await repo({
      ...CODE,
      'src/core/big.ts': BIG,
      'src/secrets/hidden-name.ts': 'export const c = 1;\n',
      'logo.png': '\0\0',
      '.env': 'A=1\n',
    }).snapshot();
    const said = leftOut(snapshot);
    expect(said).toEqual({
      codeFiles: 2,
      otherFiles: 2,
      text: 'Not read, and in none of these numbers: 2 files that may hold code (1 private file, src/core/big.ts (too large)) and 2 other files, such as pictures and settings.',
    });
  });

  it('writes a name that would steer the terminal the way git does', async () => {
    const said = leftOut(
      await repo({ ...CODE, 'src/a\u001b[2J\r.ts': 'export const c = 1;\n' }).snapshot(),
    );
    expect(said?.text).toContain('"src/a\\033[2J\\015.ts" (not read)');
  });

  it('says nothing when everything was read', async () => {
    expect(leftOut(await repo(CODE).snapshot())).toBeUndefined();
  });

  it('counts the parts that it does not give, and none when it gives all', async () => {
    const parts = Array.from({ length: 30 }, (_, at) => `packages/p${at}/src/a.ts`);
    const snapshot = await repo(
      Object.fromEntries(parts.map((path) => [path, 'export const a = 1;\n'])),
    ).snapshot();
    const given = overviewOf(snapshot);
    expect(given.subsystems.length + (given.moreSubsystems ?? 0)).toBe(30);
    expect(given.moreSubsystems).toBeGreaterThan(0);
    expect(overviewOf(await repo(CODE).snapshot()).moreSubsystems).toBeUndefined();
  });

  it('names no file outside the folders that were asked for', async () => {
    const snapshot = await repo({ ...CODE, 'src/core/big.ts': BIG }).snapshot();
    expect(leftOut(snapshot, ['src/ui'])).toBeUndefined();
    expect(leftOut(snapshot, ['src/core'])?.codeFiles).toBe(1);
  });

  it('counts an edit that is not committed and was not read', async () => {
    const made = repo(CODE);
    const base = await made.snapshot();
    made.write({ 'src/core/big.ts': BIG });
    const snapshot = made.edits(base).wrapSnapshot(base);
    expect(leftOut(snapshot)?.text).toContain('1 file that may hold code (src/core/big.ts (');
  });
});
