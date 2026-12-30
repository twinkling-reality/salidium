/**
 * What `git diff` writes is a patch that can be checked, whatever its shape. What it says about a file
 * that cannot be judged here is named, and is not a pass.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InvariantRule } from '../invariants/registry.ts';
import { folderId } from '../repo/registry.ts';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { evaluateProposedPatch, type PatchCheckReport } from './patch-check.ts';

const rule: InvariantRule = {
  id: 'CORE-NO-UI',
  kind: 'layer-boundary',
  severity: 'must',
  description: 'one way',
  fromPrefix: 'src/core',
  forbiddenTargetPrefixes: ['src/ui'],
};
const LONG = '// one\n// two\n// three\n// four\n// five\n// six\n';
const base = {
  'src/core/a.ts': `export function a() {\n  return 1;\n}\n${LONG}`,
  'src/core/open.ts': 'export const open = 1;\nexport const end = 2;',
  'src/ui/b.ts': `export function b() {\n  return 2;\n}\n${LONG}`,
  'run.sh': '#!/bin/sh\necho one\n',
};
const imports = `import { b } from '../ui/b.ts';\nexport function a() {\n  return b();\n}\n${LONG}`;

type Files = Record<string, string | Buffer | null>;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class Repo {
  readonly dir: string;
  constructor(files: Files) {
    const work = mkdtempSync(join(tmpdir(), 'salidium-patch-'));
    made.push(work);
    this.dir = join(work, 'repo');
    mkdirSync(this.dir);
    this.git('init', '-q');
    this.write(files);
    this.git('add', '-A');
    this.git('commit', '-qm', 'base');
  }
  git(...args: string[]): string {
    return execFileSync(
      'git',
      ['-C', this.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { stdio: 'pipe', encoding: 'utf8' },
    );
  }
  write(files: Files): void {
    for (const [path, text] of Object.entries(files)) {
      const at = join(this.dir, path);
      if (text === null) rmSync(at, { force: true });
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
  }
  async snapshot(): Promise<OpenSnapshot> {
    const built = await buildSnapshot({
      repoRoot: this.dir,
      snapshotsRoot: join(dirname(this.dir), 'snaps'),
      repoId: folderId(this.dir),
    });
    return openSnapshot(built.dir);
  }
  /** Checks what git writes about an edit, as `check_patch` gets it. */
  async check(edit: () => void, ...args: string[]): Promise<PatchCheckReport & { patch: string }> {
    const baseSnapshot = await this.snapshot();
    edit();
    this.git('add', '-A');
    const patch = this.git(...(args.length > 0 ? args : ['diff', '--cached']));
    return {
      ...evaluateProposedPatch({ sourceId: 's', patch, baseSnapshot, invariants: [rule] }),
      patch,
    };
  }
}
const applied = (r: PatchCheckReport): string[] =>
  r.appliedFiles.map(
    (f) =>
      `${f.status} ${f.path}${f.renamedFrom ? ` from ${f.renamedFrom}` : ''} +${f.addedLines} -${f.removedLines}`,
  );
const broken = (r: PatchCheckReport): string[] =>
  (r.review?.invariantReport?.violations ?? []).map((v) => v.ruleId);

describe('a patch as git writes it', () => {
  it('may be about a file without a line break at its end', async () => {
    const repo = new Repo(base);
    const last = await repo.check(() =>
      repo.write({ 'src/core/open.ts': "import '../ui/b.ts';\nexport const end = 3;" }),
    );
    expect(last.patch).toContain('\\ No newline at end of file');
    expect(applied(last)).toEqual(['modified src/core/open.ts +2 -2']);
    expect(broken(last)).toEqual(['CORE-NO-UI']);
    expect(last.verdict).toBe('block');
  });

  it('may be a rename, and the file is checked where it goes', async () => {
    const pure = new Repo({
      ...base,
      'src/core/a.ts': "import './c.ts';\n",
      'src/lib/a.ts': imports,
    });
    const moved = await pure.check(() => pure.git('mv', 'src/lib/a.ts', 'src/core/moved.ts'));
    expect(moved.patch).toContain('similarity index 100%');
    expect(applied(moved)).toEqual([
      'deleted src/lib/a.ts +0 -0',
      'added src/core/moved.ts from src/lib/a.ts +0 -0',
    ]);
    expect(broken(moved)).toEqual(['CORE-NO-UI']);

    const edited = new Repo(base);
    const both = await edited.check(() => {
      edited.git('mv', 'src/core/a.ts', 'src/core/z.ts');
      edited.write({ 'src/core/z.ts': imports, 'src/ui/b.ts': `${base['src/ui/b.ts']}// more\n` });
    });
    expect(both.patch).toContain('rename from src/core/a.ts');
    expect(applied(both)).toEqual([
      'deleted src/core/a.ts +0 -0',
      'added src/core/z.ts from src/core/a.ts +2 -1',
      'modified src/ui/b.ts +1 -0',
    ]);
    expect(broken(both)).toEqual(['CORE-NO-UI']);
  });

  it('may copy a file, and may give a file the name of one that goes', async () => {
    const repo = new Repo({ ...base, 'src/lib/a.ts': imports });
    const copy = await repo.check(
      () => repo.write({ 'src/core/copy.ts': imports }),
      'diff',
      '--cached',
      '--find-copies-harder',
    );
    expect(copy.patch).toContain('copy from src/lib/a.ts');
    expect(applied(copy)).toEqual(['added src/core/copy.ts +10 -0']);
    expect(broken(copy)).toEqual(['CORE-NO-UI']);

    const swap = new Repo(base);
    const both = await swap.check(
      () =>
        swap.write({ 'src/core/a.ts': base['src/ui/b.ts'], 'src/ui/b.ts': base['src/core/a.ts'] }),
      'diff',
      '--cached',
      '-B',
      '-M',
    );
    expect(both.ok).toBe(true);
    expect(both.review?.changedFiles.map((f) => f.path).sort()).toEqual([
      'src/core/a.ts',
      'src/ui/b.ts',
    ]);
  });

  it('may add and delete files, empty ones too', async () => {
    const repo = new Repo({ ...base, 'src/core/none.ts': '' });
    const report = await repo.check(
      () =>
        repo.write({
          'src/core/none.ts': null,
          'src/ui/b.ts': null,
          'src/new.ts': '',
          'src/x.ts': 'x\n',
        }),
      'diff',
      '--cached',
      '--no-renames',
    );
    expect(report.ok).toBe(true);
    expect(applied(report)).toEqual([
      'deleted src/core/none.ts +0 -0',
      'added src/new.ts +0 -0',
      'deleted src/ui/b.ts +0 -9',
      'added src/x.ts +1 -0',
    ]);
  });

  it('may only change a mode, and says that this was not judged', async () => {
    const repo = new Repo(base);
    const report = await repo.check(() => chmodSync(join(repo.dir, 'run.sh'), 0o755));
    expect(report.ok).toBe(true);
    expect(applied(report)).toEqual(['modified run.sh +0 -0']);
    expect(report.reasons).toContain('The mode of run.sh changes to 100755. That was not judged.');
    expect(report.notRead).toEqual([]);
  });

  it('may name files with spaces and letters that git writes as numbers', async () => {
    const repo = new Repo({
      ...base,
      'src/core/mein plan.ts': 'one\n',
      'src/core/größe.ts': 'one\n',
    });
    const report = await repo.check(() =>
      repo.write({
        'src/core/mein plan.ts': 'two\n',
        'src/core/größe.ts': "import '../ui/b.ts';\n",
      }),
    );
    expect(report.patch).toContain('\\303');
    expect(applied(report)).toEqual([
      'modified src/core/größe.ts +1 -1',
      'modified src/core/mein plan.ts +1 -1',
    ]);
    expect(broken(report)).toEqual(['CORE-NO-UI']);
  });

  it('may come from other settings of git, and from format-patch', async () => {
    for (const args of [
      ['-c', 'diff.mnemonicPrefix=true', 'diff', '--cached'],
      ['-c', 'diff.noprefix=true', 'diff', '--cached'],
      ['-c', 'diff.suppressBlankEmpty=true', 'diff', '--cached'],
      ['format-patch', '-1', '--stdout'],
    ]) {
      const repo = new Repo({ ...base, 'src/core/a.ts': `\n\n${base['src/core/a.ts']}` });
      const report = await repo.check(
        () => {
          repo.write({ 'src/core/a.ts': `\n\n${imports}` });
          if (args[0] === 'format-patch') {
            repo.git('add', '-A');
            repo.git('commit', '-qm', 'edit');
          }
        },
        ...args,
      );
      expect(applied(report)).toEqual(['modified src/core/a.ts +2 -1']);
      expect(broken(report)).toEqual(['CORE-NO-UI']);
    }
  });
});

describe('what a patch says about a file that cannot be judged', () => {
  const binary = Buffer.from([0, 1, 2, 3, 0, 255]);

  it('is named, and the rest is checked', async () => {
    for (const args of [
      ['diff', '--cached'],
      ['diff', '--cached', '--binary'],
    ]) {
      const repo = new Repo({ ...base, 'tool.wat2': binary, 'logo.png': binary });
      const report = await repo.check(
        () =>
          repo.write({
            'tool.wat2': Buffer.concat([binary, binary]),
            'logo.png': null,
            'src/core/a.ts': imports,
          }),
        ...args,
      );
      expect(applied(report)).toEqual(['modified src/core/a.ts +2 -1']);
      expect(report.notRead).toEqual([
        { path: 'logo.png', reason: 'the patch does not show its content, which is not text' },
        { path: 'tool.wat2', reason: 'the patch does not show its content, which is not text' },
      ]);
      expect(broken(report)).toEqual(['CORE-NO-UI']);
    }
  });

  it('is no pass when it may hold code, and is one when it is a picture', async () => {
    const repo = new Repo({ ...base, 'tool.wat2': binary, 'logo.png': binary });
    const picture = await repo.check(() => repo.git('mv', 'logo.png', 'mark.png'));
    expect(picture).toMatchObject({ ok: true, verdict: 'allow', appliedFiles: [] });
    expect(picture.reasons).toContain('mark.png was not checked: it is not text.');
    const other = await new Repo({ ...base, 'tool.wat2': binary }).check(() => undefined);
    // An empty patch is no patch.
    expect(other.ok).toBe(false);
    const code = new Repo({ ...base, 'tool.wat2': binary });
    const moved = await code.check(() => code.git('mv', 'tool.wat2', 'tool2.wat2'));
    expect(moved).toMatchObject({ ok: true, verdict: 'warn' });
  });

  it('is so for a link and for another repository in a folder', async () => {
    const repo = new Repo(base);
    const report = await repo.check(() =>
      symlinkSync('../ui/b.ts', join(repo.dir, 'src/core/l.ts')),
    );
    expect(report).toMatchObject({ ok: true, verdict: 'warn', appliedFiles: [] });
    expect(report.notRead).toEqual([
      { path: 'src/core/l.ts', reason: 'it is a link, and what it leads to was not looked at' },
    ]);
    const sub = evaluateProposedPatch({
      sourceId: 's',
      baseSnapshot: await repo.snapshot(),
      patch: [
        'diff --git a/vendor/lib b/vendor/lib',
        `index ${'1'.repeat(7)}..${'2'.repeat(7)} 160000`,
        '--- a/vendor/lib',
        '+++ b/vendor/lib',
        '@@ -1 +1 @@',
        `-Subproject commit ${'1'.repeat(40)}`,
        `+Subproject commit ${'2'.repeat(40)}`,
        '',
      ].join('\n'),
    });
    expect(sub).toMatchObject({ ok: true, verdict: 'warn', appliedFiles: [] });
    expect(sub.notRead).toEqual([
      { path: 'vendor/lib', reason: 'it is a repository of its own, which was not looked at' },
    ]);
  });

  it('is so when a file becomes a link, and when a link becomes a file', async () => {
    const link = 'it is a link, and what it leads to was not looked at';
    const repo = new Repo(base);
    const at = join(repo.dir, 'src/core/a.ts');
    const toLink = await repo.check(() => {
      rmSync(at);
      symlinkSync('../ui/b.ts', at);
    });
    expect(toLink).toMatchObject({ ok: true, verdict: 'warn' });
    expect(applied(toLink)).toEqual(['deleted src/core/a.ts +0 -9']);
    expect(toLink.notRead).toEqual([{ path: 'src/core/a.ts', reason: link }]);

    const linked = new Repo({ ...base, 'src/core/a.ts': null });
    symlinkSync('../ui/b.ts', join(linked.dir, 'src/core/a.ts'));
    linked.git('add', '-A');
    linked.git('commit', '-qm', 'link');
    const toFile = await linked.check(() => {
      rmSync(join(linked.dir, 'src/core/a.ts'));
      linked.write({ 'src/core/a.ts': imports });
    });
    expect(applied(toFile)).toEqual(['added src/core/a.ts +10 -0']);
    expect(broken(toFile)).toEqual(['CORE-NO-UI']);
  });

  it('is named also without the line that git puts above it', async () => {
    const snapshot = await new Repo(base).snapshot();
    const check = (patch: string) =>
      evaluateProposedPatch({ sourceId: 's', baseSnapshot: snapshot, patch });
    for (const line of [
      'a/x.wasm and b/x.wasm',
      'a/x.wasm and /dev/null',
      '/dev/null and b/x.wasm',
    ])
      expect(check(`Binary files ${line} differ\n`).notRead).toEqual([
        { path: 'x.wasm', reason: 'the patch does not show its content, which is not text' },
      ]);
  });

  it('takes no longer than its length when it is made to be slow', async () => {
    const snapshot = await new Repo(base).snapshot();
    const n = 500_000;
    const git = 'diff --git a/x b/x\n';
    for (const patch of [
      `Binary files ${' and '.repeat(n / 5)}`,
      `${git}Binary files ${' and '.repeat(n / 5)}`,
      `diff --git ${'a/ '.repeat(n / 3)}`,
      `diff --git "${'\\1'.repeat(n / 2)}`,
      `${git}index ${'0'.repeat(n)}`,
      git.repeat(n / git.length),
      `${git}GIT binary patch\n`.repeat(n / 36),
      '@@ -1'.repeat(n / 5),
      `--- a/x\n+++ b/x\n${'\\ \n'.repeat(n / 3)}`,
    ]) {
      const before = process.cpuUsage();
      evaluateProposedPatch({ sourceId: 's', baseSnapshot: snapshot, patch });
      const { user, system } = process.cpuUsage(before);
      expect((user + system) / 1_000, patch.slice(0, 40)).toBeLessThan(1_500);
    }
  });

  it('is refused when a part of the patch belongs to no file', async () => {
    const baseSnapshot = await new Repo(base).snapshot();
    const refusal = (patch: string) =>
      evaluateProposedPatch({ sourceId: 's', patch, baseSnapshot }).reasons.join(' ');
    expect(refusal('@@ -1 +1 @@\n-a\n+b\n')).toContain('no file header');
    expect(refusal('diff --cc src/core/a.ts\nindex 1,2..3\n--- a/src/core/a.ts\n')).toContain(
      'merge',
    );
    expect(
      refusal('diff --git a/src/core/a.ts b/src/core/a.ts\nindex 1..2 100644\nsome words\n'),
    ).toContain('src/core/a.ts');
    expect(
      refusal('diff --git a/../x b/../x\nsimilarity index 100%\nrename from ../x\nrename to x\n'),
    ).toContain('unsafe');
  });
});
