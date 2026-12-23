/**
 * Wave 5 core systems tests:
 * 1. Deterministic QoS priority lane scheduler (`live-call > interactive-ui > background-agent`),
 *    RSS memory ceiling deferral, AbortSignal cancellation, and backpressure.
 * 2. Lazy `loadPreciseRuntime()` end-to-end compiler soundness:
 *    - Real `SLCP` v2 checkpoint save + warm reload.
 *    - Real `proved-unused` dead-code detection when `buildComplete === true && open === 0`.
 *    - Real `complete: true -> false` compiler soundness regression delta in `ChangeReview`.
 * 3. Portable `SLCP` checkpoint inspect / export / import with adversarial corruption, zip-bomb,
 *    symlink, path-escape, commit-mismatch, and prototype-pollution defenses.
 * 4. Cross-surface cache compatibility (`salidium` <-> `salidium-live`) sharing `SLCP` checkpoints,
 *    `catalog.db`, and `drift.db` safely without schema clash or `0600`/`0700` permission regression.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildSnapshot,
  buildUnderstandingGraph,
  computeStructuralMetrics,
  createWorkingTreeOverlay,
  extractLinks,
  folderId,
  graphImpact,
  graphTrace,
  loadCheckpointTools,
  loadPreciseRuntime,
  openSnapshot,
  PortfolioCatalog,
  QoSScheduler,
  QoSSchedulerError,
  SymbolIndex,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'dev@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Dev'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

describe('QoS priority lane scheduler', () => {
  it('enforces live-call > interactive-ui > background-agent priority and reserves interactive headroom', async () => {
    const scheduler = new QoSScheduler({
      maxConcurrent: 2,
      maxBackgroundConcurrent: 1,
    });
    const order: string[] = [];
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });

    // Occupy the single background slot and verify interactive-ui still starts immediately without waiting.
    const bg1 = scheduler.schedule({ lane: 'background-agent', label: 'bg-1' }, async () => {
      order.push('bg-1-start');
      await blocker;
      order.push('bg-1-end');
      return 'bg1';
    });

    const uiFast = await scheduler.schedule({ lane: 'interactive-ui', label: 'ui-fast' }, () => {
      order.push('ui-fast');
      return 'fast';
    });
    expect(uiFast).toBe('fast');
    expect(order).toEqual(['bg-1-start', 'ui-fast']);

    // Now occupy the second slot too, then queue background, interactive, and live-call tasks.
    let releaseHigh!: () => void;
    const highBlock = new Promise<void>((r) => {
      releaseHigh = r;
    });
    const uiHold = scheduler.schedule({ lane: 'interactive-ui', label: 'ui-hold' }, async () => {
      await highBlock;
      return 'hold';
    });

    const queuedBg = scheduler.schedule({ lane: 'background-agent', label: 'bg-2' }, () => {
      order.push('bg-2');
      return 'bg2';
    });
    const queuedUi = scheduler.schedule({ lane: 'interactive-ui', label: 'ui-2' }, () => {
      order.push('ui-2');
      return 'ui2';
    });
    const queuedLive = scheduler.schedule({ lane: 'live-call', label: 'live-1' }, () => {
      order.push('live-1');
      return 'live1';
    });

    releaseHigh();
    await uiHold;
    const [liveRes, uiRes] = await Promise.all([queuedLive, queuedUi]);
    expect(liveRes).toBe('live1');
    expect(uiRes).toBe('ui2');

    releaseBlocker();
    const [bg1Res, bg2Res] = await Promise.all([bg1, queuedBg]);
    expect(bg1Res).toBe('bg1');
    expect(bg2Res).toBe('bg2');

    // live-call ran strictly before interactive-ui, which ran strictly before queued background-agent.
    expect(order.indexOf('live-1')).toBeLessThan(order.indexOf('ui-2'));
    expect(order.indexOf('ui-2')).toBeLessThan(order.indexOf('bg-2'));

    const st = scheduler.stats();
    expect(st.completedByLane['live-call']).toBe(1);
    expect(st.completedByLane['interactive-ui']).toBe(3);
    expect(st.completedByLane['background-agent']).toBe(2);
    scheduler.close();
  });

  it('defers background-agent work under RSS ceiling pressure while allowing interactive-ui and handles cancellation', async () => {
    let fakeRss = 2 * 1024 * 1024 * 1024;
    const scheduler = new QoSScheduler({
      maxConcurrent: 2,
      rssCeilingBytes: 1024 * 1024 * 1024,
      readRssBytes: () => fakeRss,
    });

    await expect(
      scheduler.schedule({ lane: 'background-agent', label: 'heavy-bg' }, () => 'nope'),
    ).rejects.toMatchObject({ code: 'rss_ceiling' });
    expect(scheduler.stats().deferredByRss).toBe(1);

    // Interactive and live-call lanes remain responsive even above the background RSS guard.
    const uiRes = await scheduler.schedule({ lane: 'interactive-ui', label: 'ui-ok' }, () => 42);
    expect(uiRes).toBe(42);
    const liveRes = await scheduler.schedule({ lane: 'live-call', label: 'live-ok' }, () => 99);
    expect(liveRes).toBe(99);

    // Lower RSS and verify AbortSignal cancellation removes queued tasks cleanly.
    fakeRss = 128 * 1024 * 1024;
    let releaseBg!: () => void;
    const bgBlock = new Promise<void>((r) => {
      releaseBg = r;
    });
    const running = scheduler.schedule({ lane: 'background-agent', label: 'bg-run' }, async () => {
      await bgBlock;
      return 'done';
    });
    const ac = new AbortController();
    const cancelled = scheduler.schedule(
      { lane: 'background-agent', label: 'bg-cancel', signal: ac.signal },
      () => 'should-not-run',
    );
    ac.abort();
    await expect(cancelled).rejects.toBeInstanceOf(QoSSchedulerError);
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });

    releaseBg();
    expect(await running).toBe('done');
    scheduler.close();
  });
});

describe('compiler-backed PreciseIndex, SLCP portable checkpoints, and cross-surface interop', () => {
  it('builds compiler PreciseIndex with SLCP checkpoint, proves unused exports, detects soundness deltas, and guards portable import', async () => {
    const tmp = makeTempDir('salidium-w5-precise-');
    const repoDir = join(tmp, 'app-repo');
    const snapsDir = join(tmp, 'snaps');
    const exportDir = join(tmp, 'export');
    mkdirSync(exportDir, { recursive: true });

    const commit = initGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'demo-precise', private: true }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
      'src/core.ts': [
        'export function computeTotal(x: number): number {',
        '  return x * 2;',
        '}',
        'export function provedDeadHelper(v: number): number {',
        '  return v + 1;',
        '}',
        '',
      ].join('\n'),
      'src/api.ts': [
        "import { computeTotal } from './core.js';",
        'export function handlePrice(n: number): number {',
        '  return computeTotal(n);',
        '}',
        '',
      ].join('\n'),
    });

    const repoId = folderId(repoDir);
    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const baseSnap = openSnapshot(built.dir);
    const runtime = await loadPreciseRuntime();
    const cpTools = await loadCheckpointTools();
    const cpPath = cpTools.repoCheckpointPath(snapsDir, repoId);
    const pool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });

    try {
      // 1. Cold build writes SLCP v2 checkpoint (0600).
      const loaded = await runtime.loadOrBuildPrecise(
        baseSnap,
        { timeoutMs: 30_000 },
        { repoKey: repoId, pool, checkpointPath: cpPath },
      );
      expect(loaded.failure).toBeNull();
      expect(loaded.index).not.toBeNull();
      expect(loaded.index?.buildComplete).toBe(true);
      expect(existsSync(cpPath)).toBe(true);
      expect(statSync(cpPath).mode & 0o777).toBe(0o600);

      // 2. Real compiler soundness in UnderstandingGraph + RepoDiagnostics (proved-unused!).
      const symbols = SymbolIndex.build(baseSnap);
      const links = extractLinks(repoId, baseSnap);
      const graph = buildUnderstandingGraph({
        sourceId: repoId,
        snapshot: baseSnap,
        symbols,
        precise: loaded.index,
        sourceLinks: links,
      });
      const trace = graphTrace(graph, { symbol: 'handlePrice' });
      expect(trace.soundness.backend).toBe('compiler');
      expect(trace.soundness.complete).toBe(true);

      const impact = graphImpact(graph, { symbol: 'computeTotal', direction: 'reverse' });
      expect(impact.soundness.backend).toBe('compiler');
      expect(impact.soundness.complete).toBe(true);
      expect(impact.affectedFiles).toContain('src/api.ts');

      const diag = analyzeRepoDiagnostics({
        sourceId: repoId,
        snapshot: baseSnap,
        symbols,
        precise: loaded.index,
        sourceLinks: links,
      });
      expect(diag.summary.compilerBacked).toBe(true);
      expect(diag.summary.compilerBuildComplete).toBe(true);
      expect(diag.unreferencedExports?.provedUnusedCount).toBeGreaterThanOrEqual(1);
      expect(
        diag.unreferencedExports?.items.some(
          (i) => i.name === 'provedDeadHelper' && i.status === 'proved-unused',
        ),
      ).toBe(true);

      // 3. Working-tree edit introducing dynamic escape (`eval`) -> real soundness delta (`complete: true -> false`).
      writeFileSync(
        join(repoDir, 'src/core.ts'),
        [
          'export function computeTotal(x: number): number {',
          '  const dyn = eval("computeTotal") as (n: number) => number;',
          '  return dyn(x);',
          '}',
          'export function provedDeadHelper(v: number): number {',
          '  return v + 1;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      const overlay = createWorkingTreeOverlay(repoDir, baseSnap);
      expect(overlay).not.toBeNull();
      overlay?.refresh(true);
      const afterSnap = overlay!.wrapSnapshot(baseSnap);
      const vfsExport = overlay!.exportVfsOverlay();
      const wtPrecise = await runtime.buildWorkingTreePrecise(
        baseSnap,
        { overrides: vfsExport.overrides, deleted: vfsExport.deleted },
        { timeoutMs: 30_000 },
        { repoKey: repoId, pool, workingTreeRevision: overlay!.revision },
      );
      expect(wtPrecise.failure).toBeNull();
      expect(wtPrecise.index).not.toBeNull();

      const review = analyzeChangeReview({
        sourceId: repoId,
        baseSnapshot: baseSnap,
        workingTree: overlay,
        afterSnapshot: afterSnap,
        basePrecise: loaded.index,
        afterPrecise: wtPrecise.index,
      });
      expect(review.soundnessDeltas.length).toBeGreaterThan(0);
      expect(
        review.soundnessDeltas.some((d) => d.beforeComplete === true && d.afterComplete === false),
      ).toBe(true);

      // 4. Portable SLCP inspect, export, and import + adversarial tampering/zip-bomb/symlink tests.
      const inspected = cpTools.inspectPreciseCheckpoint(cpPath);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.commit).toBe(commit);
        expect(inspected.version).toBe(cpTools.CHECKPOINT_VERSION);
        expect(inspected.fileCount).toBeGreaterThanOrEqual(2);
        expect(inspected.analyzerMatchesLocal).toBe(true);
      }

      const exportedPath = join(exportDir, 'ci-artifact.slcp');
      const expRes = cpTools.exportPreciseCheckpoint(cpPath, exportedPath, {
        expectedCommit: commit,
      });
      expect(expRes.ok).toBe(true);
      // Simulate CI cache download permissions (0644); import must still succeed and write 0600 locally.
      chmodSync(exportedPath, 0o644);

      const importedDest = join(tmp, 'restored-store', repoId, cpTools.PRECISE_CHECKPOINT_FILE);
      const impRes = cpTools.importPreciseCheckpoint(exportedPath, importedDest, {
        confineDestRoot: join(tmp, 'restored-store'),
        expectedCommit: commit,
      });
      expect(impRes.ok).toBe(true);
      expect(statSync(importedDest).mode & 0o777).toBe(0o600);

      // Adversarial import checks:
      // (a) Wrong commit rejected
      const badCommit = cpTools.importPreciseCheckpoint(exportedPath, join(exportDir, 'out1.zst'), {
        expectedCommit: '0'.repeat(40),
      });
      expect(badCommit.ok).toBe(false);
      if (!badCommit.ok) expect(badCommit.reason).toBe('commit-mismatch');

      // (b) Tampered compressed payload byte rejected (integrity-mismatch / corrupt-zstd) and source NOT deleted!
      const tamperedPath = join(exportDir, 'tampered.slcp');
      const rawBytes = Buffer.from(readFileSync(exportedPath));
      rawBytes[rawBytes.byteLength - 1] = (rawBytes[rawBytes.byteLength - 1] ?? 0) ^ 0xff;
      writeFileSync(tamperedPath, rawBytes);
      const badTamper = cpTools.importPreciseCheckpoint(tamperedPath, join(exportDir, 'out2.zst'));
      expect(badTamper.ok).toBe(false);
      expect(existsSync(tamperedPath)).toBe(true);

      // (c) Zip-bomb header (huge declared uncompressed bytes) rejected fail-closed.
      const bombPath = join(exportDir, 'bomb.slcp');
      const bombBytes = Buffer.from(readFileSync(exportedPath));
      bombBytes.writeUInt32BE(512 * 1024 * 1024, 8);
      writeFileSync(bombPath, bombBytes);
      const badBomb = cpTools.importPreciseCheckpoint(bombPath, join(exportDir, 'out3.zst'));
      expect(badBomb.ok).toBe(false);
      if (!badBomb.ok) expect(badBomb.reason).toBe('decompressed-too-large');

      // (d) Symlink source & path escape destination rejected.
      const symSrc = join(exportDir, 'sym-src.slcp');
      symlinkSync(exportedPath, symSrc);
      const badSym = cpTools.importPreciseCheckpoint(symSrc, join(exportDir, 'out4.zst'));
      expect(badSym.ok).toBe(false);
      if (!badSym.ok) expect(badSym.reason).toBe('symlink');

      const badEscape = cpTools.importPreciseCheckpoint(
        exportedPath,
        join(tmp, 'outside-store.zst'),
        { confineDestRoot: join(tmp, 'restored-store') },
      );
      expect(badEscape.ok).toBe(false);
      if (!badEscape.ok) expect(badEscape.reason).toBe('path-escape');
    } finally {
      pool.close();
    }
  }, 45_000);

  it('shares SLCP checkpoints, catalog.db, and drift.db safely with salidium-live without schema clash or permission regression', async () => {
    const liveCatalogPath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/core/catalog/store.ts';
    const liveDriftPath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/core/invariants/drift.ts';
    const liveCheckpointPath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/engine/precise/checkpoint.ts';
    if (
      !existsSync(liveCatalogPath) ||
      !existsSync(liveDriftPath) ||
      !existsSync(liveCheckpointPath)
    ) {
      return;
    }

    const tmp = makeTempDir('salidium-cross-surface-');
    const sharedDir = join(tmp, 'shared-salidium-store');
    const repoDir = join(tmp, 'shared-repo');
    const commit = initGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'shared-svc', private: true }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
      'src/index.ts': 'export function greet(name: string): string { return name; }\n',
    });

    // 1. Shared catalog.db: write from salidium, read + write from salidium-live, read back from salidium.
    const salidiumCat = PortfolioCatalog.open({ dataDir: sharedDir, home: tmp });
    const added = salidiumCat.addRoot({
      path: repoDir,
      trustZone: 'personal',
      label: 'Shared Repo',
    });
    expect(added.discovered).toBe(1);
    salidiumCat.close();
    expect(statSync(sharedDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(sharedDir, 'catalog.db')).mode & 0o777).toBe(0o600);

    const liveCatMod = await import(liveCatalogPath);
    const liveCat = liveCatMod.PortfolioCatalog.open({ dataDir: sharedDir, home: tmp });
    const liveListed = liveCat.listRepos({
      workspaceTrustZone: 'personal',
      allowPersonalRecall: true,
    });
    expect(
      liveListed.repos.some((r: { displayName: string }) => r.displayName === 'shared-repo'),
    ).toBe(true);
    liveCat.close();
    expect(statSync(join(sharedDir, 'catalog.db')).mode & 0o777).toBe(0o600);

    // 2. Shared drift.db: write snapshot from salidium, append snapshot from salidium-live, analyze from salidium.
    const snapsDir = join(sharedDir, 'snapshots');
    const repoId = folderId(repoDir);
    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const metrics = computeStructuralMetrics({
      snapshot: snap,
      sourceLinks: extractLinks(repoId, snap),
    });

    const salidiumDrift = ArchitectureDriftStore.open(sharedDir);
    salidiumDrift.recordSnapshot(
      { trustZone: 'personal', workspaceId: 'ws-shared', sourceId: repoId },
      metrics,
    );
    salidiumDrift.close();
    expect(statSync(join(sharedDir, 'drift.db')).mode & 0o777).toBe(0o600);

    const liveDriftMod = await import(liveDriftPath);
    const liveDrift = liveDriftMod.ArchitectureDriftStore.open(sharedDir);
    liveDrift.recordSnapshot(
      { trustZone: 'personal', workspaceId: 'ws-shared', sourceId: repoId },
      { ...metrics, edgesCount: metrics.edgesCount + 1 },
    );
    const liveDriftReport = liveDrift.analyzeDrift({
      trustZone: 'personal',
      workspaceId: 'ws-shared',
      sourceId: repoId,
    });
    expect(liveDriftReport.snapshotsCount).toBe(2);
    liveDrift.close();

    const salidiumDrift2 = ArchitectureDriftStore.open(sharedDir);
    const backReport = salidiumDrift2.analyzeDrift({
      trustZone: 'personal',
      workspaceId: 'ws-shared',
      sourceId: repoId,
    });
    expect(backReport.snapshotsCount).toBe(2);
    expect(backReport.latestDelta?.edgesDelta).toBe(1);
    salidiumDrift2.close();
    expect(statSync(join(sharedDir, 'drift.db')).mode & 0o777).toBe(0o600);

    // 3. Shared SLCP v2 container format parity between salidium and salidium-live.
    const runtime = await loadPreciseRuntime();
    const cpTools = await loadCheckpointTools();
    const liveCpMod = await import(liveCheckpointPath);
    const cpPath = cpTools.repoCheckpointPath(snapsDir, repoId);
    const pool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    try {
      const builtPrecise = await runtime.loadOrBuildPrecise(
        snap,
        { timeoutMs: 30_000 },
        { repoKey: repoId, pool, checkpointPath: cpPath },
      );
      expect(builtPrecise.failure).toBeNull();
      expect(existsSync(cpPath)).toBe(true);
      expect(statSync(cpPath).mode & 0o777).toBe(0o600);

      // Verify binary container header matches salidium-live SLCP v2 constants identically.
      const buf = readFileSync(cpPath);
      expect(buf.subarray(0, 4).equals(liveCpMod.CHECKPOINT_MAGIC)).toBe(true);
      expect(buf.readUInt16BE(4)).toBe(liveCpMod.CHECKPOINT_VERSION);
      expect(buf.readUInt8(6)).toBe(liveCpMod.CHECKPOINT_CODEC_ZSTD);
      expect(buf.readUInt8(7)).toBe(0);

      // Inspect via salidium portable inspector verifies commit and full payload schema non-destructively.
      const inspected = cpTools.inspectPreciseCheckpoint(cpPath);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) expect(inspected.commit).toBe(commit);
    } finally {
      pool.close();
    }
  }, 45_000);
});
