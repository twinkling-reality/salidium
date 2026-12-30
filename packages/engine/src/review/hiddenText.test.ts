import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { selectAffectedTests } from '../graph/affected-tests.ts';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { analyzeChangeReview } from './change-review.ts';
import { evaluateProposedPatch } from './patch-check.ts';
import { snapshotChanges } from './snapshotChanges.ts';

/*
 * What a check says about a file in which something is hidden. The secrets are made up and put
 * together from parts, so that no scanner takes this file for one that holds a secret.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-hidden-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const snapshotsRoot = join(root, 'snapshots');

const secret = (tail: string): string => ['tulip', 'Meadow', tail].join('');

let made = 0;
/** A repository with one commit for each set of files, and the copies of them. */
async function commits(...steps: Record<string, string | null>[]): Promise<OpenSnapshot[]> {
  const repoId = (++made).toString(16).padStart(16, '0');
  const repo = join(root, `repo${made}`);
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const out: OpenSnapshot[] = [];
  for (const files of steps) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      if (text === null) rmSync(join(repo, path));
      else writeFileSync(join(repo, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'step');
    out.push(openSnapshot((await buildSnapshot({ repoRoot: repo, snapshotsRoot, repoId })).dir));
  }
  return out;
}

const patchOf = (path: string, ...lines: string[]): string =>
  [`--- a/${path}`, `+++ b/${path}`, ...lines, ''].join('\n');

describe('a patch beside a hidden value', () => {
  it('applies when its unchanged lines are the ones of the file on disk', async () => {
    const key = `export const apiPassword = '${secret('31')}';`;
    const [base] = await commits({
      'src/pay.ts': `${key}\nexport const LIMIT = 1;\n`,
      'deploy/app.yaml': `name: shop\npassword: ${secret('32')}\nport: 80\n`,
    });
    const check = (patch: string) =>
      evaluateProposedPatch({ sourceId: 'shop', patch, baseSnapshot: base as OpenSnapshot });

    const code = check(
      patchOf(
        'src/pay.ts',
        '@@ -1,2 +1,2 @@',
        ` ${key}`,
        '-export const LIMIT = 1;',
        '+export const LIMIT = 2;',
      ),
    );
    expect(code.reasons.join(' ')).not.toMatch(/mismatch/);
    expect(code.ok).toBe(true);
    expect(code.verdict).not.toBe('block');
    expect(code.appliedFiles).toEqual([
      { path: 'src/pay.ts', status: 'modified', addedLines: 1, removedLines: 1 },
    ]);
    expect(JSON.stringify(code)).not.toContain(secret('31'));

    const settings = check(
      patchOf(
        'deploy/app.yaml',
        '@@ -1,3 +1,4 @@',
        ' name: shop',
        ` password: ${secret('32')}`,
        '+region: eu',
        ' port: 80',
      ),
    );
    expect(settings).toMatchObject({ ok: true, verdict: 'allow' });

    // A patch written from what Salidium printed holds the marker instead.
    const shown = (base as OpenSnapshot).read('src/pay.ts')?.text.split('\n')[0] as string;
    expect(shown).toContain('[redacted: ');
    expect(
      check(patchOf('src/pay.ts', '@@ -1,1 +1,2 @@', ` ${shown}`, '+export const B = 1;')).ok,
    ).toBe(true);
  });

  it('is refused when the visible part of such a line is another one', async () => {
    const [base] = await commits({
      'src/pay.ts': `export const apiPassword = '${secret('33')}';\nexport const LIMIT = 1;\n`,
    });
    const check = (line: string) =>
      evaluateProposedPatch({
        sourceId: 'shop',
        patch: patchOf(
          'src/pay.ts',
          '@@ -1,2 +1,3 @@',
          ` ${line}`,
          ' export const LIMIT = 1;',
          '+export const B = 1;',
        ),
        baseSnapshot: base as OpenSnapshot,
      });
    const other = check(`export const otherPassword = '${secret('33')}';`);
    expect(other).toMatchObject({ ok: false, verdict: 'block' });
    expect(other.reasons).toEqual(['Hunk context mismatch in src/pay.ts near line 1.']);
    // A wrong guess gets the same answer as the right one, so nobody can try values out here.
    const guess = check(`export const apiPassword = '${secret('99')}';`);
    const right = check(`export const apiPassword = '${secret('33')}';`);
    expect(guess).toMatchObject({ ok: right.ok, verdict: right.verdict, reasons: right.reasons });
    expect(JSON.stringify(guess)).not.toContain(secret('33'));
  });
});

describe('what differs between two commits', () => {
  const HEADER = `${'-'.repeat(5)}BEGIN PRIVATE ${'KEY'}${'-'.repeat(5)}`;
  const between = (before: OpenSnapshot | undefined, after: OpenSnapshot | undefined) => {
    const pair = { baseSnapshot: before as OpenSnapshot, afterSnapshot: after as OpenSnapshot };
    return {
      changes: snapshotChanges(pair.baseSnapshot, pair.afterSnapshot),
      review: analyzeChangeReview({ sourceId: 'shop', ...pair }),
      tests: selectAffectedTests({ sourceId: 'shop', ...pair }),
    };
  };

  it('is seen below a line that only mentions a private key header', async () => {
    const upload = (command: string) =>
      [
        "import { exec } from 'node:child_process';",
        `const PREFIX = '${HEADER}';`,
        'export const isKey = (text: string): boolean => text.startsWith(PREFIX);',
        'export function upload(req: { body: { file: string } }): void {',
        `  exec(${command});`,
        '}',
        '',
      ].join('\n');
    const [before, after] = await commits(
      { 'src/upload.ts': upload("'ls'") },
      { 'src/upload.ts': upload("'convert ' + req.body.file") },
    );
    const { changes, review } = between(before, after);
    expect(after?.read('src/upload.ts')?.text).toContain("exec('convert ' + req.body.file)");
    expect(changes).toEqual({ paths: ['src/upload.ts'], notRead: [] });
    expect(review.summary.changedFiles).toBe(1);
    expect(review.dataflowFindings?.map((f) => f.severity)).toEqual(['high']);
  });

  it('counts when it is inside a hidden value, and says that nobody read it', async () => {
    const pay = (tail: string) =>
      `export const apiPassword = '${secret(tail)}';\nexport const pay = (): number => 1;\n`;
    const [before, after] = await commits(
      { 'src/pay.ts': pay('41'), 'src/other.ts': pay('42') },
      { 'src/pay.ts': pay('43') },
    );
    expect(before?.read('src/pay.ts')).toEqual(after?.read('src/pay.ts'));
    const { changes, review, tests } = between(before, after);
    expect(changes).toEqual({
      paths: ['src/pay.ts'],
      notRead: [{ path: 'src/pay.ts', reason: 'the change is inside a value that is hidden here' }],
    });
    expect(review.dirty).toBe(true);
    expect(review.changedFiles).toMatchObject([
      { path: 'src/pay.ts', status: 'modified', addedLines: 0, removedLines: 0 },
    ]);
    expect(tests.changedFiles).toEqual(['src/pay.ts']);
    expect([review.notRead, tests.notRead]).toEqual([changes.notRead, changes.notRead]);

    const check = (tail: string) =>
      evaluateProposedPatch({
        sourceId: 'shop',
        baseSnapshot: before as OpenSnapshot,
        patch: patchOf(
          'src/pay.ts',
          '@@ -1,1 +1,1 @@',
          `-export const apiPassword = '${secret('41')}';`,
          `+export const apiPassword = '${secret(tail)}';`,
        ),
      });
    expect(check('45')).toMatchObject({ ok: true, verdict: 'warn' });
    expect(check('45').reasons.join(' ')).toMatch(/not checked/);
  });

  it('names the line on which code was hidden together with a secret', async () => {
    const connect = (call: string) =>
      `import { open } from './vault';\nexport const url = (id: string): string =>\n  \`postgres://shop:${secret('44')}\${${call}}@db/shop\`;\n`;
    const [before, after] = await commits(
      { 'src/db.ts': 'export {};\n' },
      { 'src/db.ts': connect('open(id)') },
    );
    expect(after?.read('src/db.ts')?.text).not.toContain('open(id)');
    expect(between(before, after).changes).toEqual({
      paths: ['src/db.ts'],
      notRead: [
        { path: 'src/db.ts', reason: 'code on line 3 is hidden here together with a secret' },
      ],
    });
  });

  it('names a changed file that the copy leaves out, and only then', async () => {
    const [before, same, after] = await commits(
      {
        'src/main.ts': 'export const A = 1;\n',
        'src/secrets/vault.ts': 'export const load = 1;\n',
        'src/old.pem': 'a\n',
        'logo.png': '\0a',
      },
      { 'src/main.ts': 'export const A = 2;\n' },
      {
        'src/secrets/vault.ts': 'export const load = 2;\n',
        'src/old.pem': null,
        'src/main.ts': 'export const A = 3;\0\n',
      },
    );
    expect(between(before, same).changes).toEqual({ paths: ['src/main.ts'], notRead: [] });
    // `src/main.ts` was not deleted. It is there and holds a byte that no text file has.
    expect(between(same, after).changes).toEqual({
      paths: [],
      notRead: [
        { path: 'src/main.ts', reason: 'not UTF-8 text' },
        {
          path: 'src/secrets/vault.ts',
          reason: 'held back, because its name or folder says that it may hold secrets',
        },
        { path: 'src/old.pem', reason: 'deleted, and it was not read before' },
      ],
    });
  });
});
