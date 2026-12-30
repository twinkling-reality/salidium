/**
 * The rules file of a repository, and what a gate says when it cannot use it. A file that is broken or
 * gone is never the same as a repository without rules, and a change is checked with the rules that
 * were there before it.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { folderId } from '../repo/registry.ts';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { analyzeChangeReview } from '../review/change-review.ts';
import { gateStatus } from '../review/notRead.ts';
import { evaluateProposedPatch } from '../review/patch-check.ts';
import { parseInvariantConfig, readRepoRules, verifyInvariants } from './registry.ts';

const RULES = '.salidium/invariants.json';
const rule = {
  id: 'CORE-NO-UI',
  kind: 'layer-boundary',
  severity: 'must',
  fromPrefix: 'src/core',
  forbiddenTargetPrefixes: ['src/ui'],
};
const file = (...rules: object[]): string => `${JSON.stringify({ version: 1, rules }, null, 2)}\n`;
const clean = {
  'src/core/a.ts': 'export function a() {\n  return 1;\n}\n',
  'src/ui/b.ts': 'export function b() {\n  return 2;\n}\n',
};
const bad = {
  'src/core/a.ts': "import { b } from '../ui/b.ts';\nexport function a() {\n  return b();\n}\n",
};

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One commit for each set of files. A file with the value null is deleted. */
async function commits(...steps: Record<string, string | null>[]): Promise<OpenSnapshot[]> {
  const work = mkdtempSync(join(tmpdir(), 'salidium-rules-'));
  made.push(work);
  const repo = join(work, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { stdio: 'pipe' },
    );
  git('init', '-q');
  const out: OpenSnapshot[] = [];
  for (const step of steps) {
    for (const [path, text] of Object.entries(step)) {
      if (text === null) rmSync(join(repo, path));
      else {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'step');
    const built = await buildSnapshot({
      repoRoot: repo,
      snapshotsRoot: join(work, 'snaps'),
      repoId: folderId(repo),
    });
    out.push(openSnapshot(built.dir));
  }
  return out;
}

const review = ([before, after]: OpenSnapshot[]) =>
  analyzeChangeReview({
    sourceId: 'x',
    baseSnapshot: before as OpenSnapshot,
    afterSnapshot: after as OpenSnapshot,
  }).invariantReport;

describe('a rules file that cannot be used', () => {
  it.each([
    ['a trailing comma', file(rule).replace(/\n {2}\]/, ',\n  ]'), /not valid JSON/],
    ['an unknown kind', file(rule, { id: 'X', kind: 'no-cycles' }), /"X".*"no-cycles"/],
    ['too much text', file({ ...rule, description: 'x'.repeat(200_001) }), /200,000 characters/],
    ['no text that can be read', 'caf\u0000e', /not text|could not be read/],
  ])('is not the same as no rules: %s', async (_name, text, reason) => {
    const [snapshot] = await commits({ ...clean, [RULES]: text });
    const found = readRepoRules(snapshot as OpenSnapshot);
    expect(found).toMatchObject({ state: 'unusable', reason: expect.stringMatching(reason) });
  });

  it.each([
    [{ maxSubsystemFanIn: 10, maxSymbolFanIn: '0' }, 'maxSymbolFanIn'],
    [{ maxSubsystemFanIn: 10, maxSubsystemFanOut: 1.5 }, 'maxSubsystemFanOut'],
    [{ maxSubsystemFanIn: -1, maxSymbolFanIn: 3 }, 'maxSubsystemFanIn'],
    [{ maxSubsystemFanIn: 10, archDepth: '3' }, 'archDepth'],
    [{ kind: 'zero-cycles', archDepth: 9 }, 'archDepth'],
  ])('has a number that is none: %j', (fields, name) => {
    const found = parseInvariantConfig([{ id: 'N', kind: 'coupling-threshold', ...fields }]);
    expect(found).toEqual({ ok: false, error: expect.stringContaining(name) });
  });

  it('leaves a repository without a rules file as it is', async () => {
    const steps = await commits(clean, bad);
    expect(readRepoRules(steps[0] as OpenSnapshot)).toEqual({ state: 'absent' });
    expect(review(steps)).toBeUndefined();
  });

  it('is named by a review, and the rules from before the change still hold', async () => {
    const report = review(
      await commits({ ...clean, [RULES]: file(rule) }, { ...bad, [RULES]: '{' }),
    );
    expect(report?.violations.map((v) => v.ruleId)).toEqual(['CORE-NO-UI']);
    expect(report?.notRead).toEqual([
      { path: RULES, reason: expect.stringContaining('not valid JSON') },
    ]);
  });

  it('stops the gate when it was broken before the change already', async () => {
    const report = review(await commits({ ...clean, [RULES]: '{' }, bad));
    expect(report?.totalRules).toBe(0);
    expect(gateStatus(false, report?.notRead ?? [])).toBe('incomplete');
  });

  it('may be repaired by a change', async () => {
    const report = review(await commits({ ...clean, [RULES]: '{' }, { [RULES]: file(rule) }));
    expect(report).toMatchObject({ passed: 1, notRead: [] });
    expect(report?.rulesChange?.text).toMatch(/could not be used before/);
  });
});

describe('a change of the rules', () => {
  it('cannot delete the rule that stops it', async () => {
    const report = review(
      await commits({ ...clean, [RULES]: file(rule) }, { ...bad, [RULES]: null }),
    );
    expect(report?.violations.map((v) => v.ruleId)).toEqual(['CORE-NO-UI']);
    expect(report?.notRead).toEqual([{ path: RULES, reason: expect.stringMatching(/deleted/) }]);
  });

  it.each([
    ['takes the rule out', file(), { removed: ['CORE-NO-UI'], changed: [], added: [] }],
    [
      'makes the rule harmless',
      file({ ...rule, forbiddenTargetPrefixes: ['src/other'] }),
      { removed: [], changed: ['CORE-NO-UI'], added: [] },
    ],
    [
      'puts another in its place',
      file({ ...rule, id: 'NEW', forbiddenTargetPrefixes: ['src/other'] }),
      { removed: ['CORE-NO-UI'], changed: [], added: ['NEW'] },
    ],
  ])('is checked with the old rule when it %s', async (_name, text, change) => {
    const report = review(
      await commits({ ...clean, [RULES]: file(rule) }, { ...bad, [RULES]: text }),
    );
    expect(report?.mustFailed).toBe(1);
    expect(report?.violations.map((v) => v.ruleId)).toEqual(['CORE-NO-UI']);
    expect(report?.rulesChange).toMatchObject(change);
    expect(report?.notRead).toEqual([]);
  });

  it('says nothing when only the time in the file is another one', async () => {
    const report = review(
      await commits(
        { ...clean, [RULES]: file(rule) },
        { [RULES]: JSON.stringify({ version: 1, generatedAt: 'later', rules: [rule] }) },
      ),
    );
    expect(report?.rulesChange).toBeUndefined();
    expect(report?.totalRules).toBe(1);
  });

  it('may follow a folder that gets another name', async () => {
    const report = review(
      await commits(
        { ...clean, [RULES]: file(rule) },
        {
          'src/core/a.ts': null,
          'src/kernel/a.ts': clean['src/core/a.ts'],
          [RULES]: file({ ...rule, fromPrefix: 'src/kernel' }),
        },
      ),
    );
    expect(report).toMatchObject({ passed: 1, unverified: 0, notRead: [] });
  });

  const inCore = clean['src/core/a.ts'];
  const inUi = clean['src/ui/b.ts'];
  const usesView = "import { b } from '../view/b.ts';\nexport const a = b;\n";
  const uiIsView = { 'src/ui/b.ts': null, 'src/view/b.ts': inUi, 'src/core/a.ts': usesView };

  it.each([
    ['is left as it was', file(rule)],
    ['names a third folder', file({ ...rule, forbiddenTargetPrefixes: ['src/other'] })],
    ['is taken out', file()],
  ])(
    'is not needed to get around a rule: a forbidden folder has another name, and the rule %s',
    async (_name, text) => {
      const report = review(
        await commits({ ...clean, [RULES]: file(rule) }, { ...uiIsView, [RULES]: text }),
      );
      expect(report?.notRead).toEqual([
        { path: null, reason: expect.stringMatching(/src\/ui is src\/view now/) },
      ]);
    },
  );

  it('follows a forbidden folder that gets another name, and does not mind one that is gone', async () => {
    const text = file({ ...rule, forbiddenTargetPrefixes: ['src/view'] });
    const [before, moved, gone] = await commits(
      { ...clean, [RULES]: file(rule) },
      { ...uiIsView, [RULES]: text },
      { 'src/view/b.ts': null, 'src/core/a.ts': inCore },
    );
    const followed = review([before as OpenSnapshot, moved as OpenSnapshot]);
    expect(followed).toMatchObject({ mustFailed: 1, notRead: [] });
    expect(review([moved as OpenSnapshot, gone as OpenSnapshot])).toMatchObject({
      passed: 1,
      notRead: [],
    });
  });

  it('follows a forbidden folder whose files went to several places', async () => {
    const texts = [1, 2, 3].map((n) => `export function b${n}() {\n  return ${n};\n}\n`);
    const [before, after] = await commits(
      {
        'src/core/a.ts': inCore,
        [RULES]: file(rule),
        ...Object.fromEntries(texts.map((text, i) => [`src/ui/b${i}.ts`, text])),
      },
      {
        'src/core/a.ts': "import { b1 } from '../two/b1.ts';\nexport const a = b1;\n",
        'src/ui/b0.ts': null,
        'src/ui/b1.ts': null,
        'src/ui/b2.ts': null,
        'src/one/b0.ts': texts[0] as string,
        'src/two/b1.ts': texts[1] as string,
        'src/three/b2.ts': texts[2] as string,
      },
    );
    expect(review([before as OpenSnapshot, after as OpenSnapshot])?.notRead).toEqual([
      { path: null, reason: expect.stringMatching(/src\/ui is src\/one and src\/t\w+ now/) },
    ]);
  });

  it('does not count when a forbidden folder has no files and a changed import may lead there', async () => {
    const unclear = "import { b } from '@/nowhere/b';\nexport const a = b;\n";
    const [before, after, later] = await commits(
      { 'src/core/a.ts': inCore, [RULES]: file(rule) },
      { 'src/core/a.ts': unclear },
      { 'src/core/c.ts': 'export const c = 1;\n' },
    );
    expect(review([before as OpenSnapshot, after as OpenSnapshot])?.notRead).toEqual([
      { path: null, reason: expect.stringMatching(/src\/core\/a\.ts:1 imports @\/nowhere\/b/) },
    ]);
    const next = review([after as OpenSnapshot, later as OpenSnapshot]);
    expect(next).toMatchObject({ passed: 1, notRead: [] });
    expect(next?.results[0]?.absent).toEqual(['src/ui']);
  });

  it('does not count for a folder with another name that it does not name', async () => {
    const report = review(
      await commits(
        { ...clean, [RULES]: file(rule) },
        {
          'src/core/a.ts': null,
          'src/kernel/a.ts': bad['src/core/a.ts'],
          'docs/x.md': 'x',
          [RULES]: file({ ...rule, fromPrefix: 'docs' }),
        },
      ),
    );
    expect(report?.notRead).toEqual([
      { path: null, reason: expect.stringMatching(/src\/core is src\/kernel now/) },
    ]);
  });

  it('may take out a rule together with its folder', async () => {
    const other = {
      ...rule,
      id: 'OTHER',
      fromPrefix: 'src/ui',
      forbiddenTargetPrefixes: ['src/x'],
    };
    const [before, gone, late] = await commits(
      { ...clean, [RULES]: file(rule, other) },
      { 'src/core/a.ts': null },
      { [RULES]: file(other) },
    );
    expect(review([before as OpenSnapshot, gone as OpenSnapshot])?.notRead).toHaveLength(1);
    for (const start of [before, gone])
      expect(review([start as OpenSnapshot, late as OpenSnapshot])).toMatchObject({
        passed: 1,
        unverified: 0,
        notRead: [],
        rulesChange: { removed: ['CORE-NO-UI'] },
      });
  });

  it('is named by check_patch, which keeps to the old rules', async () => {
    const [snapshot] = await commits({ ...clean, [RULES]: file(rule) });
    const edit = [
      '--- a/src/core/a.ts',
      '+++ b/src/core/a.ts',
      '@@ -1,1 +1,2 @@',
      "+import { b } from '../ui/b.ts';",
      ' export function a() {',
      '',
    ].join('\n');
    const lines = file(rule).trimEnd().split('\n');
    const gone = [
      `--- a/${RULES}`,
      '+++ /dev/null',
      `@@ -1,${lines.length} +0,0 @@`,
      ...lines.map((l) => `-${l}`),
      '',
    ].join('\n');
    const check = (patch: string) =>
      evaluateProposedPatch({ sourceId: 'x', patch, baseSnapshot: snapshot as OpenSnapshot });
    expect(check(edit)).toMatchObject({ ok: true, verdict: 'block' });
    const both = check(gone + edit);
    expect(both.verdict).toBe('block');
    expect(both.reasons.join('\n')).toMatch(/1 blocking \(must\)/);
    expect(both.reasons.join('\n')).toMatch(/invariants\.json: .*deleted/);
    expect(check(gone).verdict).toBe('block');
  });
});

describe('a must-rule that could not be checked', () => {
  const ceiling = { id: 'CEIL', kind: 'soundness-ceiling', maxOpenSites: 0 };
  it('is in the list of what was not looked at', async () => {
    const [snapshot] = await commits({
      ...clean,
      [RULES]: file(
        { ...ceiling, severity: 'must' },
        { ...ceiling, id: 'SOFT', severity: 'should' },
      ),
    });
    const found = readRepoRules(snapshot as OpenSnapshot);
    if (found.state !== 'read') throw new Error('rules not read');
    const report = verifyInvariants({
      sourceId: 'x',
      snapshot: snapshot as OpenSnapshot,
      rules: found.rules,
    });
    expect(report).toMatchObject({ unverified: 2, mustUnverified: 1 });
    expect(report.notRead).toEqual([
      { path: null, reason: expect.stringMatching(/^rule CEIL was not checked/) },
    ]);
  });

  it('is so for a rule whose folder is not there', async () => {
    const [snapshot] = await commits(clean);
    const check = (fromPrefix: string, prefixes?: string[]) =>
      verifyInvariants({
        sourceId: 'x',
        snapshot: snapshot as OpenSnapshot,
        rules: [{ ...rule, description: '', fromPrefix } as never],
        ...(prefixes ? { prefixes } : {}),
      });
    expect(check('src/core')).toMatchObject({ passed: 1, notRead: [] });
    const typo = check('src/cor');
    expect(typo.results[0]).toMatchObject({ status: 'unverified' });
    expect(typo.results[0]?.summary).toContain('No file matches src/cor');
    expect(typo.notRead).toHaveLength(1);
    // A folder that nothing may be imported from can be one that a build writes, so this stops nothing.
    const noTarget = verifyInvariants({
      sourceId: 'x',
      snapshot: snapshot as OpenSnapshot,
      rules: [
        { ...rule, description: '', forbiddenTargetPrefixes: ['src/ui', 'src/uii'] } as never,
      ],
    });
    expect(noTarget).toMatchObject({ passed: 1, notRead: [] });
    expect(noTarget.results[0]?.summary).toContain('No file matches src/uii.');
    // The person chose a part of the repository, so a rule about another part stops nothing.
    expect(check('src/core', ['src/ui'])).toMatchObject({ unverified: 1, notRead: [] });
  });

  it('checks every rule when a change brings the number above that of one file', async () => {
    const many = (from: number) =>
      Array.from({ length: 64 }, (_, i) => ({ ...rule, id: `R${from + i}` }));
    const report = review(
      await commits(
        { ...clean, [RULES]: file(...many(0)) },
        { ...bad, [RULES]: file(...many(100)) },
      ),
    );
    expect(report).toMatchObject({ totalRules: 128, mustFailed: 128 });
  });
});
