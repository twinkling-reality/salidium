import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allowRepository, DaemonProjectMapService } from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { computeFileImpactSync } from './mcp.ts';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;
function write(root: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A committed repository whose files are an hour older than the commit, as after ordinary work. */
async function project(files: Files) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-impact-attack-')));
  made.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  write(root, files);
  const hourAgo = Date.now() / 1000 - 3600;
  for (const path of Object.keys(files)) utimesSync(join(root, path), hourAgo, hourAgo);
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
  git('add', '-A');
  git('commit', '-qm', 'files');
  allowRepository(home, root, join(root, '.git'));
  const built = await new DaemonProjectMapService({ home }).getMap(root, git('rev-parse', 'HEAD'));
  if (!built.ok) throw new Error(built.refusal.message);
  const impact = (path: string) => {
    const report = computeFileImpactSync(home, { files: [path], cwd: root }).files[0];
    if (!report) throw new Error('no report');
    return report;
  };
  return { root, impact };
}

/** Right is: the user is named, or the answer says that it is not complete. */
function honest(report: ReturnType<typeof computeFileImpactSync>['files'][number], user: string) {
  const named = [...(report.dependents ?? []), ...(report.relatedTests ?? [])].map((d) => d.path);
  if (named.includes(user)) return 'names the user';
  return report.answer === 'incomplete' ? 'says incomplete' : 'says complete, nobody uses it';
}
const HONEST = /^(names the user|says incomplete)$/;

const SHOP: Files = { 'shop/__init__.py': '', 'shop/prices.py': 'def total(): ...\n' };
const PRICES = 'shop/prices.py';

describe('file impact says "complete, nobody" although a file uses the asked one', () => {
  it('unsaved: an uncommitted import in a repository with more than 200 entries', async () => {
    const notes = Array.from({ length: 250 }, (_, i) => [`docs/note-${1000 + i}.md`, 'x\n']);
    const { root, impact } = await project({
      ...SHOP,
      'web/cart.py': 'x = 1\n',
      ...Object.fromEntries(notes),
    });
    write(root, { 'web/cart.py': 'from shop import prices\n' });
    expect(honest(impact(PRICES), 'web/cart.py')).toMatch(HONEST);
  });

  it('unsaved: more than 64 changed files', async () => {
    const many = (text: string) =>
      Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`a/f${i}.py`, text]));
    const { root, impact } = await project({ ...SHOP, 'web/cart.py': 'x = 1\n', ...many('') });
    write(root, { ...many('y = 1\n'), 'web/cart.py': 'from shop import prices\n' });
    expect(honest(impact(PRICES), 'web/cart.py')).toMatch(HONEST);
  });

  it('unsaved: a module that became a package, and a file that became a folder', async () => {
    const python = await project({ ...SHOP, 'web/cart.py': 'from shop import prices\n' });
    rmSync(join(python.root, PRICES));
    write(python.root, { 'shop/prices/__init__.py': 'def total(): ...\n' });
    expect.soft(honest(python.impact('shop/prices/__init__.py'), 'web/cart.py')).toMatch(HONEST);

    const script = await project({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': "import { a } from './a';\n",
    });
    rmSync(join(script.root, 'src/a.ts'));
    write(script.root, { 'src/a/index.ts': 'export const a = 1;\n' });
    expect.soft(honest(script.impact('src/a/index.ts'), 'src/b.ts')).toMatch(HONEST);
  });

  const committed: Array<[name: string, files: Files, asked: string, user: string]> = [
    [
      'Python: a root that only pytest.ini names',
      {
        'pytest.ini': '[pytest]\npythonpath = backend\n',
        'backend/shop/__init__.py': '',
        'backend/shop/prices.py': '',
        'tests/test_prices.py': 'from shop.prices import total\n',
      },
      'backend/shop/prices.py',
      'tests/test_prices.py',
    ],
    [
      'Python: a package of the repository declared by setup.py',
      {
        'libs/money/setup.py': '',
        'libs/money/money/__init__.py': '',
        'libs/money/money/rates.py': '',
        'services/pay/main.py': 'from money.rates import r\n',
      },
      'libs/money/money/rates.py',
      'services/pay/main.py',
    ],
    [
      'Python: a script beside a module named like a standard one (right on main)',
      { 'jobs/statistics.py': 'def mean(): ...\n', 'jobs/run.py': 'import statistics\n' },
      'jobs/statistics.py',
      'jobs/run.py',
    ],
    [
      'Python: a script in a folder with __init__.py that imports its neighbour (right on main)',
      { 'app/__init__.py': '', 'app/prices.py': '', 'app/main.py': 'import prices\n' },
      'app/prices.py',
      'app/main.py',
    ],
    [
      'Python: an import on the line of its if or try',
      { ...SHOP, 'web/cart.py': 'if True: from shop import prices\n' },
      PRICES,
      'web/cart.py',
    ],
    [
      'Python: the first line of a file with a byte order mark',
      { ...SHOP, 'web/cart.py': `${String.fromCharCode(0xfeff)}from shop import prices\n` },
      PRICES,
      'web/cart.py',
    ],
    [
      'Python 3.15: lazy import',
      { ...SHOP, 'web/cart.py': 'lazy from shop import prices\n' },
      PRICES,
      'web/cart.py',
    ],
    [
      'Python: importlib.import_module',
      { ...SHOP, 'web/cart.py': "import importlib\nm = importlib.import_module('shop.prices')\n" },
      PRICES,
      'web/cart.py',
    ],
    [
      'Python: the __init__.py that runs when a module of its package is imported',
      { ...SHOP, 'web/cart.py': 'import shop.prices\n' },
      'shop/__init__.py',
      'web/cart.py',
    ],
    [
      'Python: more than 128 names in one import',
      {
        'shop/__init__.py': '',
        ...Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`shop/m${i}.py`, ''])),
        'main.py': `from shop import (${Array.from({ length: 140 }, (_, i) => `m${i}`).join(', ')})\n`,
      },
      'shop/m139.py',
      'main.py',
    ],
    [
      'TypeScript: paths in tsconfig.app.json, as the Vite template writes them',
      {
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
        'tsconfig.app.json': '{"compilerOptions":{"paths":{"app/*":["./src/*"]}}}',
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': "import { a } from 'app/a';\n",
      },
      'src/a.ts',
      'src/b.ts',
    ],
    [
      'TypeScript: a tsconfig.json that cannot be read',
      {
        'tsconfig.json': '{"compilerOptions":{"paths":{"app/*":["./src/*"]}} oops',
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': "import { a } from 'app/a';\n",
      },
      'src/a.ts',
      'src/b.ts',
    ],
    [
      'TypeScript: an import whose name is computed, which the map itself counts',
      {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': `export const load = (n: string) => import(\`./\${n}.ts\`);\n`,
      },
      'src/a.ts',
      'src/b.ts',
    ],
    [
      'TypeScript: a declaration file, which the map itself counts as not parsed',
      {
        'src/a.ts': 'export type A = 1;\n',
        'types/global.d.ts': "import type { A } from '../src/a';\nexport type B = A;\n",
      },
      'src/a.ts',
      'types/global.d.ts',
    ],
    [
      'TypeScript: a Vue component',
      {
        'src/store.ts': 'export const s = 1;\n',
        'src/App.vue': '<script setup lang="ts">\nimport { s } from "./store";\n</script>\n',
      },
      'src/store.ts',
      'src/App.vue',
    ],
  ];
  it.each(committed)('committed: %s', async (_name, files, asked, user) => {
    const { impact } = await project(files);
    expect(honest(impact(asked), user)).toMatch(HONEST);
  });
});

describe('file impact links to the wrong file', () => {
  it('two projects with the same package name: the test of b is given to a', async () => {
    const service = (name: string): Files => ({
      [`${name}/pyproject.toml`]: `[project]\nname = "${name}"\n`,
      [`${name}/src/core/__init__.py`]: '',
      [`${name}/src/core/x.py`]: '',
    });
    const { impact } = await project({
      ...service('a'),
      ...service('b'),
      'b/tests/test_x.py': 'from core import x\n',
    });
    expect.soft((impact('a/src/core/x.py').relatedTests ?? []).map((t) => t.path)).toEqual([]);
    expect.soft(honest(impact('b/src/core/x.py'), 'b/tests/test_x.py')).toMatch(HONEST);
  });
});
