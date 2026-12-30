import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { buildSnapshot, openSnapshot } from '../repo/snapshot.ts';

/*
 * The npm package is one file. It has none of the files that start the compiler, and it looked for
 * them in a workspace two folders up, so every check inside this repository found them.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-no-compiler-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.doUnmock('./module-path.ts');
  vi.resetModules();
});

const HERE = dirname(fileURLToPath(import.meta.url));

describe('a build without the files that run the compiler', () => {
  it('does not find them in a workspace that happens to be two folders up', async () => {
    const { resolveSiblingModulePath } = await import('./module-path.ts');
    const bundle = join(root, 'packages/cli/bundle/salidium.mjs');
    const engine = join(root, 'packages/engine/src/precise');
    mkdirSync(dirname(bundle), { recursive: true });
    mkdirSync(engine, { recursive: true });
    copyFileSync(join(HERE, 'child.ts'), join(engine, 'child.ts'));
    expect(resolveSiblingModulePath(pathToFileURL(bundle).href, 'child')).toBeNull();
    expect(resolveSiblingModulePath(pathToFileURL(join(engine, 'run.ts')).href, 'child')).toBe(
      join(engine, 'child.ts'),
    );
  });

  it('says that the index is not in this version, for the commit and for the edits on top', async () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/pay.ts'), 'export const pay = () => 1;\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-qm', 'first');
    const built = await buildSnapshot({
      repoRoot: repo,
      snapshotsRoot: join(root, 'snapshots'),
      repoId: '0123456789abcdef',
    });

    vi.resetModules();
    vi.doMock('./module-path.ts', () => ({
      resolveSiblingModulePath: () => null,
      nodeExecArgsForScript: () => [],
    }));
    const { loadPreciseRuntime } = await import('../index.ts');
    const runtime = await loadPreciseRuntime();
    expect(runtime.compilerInThisVersion).toBe(false);
    const snapshot = openSnapshot(built.dir);
    const options = { repoKey: '0123456789abcdef' };
    expect(await runtime.loadOrBuildPrecise(snapshot, {}, options)).toMatchObject({
      index: null,
      failure: 'not-in-this-version',
    });
    const edit = { overrides: { 'src/pay.ts': 'export const pay = () => 2;\n' }, deleted: [] };
    expect(await runtime.buildWorkingTreePrecise(snapshot, edit, {}, options)).toMatchObject({
      index: null,
      failure: 'not-in-this-version',
    });
  });
});
