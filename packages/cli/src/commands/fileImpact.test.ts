import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allowRepository, DaemonProjectMapService } from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { computeFileImpactSync } from './mcp.ts';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A real repository with a real map of its commit, asked the way an agent asks. */
async function project(files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-impact-')));
  made.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  write(root, files);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: base,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-q');
  const commit = async () => {
    git('add', '-A');
    git('commit', '-qm', 'files');
  };
  await commit();
  allowRepository(home, root, join(root, '.git'));
  const built = await new DaemonProjectMapService({ home }).getMap(root, git('rev-parse', 'HEAD'));
  if (!built.ok) throw new Error(built.refusal.message);
  const impact = (path: string) => {
    const report = computeFileImpactSync(home, { files: [path], cwd: root }).files[0];
    if (!report) throw new Error('no report');
    return report;
  };
  return { root, impact, commit };
}

describe('file impact', () => {
  it('names the users and the tests of a Python module imported by name', async () => {
    const { impact } = await project({
      'shop/__init__.py': '',
      'shop/prices.py': 'def total(): ...\n',
      'shop/cart.py': 'from shop import prices\n',
      'tests/test_cart.py': 'from shop import cart\n',
      'tests/test_prices.py': 'from shop import prices\n',
    });
    const prices = impact('shop/prices.py');
    expect(prices.dependents?.map((d) => d.path)).toEqual(['shop/cart.py']);
    expect(prices.relatedTests?.map((t) => [t.path, t.distance])).toEqual([
      ['tests/test_prices.py', 1],
      ['tests/test_cart.py', 2],
    ]);
    expect(prices).toMatchObject({ answer: 'complete', missing: [] });
  });

  it('says none only when every import of that language led somewhere', async () => {
    const { impact, root } = await project({
      'shop/__init__.py': '',
      'shop/prices.py': '',
      'shop/cart.py': '',
      'web/page.ts': "import './gone';\n",
    });
    expect(impact('shop/prices.py')).toMatchObject({
      answer: 'complete',
      dependents: [],
      relatedTests: [],
    });

    // An unsaved change that leaves an import open takes the certainty away again.
    write(root, { 'shop/cart.py': 'import shop.lost\n' });
    const open = impact('shop/prices.py');
    expect(open).toMatchObject({ answer: 'incomplete', dependents: null, relatedTests: null });
    expect(open.missing).toEqual([
      '1 import leads to no file of the repository that could be named.',
    ]);

    // And the file it was missing gives it back.
    write(root, { 'shop/lost.py': '' });
    expect(impact('shop/prices.py')).toMatchObject({ answer: 'complete', dependents: [] });
  });

  it('never says none for a language whose links are not read', async () => {
    const { impact } = await project({ 'src/lib.rs': 'mod a;\n', 'src/a.rs': '' });
    expect(impact('src/a.rs')).toMatchObject({
      answer: 'incomplete',
      missing: ['Links between rust files are not read.'],
      dependents: null,
      relatedTests: null,
    });
  });

  it('says so when the map is of another commit than the one checked out', async () => {
    const { impact, root, commit } = await project({ 'a.ts': 'export const a = 1;\n' });
    write(root, { 'b.ts': "import { a } from './a';\n" });
    await commit();
    const report = impact('a.ts');
    expect(report.answer).toBe('incomplete');
    expect(report.missing[0]).toMatch(/^The map is of commit [0-9a-f]{12}, which is not the one/);
  });
});
