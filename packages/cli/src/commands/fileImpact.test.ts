import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInitialState } from '@salidium/core';
import { examplePages } from '@salidium/core/testing/examplePages';
import { allowRepository, DaemonProjectMapService } from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateSessionDrift, resolveLocalSessionUnderstanding } from './checkSession.ts';
import { checkText } from './checkText.ts';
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
  return { home, root, impact, commit };
}

const NONE_FOUND =
  'No file and no test that imports it was found, which does not prove that there is none.';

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

  it('never says none, and names every reason it knows', async () => {
    const { impact, root } = await project({
      'shop/__init__.py': '',
      'shop/prices.py': '',
      'shop/cart.py': '',
      'web/page.ts': "import './gone';\n",
    });
    expect(impact('shop/prices.py')).toMatchObject({
      answer: 'incomplete',
      missing: [NONE_FOUND],
      dependents: null,
      relatedTests: null,
    });

    // An unsaved change that leaves an import open takes the certainty away again.
    write(root, { 'shop/cart.py': 'import shop.lost\n' });
    const open = impact('shop/prices.py');
    expect(open).toMatchObject({ answer: 'incomplete', dependents: null, relatedTests: null });
    expect(open.missing).toEqual([
      '1 import leads to no file of the repository that could be named.',
      NONE_FOUND,
    ]);

    // And the file it was missing closes that import.
    write(root, { 'shop/lost.py': '' });
    expect(impact('shop/prices.py').missing).toEqual([NONE_FOUND]);
  });

  it('never says none for a language whose links are not read', async () => {
    const { impact } = await project({ 'src/lib.rs': 'mod a;\n', 'src/a.rs': '' });
    expect(impact('src/a.rs')).toMatchObject({
      answer: 'incomplete',
      missing: ['Links between rust files are not read.', NONE_FOUND],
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

  const SHOP = { 'shop/__init__.py': '', 'shop/prices.py': 'def total(): ...\n' };
  const PRICES = 'shop/prices.py';
  const names = (count: number) => Array.from({ length: count }, (_, i) => `m${i}`);

  it.each<[string, Record<string, string>, string, string]>([
    [
      'on the line of its if',
      { ...SHOP, 'cart.py': 'if x: from shop import prices\n' },
      PRICES,
      '',
    ],
    [
      'after a byte order mark',
      { ...SHOP, 'cart.py': `${String.fromCharCode(0xfeff)}from shop import prices\n` },
      PRICES,
      '',
    ],
    ['that is lazy', { ...SHOP, 'cart.py': 'lazy from shop import prices\n' }, PRICES, ''],
    [
      'by a call with its name',
      { ...SHOP, 'cart.py': "from importlib import import_module\nimport_module('shop.prices')\n" },
      PRICES,
      '',
    ],
    [
      'among very many names',
      {
        'shop/__init__.py': '',
        ...Object.fromEntries(names(140).map((name) => [`shop/${name}.py`, ''])),
        'cart.py': `from shop import (${names(140).join(', ')})\n`,
      },
      'shop/m139.py',
      '',
    ],
    [
      'of a file beside it that is named like a standard module',
      { 'jobs/statistics.py': '', 'jobs/cart.py': 'import statistics\n' },
      'jobs/statistics.py',
      'jobs/',
    ],
    [
      'of a neighbour in a package, by a name it holds',
      {
        'app/__init__.py': '',
        'app/prices.py': 'def total(): ...\n',
        'app/cart.py': 'from prices import total\n',
      },
      'app/prices.py',
      'app/',
    ],
  ])('names the user of a Python import %s', async (_, files, asked, folder) => {
    const { impact } = await project(files);
    expect(impact(asked).dependents?.map((d) => d.path)).toEqual([`${folder}cart.py`]);
  });

  it('follows the paths of a solution file to the configs it names', async () => {
    const { impact } = await project({
      'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
      'tsconfig.app.json': '{"compilerOptions":{"paths":{"app/*":["./src/*"]}}}',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': "import { a } from 'app/a';\n",
    });
    expect(impact('src/a.ts').dependents?.map((d) => d.path)).toEqual(['src/b.ts']);
  });

  it.each<[string, Record<string, string>, string, RegExp]>([
    [
      'a folder that only a test setting puts on the path',
      { 'backend/shop/prices.py': '', 'tests/test_a.py': 'from shop.prices import total\n' },
      'backend/shop/prices.py',
      /^Imports of shop were taken for a package from outside/,
    ],
    [
      'an alias of a config that cannot be read',
      {
        'tsconfig.json': '{"compilerOptions":{"paths":{"app/*":["./src/*"]}} oops',
        'src/a.ts': '',
        'src/b.ts': "import 'app/a';\n",
      },
      'src/a.ts',
      /^1 project file could not be read\.$/,
    ],
    [
      'an import with a computed name',
      { 'src/a.ts': '', 'src/b.ts': `export const load = (n) => import(\`./\${n}.ts\`);\n` },
      'src/a.ts',
      /^1 import computes the name of its file\.$/,
    ],
    [
      'a Python import with a computed name',
      { ...SHOP, 'cart.py': 'import importlib\nimportlib.import_module(name)\n' },
      PRICES,
      /^1 import computes the name of its file\.$/,
    ],
    [
      'a declaration file and a component',
      { 'src/a.ts': '', 'types/b.d.ts': '', 'src/App.vue': '' },
      'src/a.ts',
      /^2 files were not read for its links\.$/,
    ],
    [
      'the file that every import of its package runs',
      { ...SHOP, 'cart.py': 'import shop.prices\n' },
      'shop/__init__.py',
      /^Importing any module of this package runs this file too\.$/,
    ],
  ])('says that the answer is not complete for %s', async (_, files, asked, reason) => {
    const { impact } = await project(files);
    const { answer, missing } = impact(asked);
    expect(answer).toBe('incomplete');
    expect(missing).toEqual(expect.arrayContaining([expect.stringMatching(reason)]));
  });

  it('reads unsaved changes wherever they are, and says when there are too many', async () => {
    const files = Object.fromEntries(names(250).map((name) => [`docs/${name}.md`, 'x\n']));
    const { impact, root } = await project({ ...SHOP, ...files, 'web/cart.py': 'x = 1\n' });
    write(root, { 'web/cart.py': 'from shop import prices\n' });
    expect(impact(PRICES).dependents?.map((d) => d.path)).toEqual(['web/cart.py']);
    write(root, Object.fromEntries(names(70).map((name) => [`new/${name}.py`, ''])));
    expect(impact(PRICES).missing).toContain('8 changed files were not read again.');
  });

  it('is complete only when every changed file was read', async () => {
    const { impact, root } = await project({ ...SHOP, 'shop/late.py': 'x = 1\n' });
    const uses = 'from shop import prices\n';
    const found = () => impact(PRICES).dependents?.map((d) => d.path) ?? [];
    const before = found();

    // A folder with the name of a build is searched too, unless git leaves it out.
    write(root, { 'shop/build/plan.py': uses, 'dist/made.py': uses });
    expect(found()).toEqual([...before, 'dist/made.py', 'shop/build/plan.py'].sort());
    write(root, { '.gitignore': '/dist/*\n' });
    expect(found()).toEqual([...before, 'shop/build/plan.py'].sort());
    const { missing } = impact(PRICES);
    expect(missing).toEqual([
      'No test that imports it was found, which does not prove that there is none.',
    ]);

    write(root, { 'shop/late.py': `${uses}${'# made up\n'.repeat(60_000)}` });
    expect(impact(PRICES)).toMatchObject({
      answer: 'incomplete',
      missing: ['1 changed file could not be read: shop/late.py.', ...missing],
    });
    rmSync(join(root, 'shop/late.py'));
    symlinkSync('prices.py', join(root, 'shop/late.py'));
    symlinkSync('../shop', join(root, 'dist/shop'));
    symlinkSync('shop', join(root, 'market'));
    expect(impact(PRICES).missing).toEqual([
      '2 changed files could not be read: shop/late.py, market.',
      ...missing,
    ]);
  });

  it('a check of a session says when more changed than it read', async () => {
    const { home, root } = await project(SHOP);
    const state = createInitialState({
      sessionId: 'claude-code:made-up',
      provider: 'claude-code',
      providerSessionId: 'made-up',
    });
    Object.assign(state, { cwd: root, repoRoot: root });
    const { page } = examplePages.passed;
    const answer = () => {
      const { result } = evaluateSessionDrift(state, resolveLocalSessionUnderstanding(home, state));
      const outcome = { drift: 'Exit code 2', none: 'Exit code 0' };
      return { missing: result.missing, text: checkText(page, result, { outcome }) };
    };
    expect(answer().missing).toBeUndefined();
    expect(answer().text).not.toContain('More files may');
    write(root, Object.fromEntries(names(70).map((name) => [`new/${name}.py`, ''])));
    expect(answer().missing).toEqual(['6 changed files were not read again.']);
    expect(answer().text).toContain(
      'More files may import the changed ones than are named here:\n- 6 changed files were not read again.',
    );
  });

  it('reads an unsaved change in a file whose name holds dots', async () => {
    const route = 'app/docs/[...slug]/page.ts';
    const { impact, root } = await project({
      'package.json': '{"name":"shop"}',
      'lib/prices.ts': 'export const total = 1;\n',
      'lib/cart.ts': "import { total } from './prices.ts';\nexport const cart = total;\n",
      [route]: 'export default 1;\n',
    });
    write(root, {
      [route]: "import { total } from '../../../lib/prices.ts';\nexport default total;\n",
    });
    expect(impact('lib/prices.ts').dependents?.map((d) => d.path)).toContain(route);
  });

  it('follows a module that became a folder to the files that import it', async () => {
    const { impact, root } = await project({ ...SHOP, 'web/cart.py': 'from shop import prices\n' });
    rmSync(join(root, PRICES));
    write(root, { 'shop/prices/__init__.py': '' });
    const moved = impact('shop/prices/__init__.py');
    expect(moved.dependents?.map((d) => d.path)).toEqual(['web/cart.py']);
  });

  it('does not take a file outside a sparse checkout for a deleted one', async () => {
    const { impact, root } = await project({ ...SHOP, 'web/cart.py': 'from shop import prices\n' });
    write(root, { '.git/info/sparse-checkout': '/shop/\n' });
    rmSync(join(root, 'web/cart.py'));
    expect(impact(PRICES).dependents?.map((d) => d.path)).toEqual(['web/cart.py']);
  });

  it('gives a test to the project it belongs to when two hold a package of one name', async () => {
    const service = (name: string) => ({
      [`${name}/pyproject.toml`]: `[project]\nname = "${name}"\n`,
      [`${name}/src/core/__init__.py`]: '',
      [`${name}/src/core/x.py`]: '',
    });
    const { impact } = await project({
      ...service('a'),
      ...service('b'),
      'b/tests/test_x.py': 'from core import x\n',
      'tools/run.py': 'from core import x\n',
    });
    expect(impact('a/src/core/x.py')).toMatchObject({ dependents: null, relatedTests: null });
    expect(impact('b/src/core/x.py').relatedTests?.map((t) => t.path)).toEqual([
      'b/tests/test_x.py',
    ]);
    // The tool belongs to neither, so it is left open.
    expect(impact('a/src/core/x.py').missing[0]).toContain('1 import leads to no file');
  });
});
