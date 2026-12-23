import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionLinksSchema, linkExecution, ProjectMapSchema } from '@salidium/project-map';
import { afterEach, describe, expect, test } from 'vitest';
import { scratchRepository } from './__fixtures__/scratchRepository.ts';
import { allowRepository } from './optIn.ts';
import { DaemonProjectMapService } from './service.ts';
import { applyWorkingTreeOverlay, MAX_OVERLAY_FILE_BYTES } from './workingTreeOverlay.ts';

describe('applyWorkingTreeOverlay & DaemonProjectMapService.overlayWorkingTree', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setupOptedInRepo() {
    const repo = scratchRepository();
    const home = mkdtempSync(join(tmpdir(), 'salidium-overlay-home-'));
    cleanups.push(() => {
      repo.remove();
      rmSync(home, { recursive: true, force: true });
    });

    repo.write(
      'package.json',
      JSON.stringify({
        name: '@acme/root',
        imports: { '#internal/*': './src/internal/*.ts' },
      }),
    );
    repo.write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['./src/*'] },
        },
      }),
    );
    repo.write(
      'packages/core/package.json',
      JSON.stringify({ name: '@acme/core', exports: { '.': './src/index.ts' } }),
    );
    repo.write('packages/core/src/index.ts', "export { oldHelper } from './oldHelper.ts';\n");
    repo.write('packages/core/src/oldHelper.ts', 'export function oldHelper() { return 1; }\n');
    repo.write(
      'packages/core/src/consumer.ts',
      "import { oldHelper } from './oldHelper.ts';\nexport const run = () => oldHelper();\n",
    );
    repo.write('packages/core/src/staleCaller.ts', "import { oldHelper } from './oldHelper.ts';\n");
    const head = repo.commit('initial commit');

    allowRepository(home, repo.dir, join(repo.dir, '.git'));
    const service = new DaemonProjectMapService({ home });
    return { repo, home, head, service };
  }

  test('refuses immediately when mainRoot is not opted in without reading worktree files', async () => {
    const { repo, head, service } = setupOptedInRepo();
    const baseRes = await service.getMap(repo.dir, head);
    if (!baseRes.ok) throw new Error('expected base map');

    repo.write('packages/core/src/uncommitted.ts', 'export const x = 1;\n');

    let optInChecked = false;
    const refused = applyWorkingTreeOverlay(baseRes.map, {
      worktreeRoot: repo.dir,
      mainRoot: '/work/not-opted-in',
      candidatePaths: ['packages/core/src/uncommitted.ts'],
      isOptedIn: () => {
        optInChecked = true;
        return false;
      },
    });

    expect(optInChecked).toBe(true);
    expect(refused).toBe(baseRes.map);
    expect(refused.nodes.some((n) => n.id === 'file:packages/core/src/uncommitted.ts')).toBe(false);
  });

  test('overlays newly created uncommitted files, added imports, removed imports, and updated exports without mutating baseMap', async () => {
    const { repo, head, service } = setupOptedInRepo();
    const baseRes = await service.getMap(repo.dir, head);
    if (!baseRes.ok) throw new Error('expected base map');
    const baseSnapshot = JSON.stringify(baseRes.map);

    // 1. Create a brand-new uncommitted file in packages/core/src/newHelper.ts AND src/internal/auth.ts
    repo.write(
      'packages/core/src/newHelper.ts',
      'export function newHelper(): number { return 42; }\n',
    );
    mkdirSync(join(repo.dir, 'src/internal'), { recursive: true });
    repo.write('src/internal/auth.ts', 'export const checkAuth = () => true;\n');

    // 2. Modify `consumer.ts`: remove `./oldHelper.ts` import, add `./newHelper.ts` + `#internal/auth` imports, and add export `runV2`
    repo.write(
      'packages/core/src/consumer.ts',
      [
        "import { newHelper } from './newHelper.ts';",
        "import { checkAuth } from '#internal/auth';",
        'export const runV2 = () => checkAuth() ? newHelper() : 0;',
      ].join('\n'),
    );

    const overlaid = ProjectMapSchema.parse(
      service.overlayWorkingTree(baseRes.map, {
        worktreeRoot: repo.dir,
        mainRoot: repo.dir,
        candidatePaths: [
          'packages/core/src/newHelper.ts',
          'src/internal/auth.ts',
          `${repo.dir}/packages/core/src/consumer.ts`,
        ],
      }),
    );

    // Base map in memory cache stays 100% untouched (committed-objects-only!)
    expect(JSON.stringify(baseRes.map)).toBe(baseSnapshot);
    const cachedAgain = await service.getMapDocument(repo.dir, head);
    if (!cachedAgain.ok) throw new Error('expected cached map');
    expect(cachedAgain.map.nodes.some((n) => n.id === 'file:packages/core/src/newHelper.ts')).toBe(
      false,
    );

    // Brand-new file node has `overlay: 'working-tree'`, extracted `exports`, and enclosing module `contains` edge
    const newNode = overlaid.nodes.find((n) => n.id === 'file:packages/core/src/newHelper.ts');
    expect(newNode).toMatchObject({
      kind: 'file',
      path: 'packages/core/src/newHelper.ts',
      exports: ['newHelper'],
      overlay: 'working-tree',
    });

    // Modified file replaced its stale `oldHelper` outgoing edge and stale `exports` with live working-tree facts
    const consumerNode = overlaid.nodes.find((n) => n.id === 'file:packages/core/src/consumer.ts');
    expect(consumerNode).toMatchObject({
      kind: 'file',
      exports: ['runV2'],
      overlay: 'working-tree',
    });
    const consumerOut = overlaid.edges
      .filter((e) => e.from === 'file:packages/core/src/consumer.ts')
      .map((e) => e.to);
    expect(consumerOut).toContain('file:packages/core/src/newHelper.ts');
    expect(consumerOut).toContain('file:src/internal/auth.ts');
    expect(consumerOut).not.toContain('file:packages/core/src/oldHelper.ts');

    // Link execution against the overlaid map: brand-new `newHelper.ts` is now `linked` (not `not-in-map`) with module + caller!
    const links = ExecutionLinksSchema.parse(
      linkExecution({
        sessionId: 'claude-code:live-overlay',
        generatedAt: '2026-10-02T12:00:00.000Z',
        anchors: { atStart: null, atLatestTurnEnd: null },
        files: [
          {
            path: `${repo.dir}/packages/core/src/newHelper.ts`,
            location: { root: repo.dir, path: 'packages/core/src/newHelper.ts' },
            changeKinds: ['add'],
          },
        ],
        repositories: new Map([
          [repo.dir, { status: 'mapped', commit: head, chosen: 'latest-turn-end', map: overlaid }],
        ]),
      }),
    );

    const [linkedNew] = links.files;
    expect(linkedNew).toMatchObject({
      status: 'linked',
      overlay: 'working-tree',
      surfaceChanged: 'exports-touched',
    });
    expect(linkedNew?.modules.map((m) => m.module.name)).toEqual(['@acme/core']);
    expect(linkedNew?.neighbours).toMatchObject([
      {
        direction: 'imported-by',
        path: 'packages/core/src/consumer.ts',
        impactKind: 'symbol-impacted',
        importedSymbols: ['newHelper'],
        overlay: 'working-tree',
      },
    ]);
  });

  test('removes outgoing edges when a file is deleted in the working tree while keeping unedited broken callers visible', async () => {
    const { repo, head, service } = setupOptedInRepo();
    const baseRes = await service.getMap(repo.dir, head);
    if (!baseRes.ok) throw new Error('expected base map');

    // Delete `packages/core/src/consumer.ts` (which imported `oldHelper.ts`) and `packages/core/src/oldHelper.ts`
    rmSync(join(repo.dir, 'packages/core/src/consumer.ts'));
    rmSync(join(repo.dir, 'packages/core/src/oldHelper.ts'));

    const overlaid = ProjectMapSchema.parse(
      service.overlayWorkingTree(baseRes.map, {
        worktreeRoot: repo.dir,
        mainRoot: repo.dir,
        candidatePaths: ['packages/core/src/consumer.ts', 'packages/core/src/oldHelper.ts'],
      }),
    );

    // Deleted `consumer.ts` no longer has outgoing import edges
    expect(overlaid.edges.filter((e) => e.from === 'file:packages/core/src/consumer.ts')).toEqual(
      [],
    );

    // Unedited `staleCaller.ts` still has its incoming edge to `oldHelper.ts` so broken callers are surfaced!
    expect(
      overlaid.edges.some(
        (e) =>
          e.from === 'file:packages/core/src/staleCaller.ts' &&
          e.to === 'file:packages/core/src/oldHelper.ts',
      ),
    ).toBe(true);
  });

  test('rejects symlinks, directory symlinks, sensitive paths (.env/keys), traversal paths, and oversized files', async () => {
    const { repo, head, service } = setupOptedInRepo();
    const baseRes = await service.getMap(repo.dir, head);
    if (!baseRes.ok) throw new Error('expected base map');

    const outsideDir = mkdtempSync(join(tmpdir(), 'salidium-outside-secret-'));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const outsideSecret = join(outsideDir, 'outside.ts');
    writeFileSync(outsideSecret, "import './shouldNotBeScanned.ts';\nexport const leaked = 1;\n");

    // 1. Leaf symlink inside worktree pointing outside
    symlinkSync(outsideSecret, join(repo.dir, 'packages/core/src/leafSymlink.ts'));

    // 2. Directory symlink inside worktree pointing outside
    symlinkSync(outsideDir, join(repo.dir, 'packages/core/src/dirSymlink'));

    // 3. Sensitive files inside worktree
    repo.write('.env', 'API_KEY=secret\n');
    repo.write('packages/core/.env.local', 'TOKEN=secret\n');
    repo.write('certs/private.pem', '-----BEGIN PRIVATE KEY-----\n');

    // 4. Oversized file (> 512 KiB)
    writeFileSync(
      join(repo.dir, 'packages/core/src/huge.ts'),
      `export const big = "${'x'.repeat(MAX_OVERLAY_FILE_BYTES + 1024)}";\n`,
    );

    const overlaid = service.overlayWorkingTree(baseRes.map, {
      worktreeRoot: repo.dir,
      mainRoot: repo.dir,
      candidatePaths: [
        'packages/core/src/leafSymlink.ts',
        'packages/core/src/dirSymlink/outside.ts',
        '.env',
        'packages/core/.env.local',
        'certs/private.pem',
        'packages/core/src/huge.ts',
        '../outside.ts',
        '/etc/passwd',
        'packages/core/src/bad\0name.ts',
      ],
    });

    // Every single unsafe / out-of-bounds candidate was rejected: baseMap returned untouched!
    expect(overlaid).toBe(baseRes.map);
  });
});
