import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runDiagnosticsCommand, runGraphCommand, runReviewCommand } from './engineCli.ts';

/*
 * What the commands over the indexes say when they did not look at everything. Each case is a small
 * made-up repository in which the answer is known, so that a wrong "nothing is affected" shows.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-honesty-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, 'home');

let count = 0;

/** A repository with one commit that holds `files`. */
function repoWith(files: Record<string, string>): string {
  const dir = join(root, `repo-${++count}`);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  write(dir, files);
  git('add', '-A', '-f');
  git('commit', '-q', '-m', 'first');
  return dir;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

type Command = typeof runReviewCommand;

async function run(command: Command, argv: string[]) {
  let out = '';
  let err = '';
  const code = await command(argv, {
    home,
    cwd: root,
    io: { out: (text) => (out += text), err: (text) => (err += text) },
  });
  return { code, out, err };
}

describe('a change inside a function with a written-out return type', () => {
  for (const [name, head] of Object.entries({
    'an object': 'export function price(a: number): { total: number; ok: boolean } {',
    'a promise of an object':
      'export async function price(a: number): Promise<{ total: number }> {',
    'an object or null': 'export function price(a: number): { total: number } | null {',
    'an arrow function': 'export const price = (a: number): { total: number } => {',
    'a default type': 'export function price<T extends { a: 1 } = { a: 1 }>(a: T): T {',
  }))
    it(`reaches its callers: ${name}`, async () => {
      const text = (fee: number) => `${head}\n  const fee = ${fee};\n  return build(a, fee);\n}\n`;
      const dir = repoWith({
        'src/price.ts': text(3),
        'src/web.ts':
          "import { price } from './price.ts';\nexport function handle(a: any): string {\n  return String(price(a));\n}\n",
      });
      write(dir, { 'src/price.ts': text(4) });
      const { out } = await run(runReviewCommand, ['review', dir]);
      expect(out).toContain('Blast Radius: 1 impacted files');
      expect(out).toContain('price -> handle');
    });
});

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    strict: true,
  },
  include: ['**/*'],
});
const PAY = 'export function checkout(total: number): number {\n  return total + 3;\n}\n';
const CALL =
  "import { checkout } from './pay.ts';\nexport function main(): number {\n  return checkout(1);\n}\n";

/** The answer of `graph impact`, with the compiler index and without it. */
async function impact(dir: string, ...flags: string[]) {
  const result = await run(runGraphCommand, ['graph', 'impact', dir, ...flags, '--json']);
  return JSON.parse(result.out).impact as {
    affectedFiles: string[];
    affectedEntrypoints: { path: string }[];
    affectedEntrypointCount: number;
    notes: string[];
    soundness: { complete: boolean; reasons: string[] };
    shortestPaths: { hops: { symbolName: string }[] }[];
  };
}
const project = (files: Record<string, string>) =>
  repoWith({ 'tsconfig.json': TSCONFIG, 'package.json': '{"private":true}', ...files });

describe('the way up from a call whose result is kept', () => {
  const dir = project({
    'src/load.ts': 'export function load(id: string): string {\n  return id;\n}\n',
    'src/total.ts':
      "import { load } from './load.ts';\nexport function totalOf(id: string): number {\n  const order = load(id);\n  return order.length;\n}\n",
    'web/page.ts':
      "import { totalOf } from '../src/total.ts';\nexport class Page {\n  show(id: string): string {\n    const inner = () => {\n      const total = totalOf(id);\n      return String(total);\n    };\n    return inner();\n  }\n}\n",
  });
  for (const flags of [['--precise'], []])
    it(`goes on through the function around it ${flags.join('')}`, async () => {
      const up = await impact(dir, '--symbol=load', ...flags);
      expect(up.affectedFiles).toEqual(['src/total.ts', 'web/page.ts']);
      const names = up.shortestPaths.flatMap((p) => p.hops.map((h) => h.symbolName));
      expect(names).not.toContain('order');
      expect(names).toContain('Page.show');
    });
  for (const flags of [['--precise'], []])
    it(`lists such a call as one that the function makes ${flags.join('')}`, async () => {
      const down = await impact(dir, '--symbol=totalOf', '--direction=forward', ...flags);
      expect(down.affectedFiles).toEqual(['src/load.ts']);
      const trace = await run(runGraphCommand, [
        'graph',
        'trace',
        dir,
        '--symbol=totalOf',
        ...flags,
      ]);
      expect(trace.out).toContain('2 hops');
    });
});

describe('a list that was cut', () => {
  it('names every one of 60 callers', async () => {
    const callers = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [
        `src/caller${i}.ts`,
        CALL.replace('main', `caller${i}`),
      ]),
    );
    const up = await impact(project({ 'src/pay.ts': PAY, ...callers }), '--symbol=checkout');
    expect(up.affectedFiles).toHaveLength(60);
    expect(up.affectedEntrypointCount).toBe(60);
  });

  it('says that the walk stopped, and calls no place in the middle an entrypoint', async () => {
    const chain: Record<string, string> = { 'src/s0.ts': 'export const s0 = () => 0;\n' };
    for (let i = 1; i <= 9; i++)
      chain[`src/s${i}.ts`] =
        `import { s${i - 1} } from './s${i - 1}.ts';\nexport function s${i}(): number {\n  return s${i - 1}();\n}\n`;
    const dir = project(chain);
    const up = await impact(dir, '--symbol=s0', '--precise');
    expect(up.soundness).toMatchObject({ complete: false });
    expect(up.soundness.reasons).toContain('cut');
    expect(up.affectedEntrypoints).toEqual([]);
    expect(up.notes).toEqual([
      'Salidium followed 5 steps and stopped. At least 1 more place is affected behind them.',
    ]);
    const text = await run(runGraphCommand, ['graph', 'impact', dir, '--symbol=s0', '--precise']);
    expect(text.out).toContain('followed 5 steps and stopped');
    expect(text.out).toContain('--max-hops=8');
  });

  it('says in a review how many entrypoints it does not name', async () => {
    const files: Record<string, string> = { 'src/pay.ts': PAY };
    for (let i = 0; i < 20; i++) files[`src/c${i}.ts`] = CALL.replace('main', `main${i}`);
    const dir = repoWith(files);
    write(dir, { 'src/pay.ts': PAY.replace('+ 3', '+ 4') });
    const text = await run(runReviewCommand, ['review', dir]);
    expect(text.out).toMatch(/20 impacted files, .*20 entrypoints/);
    expect(text.out).toContain('12 more are not named here.');
    const markdown = await run(runReviewCommand, ['review', dir, '--format=markdown']);
    expect(markdown.out).toContain('8 more are not named here.');
  }, 60_000);

  it('is complete where nothing was cut and everything was read', async () => {
    const up = await impact(
      project({ 'src/pay.ts': PAY, 'src/main.ts': CALL }),
      '--symbol=checkout',
      '--precise',
    );
    expect(up).toMatchObject({ affectedFiles: ['src/main.ts'], notes: [] });
    expect(up.soundness.complete).toBe(true);
  });
});

describe('a use that is no call', () => {
  const dir = project({
    'src/kinds.ts':
      'export interface Gateway {\n  pay(): number;\n}\nexport interface Opts {\n  fast: boolean;\n}\nexport class Ledger {\n  total = 0;\n}\nexport function plain(): number {\n  return 1;\n}\n',
    'src/uses.ts':
      "import type { Gateway, Ledger, Opts } from './kinds.ts';\nimport { plain } from './kinds.ts';\nexport class Bank implements Gateway {\n  pay(): number {\n    return 1;\n  }\n}\nexport type Plain = typeof plain;\nexport function read(ledger: Ledger, opts: Opts): boolean {\n  return opts.fast && ledger.total > 0;\n}\n",
  });
  for (const name of ['Gateway', 'Opts', 'Ledger', 'plain'])
    for (const flags of [['--precise'], ['--precise', '--direction=forward']])
      it(`${name} is never complete ${flags.join(' ')}`, async () => {
        if (name === 'plain' && flags.length === 2) return;
        const up = await impact(dir, `--symbol=${name}`, ...flags);
        expect(up.soundness.complete).toBe(false);
        if (flags.length === 2) {
          expect(up.notes.join(' ')).toContain(`uses ${name} in another way`);
          return;
        }
        // The way up lists such a use now. It is found by name, so the list is not complete.
        expect(up.affectedFiles).toContain('src/uses.ts');
        expect(up.notes.join(' ')).toContain(`the places that use ${name}`);
      });
  it('and the trace of a type is not complete either', async () => {
    const trace = await run(runGraphCommand, ['graph', 'trace', dir, '--symbol=Opts', '--precise']);
    expect(trace.out).not.toContain('compiler-complete');
  });
});

describe('a file that was not looked at', () => {
  const unread: Record<string, (dir: string) => void> = {
    'a private folder': (dir) =>
      write(dir, { 'src/private/a.ts': CALL.replace('./pay.ts', '../pay.ts') }),
    'more than 1 MB': (dir) => write(dir, { 'src/big.ts': `${CALL}// ${'x'.repeat(1_100_000)}\n` }),
    'no UTF-8': (dir) =>
      writeFileSync(join(dir, 'src/old.ts'), Buffer.from(`${CALL}// caf\u00e9\n`, 'latin1')),
    'a NUL character': (dir) => write(dir, { 'src/nul.ts': `${CALL}// \0\n` }),
    'a link': (dir) => {
      write(join(root, `outside-${count}`), { 'main.ts': CALL });
      symlinkSync(join(root, `outside-${count}`, 'main.ts'), join(dir, 'src/linked.ts'));
    },
    'a component of more than 1 MB': (dir) =>
      write(dir, { 'src/Big.vue': `<script>${CALL}</script><!-- ${'x'.repeat(1_100_000)} -->\n` }),
  };
  for (const [name, add] of Object.entries(unread))
    it(`takes "complete" and "proved unused" away: ${name}`, async () => {
      const dir = project({ 'src/pay.ts': PAY });
      add(dir);
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
      git('add', '-A', '-f');
      git('commit', '-qm', 'second');
      const check = async () => {
        const text = await run(runGraphCommand, [
          'graph',
          'impact',
          dir,
          '--symbol=checkout',
          '--precise',
        ]);
        expect(text.out).not.toContain('complete)');
        expect(text.out).toContain('Salidium could not read everything that may hold code');
        const found = await run(runDiagnosticsCommand, ['diagnostics', dir, '--precise']);
        expect(found.out).toContain('0 proved-unused');
        expect(found.out).toContain('Salidium could not read everything that may hold code');
      };
      await check();
      // An unrelated edit on top gave the word back.
      write(dir, { 'src/other.ts': 'export const other = 1;\n' });
      await check();
    });

  it('counts a private file and does not name it', async () => {
    const dir = project({ 'src/pay.ts': PAY, 'src/secrets/hidden-name.ts': CALL });
    const { out } = await run(runGraphCommand, [
      'graph',
      'impact',
      dir,
      '--symbol=checkout',
      '--precise',
    ]);
    expect(out).toContain('hold code: 1 private file.');
    expect(out).not.toContain('hidden-name');
  });

  it('says in the overview how many files are in none of its numbers', async () => {
    const dir = project({
      'src/pay.ts': PAY,
      'src/big.ts': `${CALL}// ${'x'.repeat(1_100_000)}\n`,
      'src/secrets/hidden-name.ts': CALL,
      'logo.png': '\0\0',
    });
    const text =
      'Not read, and in none of these numbers: 2 files that may hold code (1 private file, src/big.ts (too large)) and 1 other file, such as pictures and settings.';
    const { out } = await run(runGraphCommand, ['graph', 'overview', dir]);
    expect(out).toContain(text);
    const json = await run(runGraphCommand, ['graph', 'overview', dir, '--json']);
    expect(JSON.parse(json.out).overview.leftOut).toEqual({ codeFiles: 2, otherFiles: 1, text });
  });

  it('sees an edit of more than 1 MB that is not committed', async () => {
    const dir = project({ 'src/pay.ts': PAY });
    write(dir, { 'src/big.ts': `${CALL}// ${'x'.repeat(1_100_000)}\n` });
    const { out } = await run(runDiagnosticsCommand, ['diagnostics', dir, '--precise']);
    expect(out).toContain('0 proved-unused');
    expect(out).toContain('src/big.ts');
  });

  it('does not count what holds no call: pictures, data, other people, built files', async () => {
    const dir = project({
      'src/pay.ts': PAY,
      'src/main.ts': CALL,
      'logo.png': '\0\0',
      'data/big.json': `["${'x'.repeat(1_100_000)}"]`,
      'dist/app.min.js': `checkout(1);// ${'x'.repeat(1_100_000)}`,
      '.env': 'A=1\n',
    });
    const up = await impact(dir, '--symbol=checkout', '--precise');
    expect(up.soundness.complete).toBe(true);
  });
});

describe('a call in a file that is no TypeScript and no JavaScript', () => {
  const load = "require('../src/pay')";
  for (const [path, text] of Object.entries({
    'views/cart.ejs': '<p><%= checkout(1) %></p>\n',
    'web/cart.php': '<?php ?><script>checkout(1)</script>\n',
    'web/cart.html.erb': '<button onclick="checkout(1)">Pay</button>\n',
    'web/cart.hbs': '<p>{{checkout total}}</p>\n',
    'bin/shop': `#!/usr/bin/env node\nconst { checkout } = ${load};\ncheckout(1);\n`,
    'nb/run.ipynb': JSON.stringify({
      cells: [{ cell_type: 'code', source: ['checkout(1)\n'] }],
    }),
    'tools/package.json': JSON.stringify({
      scripts: { pay: 'node -e "require(\'../src/pay\').checkout(1)"' },
    }),
    '.github/workflows/pay.yml':
      'jobs:\n  pay:\n    steps:\n      - run: node -e "require(\'./src/pay\').checkout(1)"\n',
    'serverless.yml': 'functions:\n  pay:\n    handler: src/pay.checkout\n',
  }))
    it(`takes "proved unused" away: ${path}`, async () => {
      const dir = project({
        'src/pay.ts': `${PAY}export function refund(total: number): number {\n  return total;\n}\n`,
        [path]: text,
      });
      const { out } = await run(runDiagnosticsCommand, ['diagnostics', dir, '--precise']);
      // Only the name that stands there is in doubt.
      expect(out).toContain('1 proved-unused');
      expect(out).toContain('Proved unused export: function refund');
      const up = await impact(dir, '--symbol=checkout', '--precise');
      expect(up.soundness.complete).toBe(false);
      expect(up.notes).toEqual([
        `The same name stands in ${path}. Salidium does not follow calls there.`,
      ]);
    });
});

describe('a member of a returned object', () => {
  it('is not complete while an import could not be followed', async () => {
    const dir = project({
      'src/store.ts':
        'export function createStore() {\n  return {\n    save(): number {\n      return 1;\n    },\n  };\n}\n',
      'src/a.ts':
        "import { createStore } from './store.ts';\nimport { other } from './not-there.ts';\nexport const run = (): number => createStore().save() + other();\n",
    });
    const up = await impact(dir, '--symbol=save', '--precise');
    expect(up.soundness.complete).toBe(false);
  });
});

describe('a start that is not there', () => {
  const dir = project({ 'src/pay.ts': PAY, 'src/main.ts': CALL });
  for (const sub of ['impact', 'trace'])
    it(`is an error, with names that are close: ${sub}`, async () => {
      const symbol = await run(runGraphCommand, ['graph', sub, dir, '--symbol=chekout']);
      expect(symbol).toEqual({
        code: 1,
        out: '',
        err: 'Salidium knows no chekout in this repository. Close to it: checkout.\n',
      });
      const file = await run(runGraphCommand, ['graph', sub, dir, '--file=lib/pay.ts']);
      expect(file).toMatchObject({ code: 1, out: '' });
      expect(file.err).toContain('Close to it: src/pay.ts.');
    });

  it('starts at a file, also without a line', async () => {
    const up = await run(runGraphCommand, ['graph', 'impact', dir, '--file=src/pay.ts']);
    expect(up).toMatchObject({ code: 0 });
    expect(up.out).toContain('Affected Files: 1');
    const trace = await run(runGraphCommand, ['graph', 'trace', dir, '--file=src/main.ts']);
    expect(trace.out).toContain('checkout');
  });
});

describe('a folder on the map', () => {
  it('is checked by the compiler only when it read every file with code in it', async () => {
    const dir = repoWith({
      'tsconfig.json': TSCONFIG,
      'src/pay.ts': PAY,
      'src/main.ts': CALL,
      'tools/report.py': 'def report():\n    return 1\n',
    });
    const expand = async (node: string) => {
      const argv = ['graph', 'expand', node, dir, '--precise', '--json'];
      return JSON.parse((await run(runGraphCommand, argv)).out).expanded.soundness;
    };
    expect(await expand('src/pay.ts')).toEqual({
      backend: 'compiler',
      buildComplete: true,
      openSites: 0,
    });
    expect(await expand('tools/report.py')).toEqual({
      backend: 'syntax',
      buildComplete: false,
      openSites: 0,
    });
  }, 60_000);
});
