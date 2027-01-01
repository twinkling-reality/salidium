/** A result about a change names the edits it does not cover, and never reads as if there were none. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeChangeReview,
  buildSnapshot,
  createWorkingTreeOverlay,
  evaluateProposedPatch,
  exportConstraints,
  folderId,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  gateStatus,
  MAX_NOT_READ,
  notReadList,
  openSnapshot,
  selectAffectedTests,
} from '../index.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FILES = {
  'package.json': '{ "name": "made-up", "type": "module" }\n',
  'src/a.ts': 'export function a() {\n  return 1;\n}\n',
  'src/b.ts': 'export function b() {\n  return 2;\n}\n',
  'test/a.test.ts':
    "import { a } from '../src/a.ts';\nimport { it } from 'vitest';\nit('a', () => { a(); });\n",
  'test/b.test.ts':
    "import { b } from '../src/b.ts';\nimport { it } from 'vitest';\nit('b', () => { b(); });\n",
};

/** One byte in it is not UTF-8. */
const NOT_UTF8 = Buffer.from('export function a() {\n  return 3; // caf\xe9\n}\n', 'latin1');
const NEEDS_IT = [{ path: 'src/a.ts', reason: 'not UTF-8 text' }];

async function look(edits: Record<string, string | Buffer>, options: { git?: string } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-not-read-')));
  made.push(base);
  const root = join(base, 'repo');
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
  write(FILES);
  git('-C', root, 'add', '-A');
  git('-C', root, 'commit', '-q', '-m', 'first');
  write(edits);
  const built = await buildSnapshot({
    repoRoot: root,
    snapshotsRoot: join(base, 'snapshots'),
    repoId: folderId(root),
  });
  const baseSnapshot = openSnapshot(built.dir);
  if (options.git !== undefined) {
    writeFileSync(join(base, 'git'), options.git);
    chmodSync(join(base, 'git'), 0o755);
  }
  const workingTree = createWorkingTreeOverlay(
    root,
    baseSnapshot,
    options.git === undefined ? {} : { git: join(base, 'git') },
  );
  if (!workingTree) throw new Error('no overlay');
  const input = { sourceId: 'made-up', baseSnapshot, workingTree };
  return { input, review: analyzeChangeReview(input), tests: selectAffectedTests(input) };
}

const NO_STATUS = '#!/bin/sh\nfor a in "$@"; do [ "$a" = status ] && exit 1; done\nexec git "$@"\n';

describe('a review', () => {
  it('names an edit that it could not read, in every format', async () => {
    const { review } = await look({ 'src/a.ts': NOT_UTF8 });
    expect(review.summary.changedFiles).toBe(0);
    expect(review).toMatchObject({ dirty: true, notRead: NEEDS_IT });

    const markdown = formatChangeReviewMarkdown(review);
    expect(markdown).not.toMatch(/clean/);
    expect(markdown).toMatch(/src\/a\.ts.*not UTF-8 text/);

    const [run] = formatChangeReviewSarif(review).runs;
    expect(run.results).toMatchObject([
      {
        level: 'warning',
        message: { text: expect.stringMatching(/src\/a\.ts: not UTF-8 text/) },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' } } }],
      },
    ]);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([run.results[0]?.ruleId]);

    const constraints = exportConstraints(review);
    expect(constraints.notRead).toEqual(NEEDS_IT);
    expect(constraints.markdown).toMatch(/src\/a\.ts: not UTF-8 text/);
    expect(constraints.markdown).not.toMatch(/need no rules/);
  });

  it('names the line on which code is hidden together with a secret', async () => {
    const url = `postgres://shop:${['tulip', 'Meadow', '51'].join('')}`;
    const { review } = await look({
      'src/a.ts': `import { b } from './b.ts';\nexport const a = (): string => \`${url}\${b()}@db/x\`;\n`,
    });
    expect(review.summary.changedFiles).toBe(1);
    expect(review.notRead).toEqual([
      { path: 'src/a.ts', reason: 'code on line 2 is hidden here together with a secret' },
    ]);
  });

  it('is not clean when git status gave no answer', async () => {
    const { review, tests } = await look(
      { 'src/a.ts': 'export const a = 2;\n' },
      { git: NO_STATUS },
    );
    const unknown = [{ path: null, reason: expect.stringMatching(/not known/) }];
    expect(review).toMatchObject({ dirty: true, notRead: unknown });
    expect(formatChangeReviewMarkdown(review)).not.toMatch(/clean/);
    expect(formatChangeReviewSarif(review).runs[0].results).toHaveLength(1);
    expect(tests).toMatchObject({ notRead: unknown, summary: { reductionRatio: 0 } });
  });

  it('is clean when nothing was edited', async () => {
    const { review, tests } = await look({});
    expect(review).toMatchObject({ dirty: false, notRead: [] });
    expect(formatChangeReviewMarkdown(review)).toMatch(/\(clean\)/);
    expect(formatChangeReviewSarif(review).runs[0].results).toEqual([]);
    expect(exportConstraints(review).markdown).toMatch(/need no rules/);
    expect(tests).toMatchObject({ notRead: [], summary: { reductionRatio: 1 } });
  });

  it('leaves out data before code when there are too many files, and says how many', async () => {
    const data = Array.from({ length: 5_100 }, (_, n) => [`data/r${n}.json`, '{}\n']);
    const { review, input } = await look({
      ...Object.fromEntries(data),
      'src/a.ts': 'export function a() {\n  return 3;\n}\n',
      'src/new.ts': 'export function added() {\n  return 3;\n}\n',
    });
    const inFolder = input.workingTree.wrapSnapshot(input.baseSnapshot);
    // The same edits as two copies, which is what a range of commits is.
    const range = analyzeChangeReview({
      sourceId: 'made-up',
      baseSnapshot: input.baseSnapshot,
      afterSnapshot: {
        ...inFolder,
        manifest: {
          ...inFolder.manifest,
          files: [
            ...inFolder.manifest.files,
            ...data.slice(0, 102).map(([path = '']) => ({
              path: `more/${path}`,
              size: 3,
              lines: 1,
              sha256: '0',
              blob: '0',
              redactions: [],
            })),
          ],
        },
      },
    });
    for (const one of [review, range]) {
      const seen = one.changedFiles.map((file) => file.path);
      expect(seen).toHaveLength(5_000);
      expect(seen).toEqual(expect.arrayContaining(['src/a.ts', 'src/new.ts']));
      expect(seen).toEqual([...seen].sort());
      expect(one.notRead).toHaveLength(MAX_NOT_READ);
      expect(one.notRead.at(-1)?.reason).toMatch(/over the limit of 5,000 .*and 2 more\)/);
      expect(gateStatus(false, one.notRead)).toBe('incomplete');
    }
    // What follows the names in the files takes as many of them.
    expect(review.changedFiles.at(-1)).toMatchObject({
      path: 'src/new.ts',
      modifiedSymbols: [{ name: 'added' }],
    });
  }, 60_000);
});

describe('the affected tests', () => {
  it('promise no reduction when an edit was not read', async () => {
    const { tests } = await look({
      'src/a.ts': NOT_UTF8,
      'src/b.ts': 'export function b() {\n  return 3;\n}\n',
    });
    expect(tests.notRead).toEqual(NEEDS_IT);
    expect(tests.summary.reductionRatio).toBe(0);
    expect([...tests.provedTests, ...tests.heuristicTests].map((t) => t.path)).toEqual([
      'test/b.test.ts',
    ]);
  });

  it('are not touched by a picture', async () => {
    const { tests } = await look({
      'logo.png': Buffer.from([0x89, 0, 1]),
      'src/b.ts': 'export function b() {\n  return 3;\n}\n',
    });
    expect(tests.notRead).toMatchObject([{ path: 'logo.png' }]);
    expect(tests.summary.reductionRatio).toBe(0.5);
  });
});

describe('a proposed patch', () => {
  const patch =
    '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,3 +1,3 @@\n export function b() {\n-  return 2;\n+  return 4;\n }\n';

  it('is not allowed without a word when an edit in the folder was not read', async () => {
    const { input } = await look({ 'src/a.ts': NOT_UTF8 });
    const result = evaluateProposedPatch({ ...input, patch });
    expect(result).toMatchObject({ ok: true, notRead: NEEDS_IT });
    expect(result.verdict).not.toBe('allow');
    expect(result.reasons.join(' ')).toMatch(/not read/);
    expect(result.reasons.join(' ')).not.toMatch(/passes/);
  });

  it('is not held up by a picture', async () => {
    const plain = await look({});
    const before = evaluateProposedPatch({ ...plain.input, patch });
    const { input } = await look({ 'logo.png': Buffer.from([0x89, 0, 1]) });
    const result = evaluateProposedPatch({ ...input, patch });
    expect(result).toMatchObject({ verdict: before.verdict, reasons: before.reasons });
    expect(result.notRead).toMatchObject([{ path: 'logo.png' }]);
  });
});

describe('a gate', () => {
  const picture = { path: 'docs/logo.png', reason: 'not UTF-8 text' };

  it('says pass only when it looked at everything that may hold code', () => {
    expect(gateStatus(false, [])).toBe('pass');
    expect(gateStatus(false, [picture])).toBe('pass');
    expect(gateStatus(false, [picture, ...NEEDS_IT])).toBe('incomplete');
    expect(gateStatus(false, [{ path: 'node_modules', reason: 'a link' }])).toBe('pass');
    expect(gateStatus(false, [{ path: null, reason: 'not known' }])).toBe('incomplete');
    expect(gateStatus(true, NEEDS_IT)).toBe('fail');
  });

  it('names what may hold code first', () => {
    expect(notReadList([picture, ...NEEDS_IT])).toEqual([...NEEDS_IT, picture]);
  });
});
