/**
 * An edit that Salidium could not read, or a `git status` that gave no answer, is named by every
 * command and tool, and no gate passes over it in silence.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInvariantsCommand, runReviewCommand, runTestsCommand } from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { runVerifyCommand } from './verify.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOT_UTF8 = Buffer.from('export function a() {\n  return 3; // caf\xe9\n}\n', 'latin1');
const PICTURE = Buffer.from([0x89, 0, 1]);

function repo(edits: Record<string, string | Buffer>): { root: string; home: string } {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-cli-not-read-')));
  made.push(base);
  const root = join(base, 'made-up');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd: base,
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const write = (files: Record<string, string | Buffer>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  git('init', '-q', '-b', 'main', root);
  write({
    'src/a.ts': 'export function a() {\n  return 1;\n}\n',
    'test/a.test.ts':
      "import { a } from '../src/a.ts';\nimport { it } from 'vitest';\nit('a', a);\n",
  });
  git('-C', root, 'add', '-A');
  git('-C', root, 'commit', '-q', '-m', 'first');
  write(edits);
  return { root, home: join(base, 'home') };
}

type Command = typeof runVerifyCommand;

async function run(command: Command, r: { root: string; home: string }, ...argv: string[]) {
  let text = '';
  const add = (more: string): void => {
    text += more;
  };
  const io = { out: add, err: add };
  const code = await command([command.name, r.root, ...argv], { home: r.home, cwd: r.root, io });
  return { code, text };
}

const GATES = ['--fail-on-invariant', '--fail-on-risk=high'];
const NAMED = /src\/a\.ts: not UTF-8 text/;

describe('an edit that could not be read', () => {
  it('leaves verify incomplete', async () => {
    const r = repo({ 'src/a.ts': NOT_UTF8 });
    const { code, text } = await run(runVerifyCommand, r, ...GATES);
    expect(text).toMatch(/Status: INCOMPLETE/);
    expect(text).toMatch(NAMED);
    expect(text).not.toMatch(/PASS/);
    expect(code).toBe(3);

    const json = await run(runVerifyCommand, r, '--json');
    expect(json.code).toBe(3);
    expect(JSON.parse(json.text)).toMatchObject({
      ok: false,
      status: 'incomplete',
      notRead: [{ path: 'src/a.ts', reason: 'not UTF-8 text' }],
    });
  });

  it('does not hide a rule that is broken', async () => {
    const r = repo({
      'src/a.ts': NOT_UTF8,
      'src/b.ts': "import { x } from './ui/x.ts';\nexport const b = x;\n",
      'src/ui/x.ts': 'export const x = 1;\n',
      '.salidium/invariants.json': JSON.stringify([
        {
          id: 'no-ui',
          kind: 'layer-boundary',
          severity: 'must',
          description: 'x',
          fromPrefix: 'src/b.ts',
          forbiddenTargetPrefixes: ['src/ui'],
        },
      ]),
    });
    const { code, text } = await run(runVerifyCommand, r, ...GATES);
    expect(text).toMatch(/Status: FAIL/);
    expect(text).toMatch(NAMED);
    expect(code).toBe(1);
  });

  it('is named by review, and ends it with 3 only where a gate was asked for', async () => {
    const r = repo({ 'src/a.ts': NOT_UTF8 });
    const plain = await run(runReviewCommand, r);
    expect(plain.text).toMatch(/working tree/);
    expect(plain.text).toMatch(NAMED);
    expect(plain.code).toBe(0);
    for (const format of ['text', 'markdown', 'sarif', 'json']) {
      const { code, text } = await run(runReviewCommand, r, `--format=${format}`, ...GATES);
      expect({ format, code }).toEqual({ format, code: 3 });
      expect(text).toMatch(/src\/a\.ts/);
      expect(text).toMatch(/not UTF-8 text/);
    }
  });

  it('takes the promise of fewer tests back', async () => {
    const { text, code } = await run(runTestsCommand, repo({ 'src/a.ts': NOT_UTF8 }));
    expect(text).toMatch(NAMED);
    expect(text).not.toMatch(/100%/);
    expect(text).toMatch(/run all/);
    expect(code).toBe(0);
  });

  it('stops no gate when it is a picture, and is still named', async () => {
    const r = repo({ 'docs/logo.png': PICTURE });
    const { code, text } = await run(runVerifyCommand, r, ...GATES);
    expect(text).toMatch(/Status: PASS/);
    expect(text).toMatch(/docs\/logo\.png: not UTF-8 text/);
    expect(code).toBe(0);
    expect((await run(runReviewCommand, r, ...GATES)).code).toBe(0);
  });
});

describe('a rule that names a folder without files', () => {
  it('is named by verify and review, and stops no gate for that', async () => {
    const rule = {
      id: 'no-ui',
      kind: 'layer-boundary',
      severity: 'must',
      description: 'x',
      fromPrefix: 'src',
      forbiddenTargetPrefixes: ['ui'],
    };
    const from = { ...rule, id: 'soft', severity: 'should', fromPrefix: 'lib' };
    const r = repo({ '.salidium/invariants.json': JSON.stringify([rule, from]) });
    const named = /Rules: These rules name a folder without files: no-ui \(ui\), soft \(lib\)/;
    for (const command of [runVerifyCommand, runReviewCommand]) {
      const { code, text } = await run(command, r, ...GATES);
      expect(text).toMatch(named);
      expect(code).toBe(0);
    }
    expect((await run(runReviewCommand, r, '--format=markdown')).text).toMatch(/no-ui \(ui\)/);
  });
});

describe('a rules file', () => {
  const inner = 'packages/a/.salidium/invariants.json';

  it('that is not at the top is named once as not used', async () => {
    const r = repo({ [inner]: '[]' });
    const check: Command = (argv, options) =>
      runInvariantsCommand(['invariants', 'check', ...argv.slice(1)], options);
    for (const command of [runVerifyCommand, runReviewCommand, check]) {
      const { code, text } = await run(command, r, ...(command === check ? [] : GATES));
      expect(text.split(`${inner} is not used`)).toHaveLength(2);
      expect(code).toBe(0);
    }
  });

  it('may begin with a byte order mark', async () => {
    const r = repo({ '.salidium/invariants.json': `\uFEFF${JSON.stringify([])}` });
    const { code, text } = await run(runVerifyCommand, r, ...GATES);
    expect(text).toMatch(/Status: PASS/);
    expect(code).toBe(0);
  });
});

describe('the JSON of review', () => {
  it.each([
    [{ 'src/a.ts': 'export function a() {\n  return 2;\n}\n' }, 'pass', 0],
    [{ 'src/a.ts': NOT_UTF8 }, 'incomplete', 3],
  ])('holds the status: %#', async (edits, status, code) => {
    const answer = await run(runReviewCommand, repo(edits), '--json', ...GATES);
    expect(JSON.parse(answer.text)).toMatchObject({
      status,
      gates: { failOnInvariant: true, failOnRisk: 'high' },
    });
    expect(answer.code).toBe(code);
  });
});

describe('what the search for data flows left out of a changed file', () => {
  const edits = { 'src/A.java': 'class A {}\n' };
  const NOT_SEARCHED = /src\/A\.java: data flows are not followed in this language/;

  it('leaves the gate on data flows incomplete, and no other gate', async () => {
    const r = repo(edits);
    const asked = await run(runVerifyCommand, r, '--fail-on-dataflow');
    expect(asked.text).toMatch(/Status: INCOMPLETE/);
    expect(asked.text).toMatch(NOT_SEARCHED);
    expect(asked.code).toBe(3);
    const other = await run(runVerifyCommand, r, ...GATES);
    expect(other.text).toMatch(/Status: PASS/);
    expect(other.code).toBe(0);
  });

  it('is named without a gate too', async () => {
    const r = repo(edits);
    for (const command of [runVerifyCommand, runReviewCommand]) {
      const { code, text } = await run(command, r);
      expect(text).toMatch(NOT_SEARCHED);
      expect(code).toBe(0);
    }
    const markdown = await run(runReviewCommand, r, '--format=markdown');
    expect(markdown.text).toMatch(NOT_SEARCHED);
  });

  it('leaves the gate on data flows of a patch incomplete', async () => {
    const r = repo({
      'edit.patch': '--- /dev/null\n+++ b/src/B.java\n@@ -0,0 +1 @@\n+class B {}\n',
    });
    const patch = `--patch=${join(r.root, 'edit.patch')}`;
    expect((await run(runVerifyCommand, r, patch)).code).toBe(0);
    const asked = await run(runVerifyCommand, r, patch, '--fail-on-dataflow');
    expect(asked.text).toMatch(/src\/B\.java: data flows are not followed in this language/);
    expect(asked.code).toBe(3);
  });
});

describe('a git status that gives no answer', () => {
  it('is not the same as no edits', async () => {
    const r = repo({ 'src/a.ts': 'export const a = 2;\n' });
    // More filters than are switched off one by one, so `git status` is not started.
    const many = Array.from({ length: 1_000 }, (_, n) => `[filter "f${n}"]\n\tclean = cat\n`);
    writeFileSync(join(r.root, '.git/config'), many.join(''), { flag: 'a' });
    const verify = await run(runVerifyCommand, r, ...GATES);
    expect(verify.text).toMatch(/Status: INCOMPLETE/);
    expect(verify.text).toMatch(/not known which files were edited/);
    expect(verify.code).toBe(3);
    expect((await run(runReviewCommand, r)).text).toMatch(/not known which files were edited/);
    expect((await run(runTestsCommand, r)).text).toMatch(/not known which files were edited/);
  });
});

describe('the tools for an agent', () => {
  const call = async (r: { root: string; home: string }, name: string, args = {}) => {
    const answer = (await handleEngineMcpToolCall(1, name, args, r.home, r.root)) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    };
    expect(answer.result.isError).toBe(false);
    return answer.result.structuredContent;
  };
  const notRead = [{ path: 'src/a.ts', reason: 'not UTF-8 text' }];
  const patch =
    '--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -3,1 +3,1 @@\n-it(\'a\', a);\n+it("a", a);\n';

  it('name it too', async () => {
    const r = repo({ 'src/a.ts': NOT_UTF8 });
    expect(await call(r, 'change_review')).toMatchObject({ review: { dirty: true, notRead } });
    expect(await call(r, 'verify_change')).toMatchObject({
      ok: false,
      status: 'incomplete',
      notRead,
    });
    expect(await call(r, 'verify_change', { patch })).toMatchObject({
      ok: false,
      status: 'incomplete',
      notRead,
    });
    expect(await call(r, 'affected_tests')).toMatchObject({
      report: { notRead, summary: { reductionRatio: 0 } },
    });
    expect(await call(r, 'check_patch', { patch })).toMatchObject({
      result: { notRead, verdict: 'warn' },
    });
    expect(await call(r, 'export_constraints')).toMatchObject({ constraints: { notRead } });
  });

  it.each([
    ['verify_change', { base: 'HEAD' }, 'has no argument "base"'],
    ['verify_change', { fail_on_invariant: true }, 'It has: cwd, baseRef, headRef'],
    ['verify_change', { failOnInvariant: 'true' }, '"failOnInvariant" has to be true or false'],
    ['verify_change', { failOnDataflow: 1 }, '"failOnDataflow" has to be true or false'],
    ['verify_change', { failOnRisk: true }, '"failOnRisk" has to be a text'],
    ['verify_change', { baseRef: ['HEAD'] }, '"baseRef" has to be a text'],
    ['verify_change', { headRef: 'HEAD' }, 'needs the base ref'],
    ['check_patch', { patch, prefix: 'src' }, 'has no argument "prefix"'],
    ['change_review', { base_ref: 'HEAD' }, 'has no argument "base_ref"'],
  ])('refuse what they would not look at: %s %j', async (name, args, said) => {
    const r = repo({});
    const answer = await handleEngineMcpToolCall(1, name, args, r.home, r.root);
    expect(answer).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(answer).replaceAll('\\"', '"')).toContain(said);
  });

  it('name what was not searched for data flows, and are incomplete where that was asked for', async () => {
    const r = repo({ 'src/A.java': 'class A {}\n' });
    const left = [{ path: 'src/A.java', reason: 'data flows are not followed in this language' }];
    expect(await call(r, 'verify_change')).toMatchObject({
      status: 'pass',
      review: { dataflowNotRead: left },
    });
    expect(await call(r, 'verify_change', { failOnDataflow: true })).toMatchObject({
      ok: false,
      status: 'incomplete',
      notRead: left,
    });
  });

  it('say pass when everything was looked at', async () => {
    const r = repo({ 'src/a.ts': 'export function a() {\n  return 2;\n}\n' });
    const pass = { ok: true, status: 'pass', notRead: [] };
    expect(await call(r, 'verify_change')).toMatchObject(pass);
    const given = { failOnInvariant: false, failOnRisk: null, baseRef: undefined, maxHops: 3 };
    expect(await call(r, 'verify_change', given)).toMatchObject(pass);
  });

  const rules = (severity: string) =>
    repo({
      'src/b.ts': "import { x } from './ui/x.ts';\nexport const b = x;\n",
      'src/ui/x.ts': 'export const x = 1;\n',
      '.salidium/invariants.json': JSON.stringify([
        {
          id: 'no-ui',
          kind: 'layer-boundary',
          severity,
          description: 'x',
          fromPrefix: 'src/b.ts',
          forbiddenTargetPrefixes: ['src/ui'],
        },
      ]),
    });

  it('judge the must rules where no gate was asked for, and say which gates ran', async () => {
    const must = rules('must');
    const patch =
      '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -2,1 +2,1 @@\n-export const b = x;\n+export const b = [x];\n';
    for (const [args, first] of [
      [{}, []],
      [{ patch }, ['patch']],
    ] as const) {
      expect(await call(must, 'verify_change', args)).toMatchObject({
        ok: false,
        status: 'fail',
        gates: { ran: [...first, 'must rules'], asked: false },
      });
      expect(await call(must, 'verify_change', { ...args, failOnRisk: 'high' })).toMatchObject({
        gates: { ran: [...first, 'risk'], asked: true },
      });
    }
    expect(await call(must, 'verify_change', { failOnInvariant: false })).toMatchObject({
      ok: true,
      gates: { ran: [], asked: true },
    });
    const should = rules('should');
    expect(await call(should, 'verify_change')).toMatchObject({
      ok: true,
      status: 'pass',
      summary: { invariantViolations: 1 },
      gates: { ran: ['must rules'], asked: false },
    });
    expect(
      await call(should, 'verify_change', { failOnInvariant: true, failOnDataflow: true }),
    ).toMatchObject({ ok: false, status: 'fail', gates: { ran: ['rules', 'data flows'] } });
  });

  it('do so in the terminal with a sentence below the status', async () => {
    const { code, text } = await run(runVerifyCommand, rules('must'));
    expect(code).toBe(0);
    expect(text.split('\n')[1]).toBe(
      '  1 rule is broken, and no gate on rules was asked for (--fail-on-invariant).',
    );
    const asked = await run(runVerifyCommand, rules('must'), '--fail-on-invariant');
    expect(asked.code).toBe(1);
    expect(asked.text).not.toMatch(/no gate/);
  });
});
