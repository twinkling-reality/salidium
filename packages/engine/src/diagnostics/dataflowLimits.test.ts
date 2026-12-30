/** What a long or unusual file hides from the search for data flows, and that nothing is left out in silence. */
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeBoundaryDataflow } from './dataflow.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

async function search(path: string, text: string) {
  repo = new TestRepo({ [path]: text });
  const { findings, notRead } = analyzeBoundaryDataflow({
    sourceId: REPO_ID,
    snapshot: await repo.snapshot(),
    targetPaths: [path],
  });
  return { flows: findings.map((f) => `${f.sinkKind}:${f.sinkLoc.startLine}`), notRead };
}

const HEAD = "import { exec } from 'node:child_process';\n";
const RUN = "exec('ls ' + req.query.dir);";
const HANDLER = `export function run(req) {\n  ${RUN}\n}\n`;
const lines = (n: number): string => `let n = 0;\n${'n += 1;\n'.repeat(n - 1)}`;

describe('a data flow', () => {
  it.each([
    ['behind line 4,000', 'a.ts', `${HEAD}${lines(4_500)}${HANDLER}`, 4_503],
    ['behind line 30,000', 'a.ts', `${HEAD}${lines(30_000)}${HANDLER}`, 30_003],
    [
      'late in a long function',
      'a.ts',
      `${HEAD}export function run(req) {\n${lines(3_000)}${RUN}\n}\n`,
      3_003,
    ],
    [
      'late in a long handler',
      'a.ts',
      `${HEAD}app.get('/a', (req, res) => {\n${lines(3_000)}${RUN}\n});\n`,
      3_003,
    ],
    [
      'late in a long script',
      'a.ts',
      `${HEAD}${lines(3_000)}exec('ls ' + process.argv[2]);\n`,
      3_002,
    ],
    ['in a function on one line', 'a.ts', `${HEAD}export function run(req) { ${RUN} }\n`, 2],
    [
      'over three statements on one line',
      'a.ts',
      `${HEAD}function run(req) { const a = req.query.dir; const b = 'ls ' + a; exec(b); }\n`,
      2,
    ],
    [
      'behind a return type',
      'a.ts',
      `${HEAD}function run(req: Req): { a: string } { ${RUN} return { a: '' }; }\n`,
      2,
    ],
    ['in a method on one line', 'a.ts', `${HEAD}class A {\n  run(req) { ${RUN} }\n}\n`, 3],
    [
      'into a function on one line',
      'a.ts',
      `${HEAD}function go(d) { exec('ls ' + d); }\nexport function run(req) {\n  go(req.query.dir);\n}\n`,
      2,
    ],
    [
      'in a long line',
      'a.ts',
      `${HEAD}export function run(req) { ${'a(); '.repeat(400)}${RUN} }\n`,
      2,
    ],
    [
      'in Python on one line',
      'a.py',
      "import os\nfrom flask import request\ndef run(): d = request.args['d']; os.system('ls ' + d)\n",
      3,
    ],
    [
      'behind a semicolon in a Python block',
      'a.py',
      "import os\nfrom flask import request\ndef run():\n    d = 'a'\n    if d:\n        x = 1; d = request.args['d']  # one; two\n        y = 2  # it's; so\n        os.system('ls ' + d)\n    d = 'b'\n    os.system('ls ' + d)\n",
      8,
    ],
    [
      'in Go on one line',
      'a.go',
      'package a\n\nimport "os/exec"\n\nfunc run(w http.ResponseWriter, r *http.Request) error { return exec.Command("sh", "-c", r.FormValue("d")).Run() }\n',
      5,
    ],
    [
      'in the script of a Vue file',
      'a.vue',
      `<template><p>{{ a }}</p></template>\n<script setup lang="ts">\n${HEAD}${HANDLER}</script>\n`,
      5,
    ],
    [
      'between two functions of a Vue file',
      'a.vue',
      `<script setup>\n${HEAD}function go(d) {\n  exec('ls ' + d);\n}\nfunction run(req) {\n  go(req.query.dir);\n}\n</script>\n`,
      4,
    ],
    [
      'in the script of a Svelte file',
      'a.svelte',
      `<script>\n${HEAD}${HANDLER}</script>\n<p>a</p>\n`,
      4,
    ],
  ])('is found %s', async (_name, path, text, line) => {
    expect(await search(path, text)).toEqual({ flows: [`shell:${line}`], notRead: [] });
  });
});

it('knows that a value is checked behind a semicolon in a Python block', async () => {
  const text = (more: string): string =>
    `import os\nfrom flask import request\ndef run():\n    d = request.args['d']\n    if isSafe(d):\n        x = 1${more}\n        os.system('ls ' + d)\n`;
  for (const more of ['', '; y = 2', '  # one; two']) {
    expect((await search('a.py', text(more))).flows).toEqual([]);
    repo?.remove();
  }
});

describe('what was not searched', () => {
  it.each([
    [
      'a very long line',
      'a.js',
      `${'a();'.repeat(4_000)}function run(req){${RUN}}\n`,
      'line 1 is too long to follow a data flow in it',
    ],
    [
      'a very long statement',
      'a.js',
      `function run(req) {\n  a = [${'1,'.repeat(2_000)}exec(req.query.dir)];\n}\n`,
      'line 2 is too long to follow a data flow in it',
    ],
    [
      'a function with very many statements',
      'a.js',
      `function run(req) {\n${'a();\n'.repeat(25_000)}${RUN}\n}\n`,
      'the function at line 1 is too long to follow a data flow to its end',
    ],
    [
      'the template of a Vue file that writes HTML',
      'a.vue',
      '<template><p v-html="a" /></template>\n<script setup>\nconst a = useRoute().query.a;\n</script>\n',
      'data flows into the HTML of its template are not followed',
    ],
    [
      'the template of a Svelte file that writes HTML',
      'a.svelte',
      '<script>\nexport let a;\n</script>\n{@html a}\n',
      'data flows into the HTML of its template are not followed',
    ],
    [
      'what stands beside a function on its line',
      'a.js',
      `function a() { b(); } exec('ls ' + process.argv[2]);\n`,
      'line 1 holds more than a data flow is followed in',
    ],
    ['another language', 'A.java', 'class A {}\n', 'data flows are not followed in this language'],
  ])('is named: %s', async (_name, path, text, reason) => {
    expect(await search(path, text)).toEqual({ flows: [], notRead: [{ path, reason }] });
  });

  it('is not named when no input and no dangerous call stands in it', async () => {
    const { notRead } = await search('a.js', `const a = [${'1,'.repeat(9_000)}1];\n`);
    expect(notRead).toEqual([]);
  });
});
