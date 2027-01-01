import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { buildComparisonView } from './reference.ts';

const home = mkdtempSync(join(tmpdir(), 'comparison-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

/** A project of eight files. Each offers one way in and one type to build on. */
async function project(name: string, sign: string) {
  const folder = join(home, name);
  mkdirSync(join(folder, 'src'), { recursive: true });
  for (let n = 0; n < 8; n += 1)
    writeFileSync(
      join(folder, 'src', `${name}${n}.ts`),
      `export interface ${name}Type${n} {\n  id: string;\n}\napp.get('/${name}/${n}', () => ${n});\n`,
    );
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', folder, '-c', 'user.name=a', '-c', 'user.email=a@b.c', ...args]);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  const { dir } = await buildSnapshot({
    repoRoot: folder,
    snapshotsRoot: join(home, 'snapshots'),
    repoId: sign.repeat(16),
  });
  return { sourceId: sign.repeat(16), label: name, snapshot: openSnapshot(dir) };
}

let projects: { sourceId: string; label: string; snapshot: OpenSnapshot }[];
beforeAll(async () => {
  projects = [await project('shop', 'a'), await project('bank', 'b')];
});

function compare(maxFiles?: number) {
  const [active, reference] = projects.map((one) => ({
    ...one,
    symbols: SymbolIndex.build(one.snapshot, { maxFiles }),
  }));
  if (!active || !reference) throw new Error('no project');
  const outcome = buildComparisonView({ active, reference });
  if (!outcome.ok) throw new Error(outcome.reason);
  return Object.fromEntries(
    outcome.view.entries.map(({ topic, active }) => [topic, active.summary]),
  );
}

describe('a count in a comparison', () => {
  it('is given as it is when everything was counted', () => {
    const said = compare();
    expect(said['Ways In And Out']).toBe('Places where data comes in or goes out: 8');
    expect(said['Extension Points']).toMatch(/^8 types on which/);
  });

  it('is a lower limit when the time was over before the end', () => {
    // Each look at the clock takes 120 ms, and the count has 1.5 s.
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 120;
      return now;
    });
    expect(compare()['Ways In And Out']).toMatch(
      /^Places where data comes in or goes out: at least [1-7]$/,
    );
  });

  it('is a lower limit when not every file was read', () => {
    expect(compare(3)['Extension Points']).toMatch(/^At least 3 types on which/);
  });
});
