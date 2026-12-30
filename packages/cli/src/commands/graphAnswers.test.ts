import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeScipIndex } from '@salidium/engine';
import { afterAll, describe, expect, it } from 'vitest';
import {
  runGraphCommand,
  runPackCommand,
  runReviewCommand,
  runScipCommand,
  runTestsCommand,
} from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';

/*
 * What `graph` says about a small made-up repository: two files with a `render`, one caller of each,
 * and a test. What a list leaves out has to stand beside it.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-graph-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, 'home');
const repo = join(root, 'repo');

const calls = (from: string, name: string, caller: string) =>
  `import { ${name} } from '${from}';\nexport function ${caller}(): string {\n  return ${name}();\n}\n`;
const files: Record<string, string> = {
  'src/cart.ts':
    "export function render(): string {\n  return 'cart';\n}\nexport const VAT = 19;\n",
  'src/menu.ts': "export function render(): string {\n  return 'menu';\n}\n",
  'src/shop.ts': calls('./cart.ts', 'render', 'shop'),
  'src/bar.ts': calls('./menu.ts', 'render', 'bar'),
  'src/lonely.ts': 'export function lonely(): number {\n  return 1;\n}\n',
  'src/lonely.test.ts': "import { lonely } from './lonely.ts';\nit('is one', () => lonely());\n",
  'src/many.ts': Array.from({ length: 70 }, (_, i) => `export function f${i}(): void {}\n`).join(
    '',
  ),
  ...Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [
      `src/user${i}.ts`,
      calls('./shared.ts', 'shared', `user${i}`),
    ]),
  ),
  'java/Checks.java':
    'package a;\npublic class Checks {\n  public static void need(Object o) {}\n  public static int size() { return 1; }\n}\n',
  'java/Shop.java':
    'package a;\nimport static a.Checks.need;\nclass Shop {\n  void sell(Object o) { need(o); }\n}\n',
  'src/late.ts': 'export function openLate(): number {\n  return 1;\n}\n',
  'src/loads.ts':
    'export async function loads(where: string) {\n  const late = await import(where);\n  return late.openLate();\n}\n',
  'src/size.py': 'def report():\n    return size()\n',
  'names/box.ts': 'export class Box {\n  tidy(): number {\n    return 1;\n  }\n}\n',
  'names/room.ts':
    "import { Box } from './box.ts';\nexport function room(): number {\n  const box = new Box();\n  return box.tidy();\n}\n",
  'names/other.ts': 'export function other(x: any): number {\n  return x.make().tidy();\n}\n',
  'names/after.ts': calls('./other.ts', 'other', 'after'),
  'src/shared.ts': 'export function shared(): number {\n  return 1;\n}\n',
};
for (const [path, text] of Object.entries(files)) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}
const git = (...args: string[]) =>
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.invalid',
    ...args,
  ]);
git('init', '-q');
git('add', '-A');
git('commit', '-qm', 'first');

async function graph(...argv: string[]) {
  let out = '';
  let err = '';
  const code = await runGraphCommand(['graph', ...argv], {
    home,
    cwd: repo,
    io: { out: (text) => (out += text), err: (text) => (err += text) },
  });
  return { code, out, err };
}
const impact = async (...argv: string[]) =>
  JSON.parse((await graph('impact', ...argv, '--json')).out).impact as {
    seeds: { path: string; label: string }[];
    affectedFiles: string[];
    testLikeFiles: string[];
  };

describe('a name together with a file', () => {
  it('means the one in that file, and nothing else there', async () => {
    const cart = await impact('--symbol=render', '--file=src/cart.ts');
    expect(cart.seeds.map((s) => `${s.path} ${s.label}`)).toEqual(['src/cart.ts render']);
    expect(cart.affectedFiles).toEqual(['src/shop.ts']);
    const trace = await graph('trace', '--symbol=render', '--file=src/menu.ts');
    expect(trace.out).toContain('render (src/menu.ts:1-3)');
  });

  it('is an error when it does not stand there, with the files where it does', async () => {
    for (const sub of ['impact', 'trace']) {
      const { code, err } = await graph(sub, '--symbol=render', '--file=src/shop.ts');
      expect(code).toBe(1);
      expect(err).toBe('render is not in src/shop.ts. It stands in src/cart.ts, src/menu.ts.\n');
      const gone = await graph(sub, '--symbol=render', '--file=src/crat.ts');
      expect(gone.err).toContain('Salidium knows no file src/crat.ts');
      const unknown = await graph(sub, '--symbol=rendre', '--file=src/cart.ts');
      expect(unknown.err).toContain('Salidium knows no rendre');
    }
  });

  it('means the same for an agent', async () => {
    const ask = async (args: object) => {
      return JSON.stringify(
        await handleEngineMcpToolCall(1, 'graph_trace', { ...args }, home, repo),
      );
    };
    const cart = await ask({ symbol: 'render', file: 'src/cart.ts', mode: 'impact' });
    expect(cart).toContain('src/shop.ts');
    expect(cart).not.toContain('src/bar.ts');
    expect(await ask({ symbol: 'render', file: 'src/menu.ts' })).not.toContain('src/cart.ts');
    expect(await ask({ symbol: 'render', file: 'src/shop.ts' })).toContain('It stands in');
  });
});

describe('what a list leaves out', () => {
  it('names the tests that use a function, also where nothing else does', async () => {
    const found = await impact('--symbol=lonely');
    expect(found.affectedFiles).toEqual([]);
    expect(found.testLikeFiles).toEqual(['src/lonely.test.ts']);
    const { out } = await graph('impact', '--symbol=lonely');
    expect(out).toContain(
      'Not in this list and not followed: 1 file with the path of a test, an example or documentation (src/lonely.test.ts).',
    );
    expect((await graph('impact', '--symbol=shared')).out).not.toContain('Not in this list');
  });

  it('names the files whose calls it could not assign', async () => {
    // A static import or a method of the parent class is called by its bare name.
    const { out } = await graph('impact', '--symbol=need');
    expect(out).toContain(
      'java/Shop.java calls something of the same name (need), and Salidium could not tell what. It is not in this list.',
    );
    // A module that is loaded at run time: the receiver says nothing.
    expect((await graph('impact', '--symbol=openLate')).out).toContain(
      'src/loads.ts calls something of the same name (openLate), and Salidium could not tell what.',
    );
    // In Python a bare name never means a method of another file.
    expect((await graph('impact', '--symbol=size')).out).not.toContain('of the same name');
  });

  it('names the affected files, and says how many more there are', async () => {
    const few = await graph('impact', '--symbol=render', '--file=src/cart.ts');
    expect(few.out).toContain('  src/shop.ts\n');
    expect(few.out).not.toContain('more');
    const many = await graph('impact', '--symbol=shared');
    expect(many.out).toContain('Affected Files: 30');
    expect(many.out).toContain('10 more files are not named here. --json has them.');
  });

  it('sets the files apart that a name alone points to', async () => {
    const { out } = await graph('impact', '--symbol=Box.tidy');
    expect(out).toContain('Affected Files: 3 (2 by name only)');
    const [sure = '', byName = ''] = out.split('By name only.');
    expect(sure).toContain('  names/room.ts\n');
    expect(sure).not.toContain('names/other.ts');
    expect(byName).toContain('  names/after.ts\n  names/other.ts\n');
    // Nothing is set apart when a call or an import reaches every file.
    expect((await graph('impact', '--symbol=shared')).out).not.toContain('by name only');
  });

  it('says how much of a folder and of a file it shows', async () => {
    const folder = await graph('expand', 'sub:src');
    expect(folder.out).toContain('src/many.ts (70 lines, 70 decls)');
    expect(folder.out).toContain('21 more files are not named here.');
    const file = await graph('expand', 'file:src/many.ts');
    expect(file.out).toContain('50 more declarations are not named here.');
  });
});

describe('a question that was not asked as it was meant', () => {
  const run = async (command: typeof runTestsCommand, ...argv: string[]) => {
    let out = '';
    let err = '';
    const io = { out: (text: string) => (out += text), err: (text: string) => (err += text) };
    return { code: await command(argv, { home, cwd: repo, io }), out, err };
  };

  it('is an error for an option that the command does not have', async () => {
    // "0 of 2 tests" and exit code 0 would let a script run no test at all.
    const typo = await run(runTestsCommand, 'tests', '--bsae=HEAD~1');
    expect([typo.code, typo.out]).toEqual([2, '']);
    expect(typo.err).toContain('Unknown option for tests: --bsae. Nearest: --base.');
    const json = await run(runTestsCommand, 'tests', '--bsae=HEAD~1', '--json');
    expect(JSON.parse(json.out)).toMatchObject({ ok: false });
  });

  it('is an error for a pack of nothing, or of a name that is not there', async () => {
    const nothing = await run(runPackCommand, 'pack');
    expect(nothing.code).toBe(2);
    expect(nothing.err).toContain('--query=Q');
    const unknown = await run(runPackCommand, 'pack', '--symbol=lonley');
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('Salidium knows no lonley in this repository.');
    const found = await run(runPackCommand, 'pack', '--symbol=lonely');
    expect([found.code, found.err]).toEqual([0, '']);
    // One of two: the pack holds the one, and says that the other is missing.
    const half = await run(runPackCommand, 'pack', '--symbol=lonely', '--symbol=lonley');
    expect(half.code).toBe(0);
    expect(half.err).toContain('Salidium knows no lonley in this repository.');
  });

  it('tells an agent that a name is not there', async () => {
    const pack = async (symbolNames: string[]) => {
      const answer = await handleEngineMcpToolCall(1, 'context_pack', { symbolNames }, home, repo);
      return (answer as { result: { structuredContent: { notes?: string[] } } }).result
        .structuredContent;
    };
    expect((await pack(['lonley'])).notes).toEqual([
      expect.stringContaining('Salidium knows no lonley in this repository.'),
    ]);
    expect(await pack(['lonely'])).not.toHaveProperty('notes');
  });
});

describe('salidium review', () => {
  it('says how many files a cut list leaves out', async () => {
    const edited = Array.from({ length: 30 }, (_, i) => join(repo, `src/user${i}.ts`));
    for (const path of edited) writeFileSync(path, 'export const user = () => 2;\n');
    try {
      const said: string[] = [];
      const io = { out: (t: string) => void said.push(t), err: () => {} };
      await runReviewCommand(['review', repo], { home, io });
      const gaps = said.join('').split('Boundary Test Gaps:\n')[1] ?? '';
      expect(gaps.split('\n').slice(0, 9)[8]).toBe('  22 more are not named here.');
    } finally {
      git('checkout', '-q', '.');
    }
  });
});

describe('a file and a folder as they are typed', () => {
  it.each([['./src/cart.ts'], [join(repo, 'src/cart.ts')]])(
    'takes %s for the file of the repository',
    async (file) => {
      const said = await graph('impact', '--symbol=render', `--file=${file}`);
      expect(said).toMatchObject({ code: 0, err: '' });
      expect(said.out).toContain('src/shop.ts');
      expect((await graph('trace', `--file=${file}`)).code).toBe(0);
    },
  );

  it('does not take a file outside for one inside, and does not say its folder', async () => {
    await expect(graph('impact', `--file=${join(root, 'src/cart.ts')}`)).rejects.toThrow(
      /^The file that --file names is not in this repository\.$/,
    );
  });

  it('says that a folder does not exist', async () => {
    await expect(graph('impact', join(root, 'nothere'), '--symbol=render')).rejects.toThrow(
      /does not exist/,
    );
    await expect(graph('impact', root, '--symbol=render')).rejects.toThrow(
      /not inside a git repository/,
    );
  });
});

describe('salidium scip import', () => {
  const doc = (relativePath: string) => ({
    language: 'typescript',
    relativePath,
    occurrences: [],
    symbols: [],
    positionEncoding: 1,
  });
  const imported = async (...paths: string[]) => {
    const file = join(root, 'index.scip');
    const index = {
      metadata: {
        version: 0,
        toolInfo: { name: 'made-up', version: '1', arguments: [] },
        projectRoot: '',
        textDocumentEncoding: 1,
      },
      documents: paths.map(doc),
      externalSymbols: [],
    };
    writeFileSync(file, encodeScipIndex(index));
    const said: string[] = [];
    const io = { out: (t: string) => void said.push(t), err: (t: string) => void said.push(t) };
    expect(await runScipCommand(['scip', 'import', file, repo], { home, io })).toBe(0);
    return said.join('');
  };

  it('says how many files of the index are not in the repository', async () => {
    expect(await imported('src/cart.ts', 'lib/a.ts', 'lib/b.ts')).toContain(
      '2 of its 3 files are not in this repository (lib/a.ts, lib/b.ts).',
    );
    expect(await imported('src/cart.ts')).not.toContain('not in this repository');
  });
});
